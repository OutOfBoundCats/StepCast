import * as vscode from 'vscode';
import { cancellableDelay } from './asyncUtils';
import {
  chooseBurstSize,
  computeChangedLines,
  computeDiffPlan,
  isWhitespaceOnlyPlan,
  normalizeLineEndings,
  splitSmartTypingChunks,
} from './diffEngine';
import { FileHighlighter } from './fileHighlighter';
import { FocusDecorator } from './focusDecorator';
import { Recorder } from './recorder';
import { StatusBarController } from './statusBar';
import { SessionStorage } from './storage';
import { StepCastTerminal } from './terminalPlayer';
import { CursorPosition, getStepCastConfig, StepCastSession, StepCastStep } from './types';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

interface ReconstructedFileState {
  exists: boolean;
  content: string;
  cursor: CursorPosition;
  scrollLine: number;
}

function getDocumentEol(doc: vscode.TextDocument): '\n' | '\r\n' {
  return doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
}

function findOpenDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
  const targetStr = uri.toString();
  return vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === targetStr);
}

function getOpenTabsForUri(uri: vscode.Uri): vscode.Tab[] {
  const targetStr = uri.toString();
  const matches: vscode.Tab[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === targetStr) {
        matches.push(tab);
      }
    }
  }
  return matches;
}

export class Player implements vscode.Disposable {
  private currentStepIndex = -1;
  private activeAbortController: AbortController | null = null;
  private activeAnimationPromise: Promise<void> | null = null;
  private snapOnAbort = true;
  private autoPlayAbortController: AbortController | null = null;
  private autoPlaying = false;
  private lastStepWasWhitespaceOnly = false;
  private readonly _onDidChangeState = new vscode.EventEmitter<void>();

  readonly onDidChangeState = this._onDidChangeState.event;

  constructor(
    private readonly storage: SessionStorage,
    private readonly recorder: Recorder,
    private readonly fileHighlighter: FileHighlighter,
    private readonly focusDecorator: FocusDecorator,
    private readonly statusBar: StatusBarController,
    private readonly terminalPlayer: StepCastTerminal
  ) {}

  getCurrentStepIndex(): number {
    return this.currentStepIndex;
  }

  isAutoPlaying(): boolean {
    return this.autoPlaying;
  }

  isAnimating(): boolean {
    return this.activeAnimationPromise !== null;
  }

  /**
   * Resets internal playback pointer when switching sessions.
   */
  onSessionChanged(): void {
    this.stopAutoPlay();
    if (this.activeAbortController) {
      this.snapOnAbort = false;
      this.activeAbortController.abort();
    }
    this.terminalPlayer.close();
    this.currentStepIndex = -1;
    this.focusDecorator.clearAll();
    this._onDidChangeState.fire();
  }

  stopAutoPlay(): void {
    if (this.autoPlayAbortController) {
      this.autoPlayAbortController.abort();
      this.autoPlayAbortController = null;
    }
    if (this.autoPlaying) {
      this.autoPlaying = false;
      this._onDidChangeState.fire();
    }
  }

  private async cancelActiveAnimation(snap: boolean): Promise<void> {
    if (!this.activeAbortController || !this.activeAnimationPromise) {
      return;
    }
    this.snapOnAbort = snap;
    if (!snap || this.terminalPlayer.isExecutingCommand()) {
      this.terminalPlayer.stopRunningCommand();
    }
    this.activeAbortController.abort();
    await this.activeAnimationPromise;
  }

  async resetToStart(): Promise<void> {
    const session = this.recorder.getActiveSession();
    if (!session) {
      this.notifyNonSilent('StepCast: No active session selected.', 'warning');
      return;
    }

    this.stopAutoPlay();
    await this.cancelActiveAnimation(false);
    await this.resetWorkspaceToInitialStates(session);

    this._onDidChangeState.fire();
    this.notifyNonSilent('StepCast: Reset to start.', 'info');
  }

  private async resetWorkspaceToInitialStates(session: StepCastSession): Promise<void> {
    this.recorder.stopRecording();
    this.focusDecorator.clearAll();
    this.fileHighlighter.clearAll();
    this.terminalPlayer.close();

    this.focusDecorator.setSuppressAutoClear(true);
    try {
      await this.recorder.runWithoutTracking(async () => {
        let firstExistingUri: vscode.Uri | undefined;

        for (const [filePath, initialContent] of Object.entries(session.initialStates)) {
          const uri = this.storage.resolveFileUri(filePath);
          if (initialContent === null) {
            await this.closeFileTabsSilently(uri);
            await this.deleteFileIgnoreMissing(uri);
          } else {
            if (!firstExistingUri) {
              firstExistingUri = uri;
            }
            await this.restoreExistingFile(uri, initialContent);
          }
        }

        this.currentStepIndex = -1;

        if (firstExistingUri) {
          try {
            const doc = await vscode.workspace.openTextDocument(firstExistingUri);
            await vscode.window.showTextDocument(doc, { preview: false });
          } catch {
            // Ignore if opening the first file fails.
          }
        }
      });
    } finally {
      this.focusDecorator.setSuppressAutoClear(false);
    }
  }

  private async needsResetToInitialStates(session: StepCastSession): Promise<boolean> {
    for (const [filePath, initialContent] of Object.entries(session.initialStates)) {
      const uri = this.storage.resolveFileUri(filePath);
      if (initialContent === null) {
        try {
          await vscode.workspace.fs.stat(uri);
          return true;
        } catch {
          if (getOpenTabsForUri(uri).length > 0) {
            return true;
          }
        }
      } else {
        const expectedLf = normalizeLineEndings(initialContent, '\n');
        const openDoc = findOpenDocument(uri);
        if (openDoc) {
          if (normalizeLineEndings(openDoc.getText(), '\n') !== expectedLf) {
            return true;
          }
          continue;
        }
        try {
          const bytes = await vscode.workspace.fs.readFile(uri);
          const actualLf = normalizeLineEndings(decoder.decode(bytes), '\n');
          if (actualLf !== expectedLf) {
            return true;
          }
        } catch {
          return true;
        }
      }
    }
    return false;
  }

  async nextStep(options?: { fromAutoPlay?: boolean }): Promise<boolean> {
    const session = this.recorder.getActiveSession();
    if (!session) {
      this.notifyNonSilent('StepCast: No active session selected.', 'warning');
      return false;
    }

    if (!options?.fromAutoPlay) {
      this.stopAutoPlay();
    }

    // Pressing Next Step mid-animation cancels the typing loop and snaps immediately.
    if (this.isAnimating()) {
      await this.cancelActiveAnimation(true);
      return true;
    }

    if (this.recorder.isRecording()) {
      this.recorder.stopRecording();
    }

    if (this.currentStepIndex + 1 >= session.steps.length) {
      this.focusDecorator.clearAll();
      this.statusBar.showTransient(
        'StepCast: End of session (Ctrl+Alt+P to replay)',
        'info',
        2200
      );
      return false;
    }

    // Starting playback from before step 1: ensure workspace matches initialStates
    // so re-selecting a session or replaying after recording starts cleanly.
    if (this.currentStepIndex === -1 && (await this.needsResetToInitialStates(session))) {
      await this.resetWorkspaceToInitialStates(session);
    }

    this.currentStepIndex += 1;
    this.lastStepWasWhitespaceOnly = false;
    const step = session.steps[this.currentStepIndex];
    this._onDidChangeState.fire();

    const controller = new AbortController();
    this.activeAbortController = controller;
    this.snapOnAbort = true;

    const runPromise = (async () => {
      this.focusDecorator.setSuppressAutoClear(true);
      try {
        await this.recorder.runWithoutTracking(async () => {
          if (step.action === 'createFile') {
            await this.playCreateFileStep(step, controller.signal);
          } else if (step.action === 'runCommand') {
            await this.playRunCommandStep(step, controller.signal);
          } else {
            await this.playEditStep(step, controller.signal);
          }
        });
      } finally {
        this.focusDecorator.setSuppressAutoClear(false);
        if (this.activeAbortController === controller) {
          this.activeAbortController = null;
          this.activeAnimationPromise = null;
        }
      }
    })();

    this.activeAnimationPromise = runPromise;
    await runPromise;

    // For manual stepping, seamlessly roll past whitespace-only steps so one
    // keypress always produces a visible change.
    if (
      !options?.fromAutoPlay &&
      this.lastStepWasWhitespaceOnly &&
      this.currentStepIndex + 1 < session.steps.length
    ) {
      return this.nextStep(options);
    }

    return true;
  }

  async prevStep(): Promise<void> {
    const session = this.recorder.getActiveSession();
    if (!session) {
      this.notifyNonSilent('StepCast: No active session selected.', 'warning');
      return;
    }

    this.stopAutoPlay();
    await this.cancelActiveAnimation(false);

    if (this.recorder.isRecording()) {
      this.recorder.stopRecording();
    }

    if (this.currentStepIndex < 0) {
      this.statusBar.showTransient('StepCast: Already at start', 'info', 1500);
      return;
    }

    const leavingStep = session.steps[this.currentStepIndex];
    this.currentStepIndex -= 1;
    this.focusDecorator.clearAll();

    this.focusDecorator.setSuppressAutoClear(true);
    try {
      await this.recorder.runWithoutTracking(async () => {
        if (leavingStep.action === 'runCommand') {
          this.terminalPlayer.clear();
        } else {
          const prevState = this.reconstructFileStateAt(
            session,
            leavingStep.filePath,
            this.currentStepIndex
          );
          const leavingUri = this.storage.resolveFileUri(leavingStep.filePath);

          if (leavingStep.action === 'createFile' && !prevState.exists) {
            await this.closeFileTabsSilently(leavingUri);
            await this.deleteFileIgnoreMissing(leavingUri);
          } else if (prevState.exists) {
            const editor = await this.openAndFocusFile(leavingUri, true);
            await this.replaceEditorContentInstant(editor, prevState.content);
            this.applyCursorAndScroll(editor, prevState.cursor, prevState.scrollLine);
          }
        }

        // Focus the file belonging to the newly active step (or first initial file at -1).
        if (this.currentStepIndex >= 0) {
          const activeStep = session.steps[this.currentStepIndex];
          if (
            activeStep.action !== 'runCommand' &&
            activeStep.filePath &&
            activeStep.filePath !== leavingStep.filePath
          ) {
            const activeUri = this.storage.resolveFileUri(activeStep.filePath);
            try {
              const editor = await this.openAndFocusFile(activeUri, false);
              this.applyCursorAndScroll(editor, activeStep.cursor, activeStep.scrollLine);
            } catch {
              // File might not exist if steps are out of order; skip focus switch.
            }
          }
        } else {
          const firstExisting = Object.entries(session.initialStates).find(
            ([, val]) => typeof val === 'string'
          );
          if (firstExisting) {
            const firstUri = this.storage.resolveFileUri(firstExisting[0]);
            try {
              await this.openAndFocusFile(firstUri, false);
            } catch {
              // Ignore missing file.
            }
          }
        }
      });
    } finally {
      this.focusDecorator.setSuppressAutoClear(false);
    }

    this._onDidChangeState.fire();
  }

  async toggleAutoPlay(): Promise<void> {
    if (this.autoPlaying) {
      this.stopAutoPlay();
      return;
    }

    const session = this.recorder.getActiveSession();
    if (!session) {
      this.notifyNonSilent('StepCast: No active session selected.', 'warning');
      return;
    }

    if (session.steps.length === 0) {
      this.statusBar.showTransient('StepCast: Session has no steps', 'info', 1800);
      return;
    }

    if (this.recorder.isRecording()) {
      this.recorder.stopRecording();
    }

    const controller = new AbortController();
    this.autoPlayAbortController = controller;
    this.autoPlaying = true;
    this._onDidChangeState.fire();

    try {
      // If we already finished playing once (or files aren't at initialStates),
      // reset automatically so pressing Ctrl+Alt+P always replays cleanly from step 1.
      const atEnd = this.currentStepIndex + 1 >= session.steps.length;
      if (atEnd || (this.currentStepIndex === -1 && (await this.needsResetToInitialStates(session)))) {
        await this.cancelActiveAnimation(false);
        await this.resetWorkspaceToInitialStates(session);
        this._onDidChangeState.fire();
        await cancellableDelay(350, controller.signal);
      }

      while (!controller.signal.aborted) {
        const activeSession = this.recorder.getActiveSession();
        if (!activeSession || this.currentStepIndex + 1 >= activeSession.steps.length) {
          break;
        }

        const advanced = await this.nextStep({ fromAutoPlay: true });
        if (!advanced || controller.signal.aborted) {
          break;
        }

        const currentSession = this.recorder.getActiveSession();
        if (!currentSession || this.currentStepIndex + 1 >= currentSession.steps.length) {
          break;
        }

        const config = getStepCastConfig();
        if (!this.lastStepWasWhitespaceOnly) {
          await cancellableDelay(config.autoPlayDelayMs, controller.signal);
        }
      }
    } finally {
      if (this.autoPlayAbortController === controller) {
        this.autoPlayAbortController = null;
      }
      this.autoPlaying = false;
      this._onDidChangeState.fire();
    }
  }

  private async playCreateFileStep(step: StepCastStep, signal: AbortSignal): Promise<void> {
    const config = getStepCastConfig();
    const uri = this.storage.resolveFileUri(step.filePath);

    await this.ensureParentDirectory(uri);
    await vscode.workspace.fs.writeFile(uri, new Uint8Array());

    this.fileHighlighter.highlightFile(uri, config.fileHighlightDurationMs);
    try {
      await vscode.commands.executeCommand('revealInExplorer', uri);
    } catch {
      // revealInExplorer may be unavailable in workspaces without Explorer open.
    }

    if (config.showFileCreationToast) {
      void vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Creating file: ${step.filePath}`,
          cancellable: false,
        },
        () => cancellableDelay(1200)
      );
    }

    // Brief pause so viewers register the new file highlighted in Explorer.
    await cancellableDelay(600, signal);

    if (signal.aborted && !this.snapOnAbort) {
      return;
    }

    const editor = await this.openAndFocusFile(uri, false);
    this.focusDecorator.clearAll();

    if (step.content.length > 0) {
      await this.applyContentToEditor(editor, step, signal);
    } else {
      this.applyCursorAndScroll(editor, step.cursor, step.scrollLine);
    }
  }

  private async playEditStep(step: StepCastStep, signal: AbortSignal): Promise<void> {
    const uri = this.storage.resolveFileUri(step.filePath);
    const editor = await this.openAndFocusFile(uri, true);
    this.focusDecorator.clearAll();
    await this.applyContentToEditor(editor, step, signal);
  }

  private async playRunCommandStep(step: StepCastStep, signal: AbortSignal): Promise<void> {
    const command = step.command?.trim();
    if (!command) {
      return;
    }

    // Save dirty files first so compilers/runners execute the latest replayed code on disk.
    await vscode.workspace.saveAll(false);
    this.focusDecorator.clearAll();

    const config = getStepCastConfig();
    const cwd = this.storage.resolveDirectoryPath(step.cwd);

    await this.terminalPlayer.playCommand({
      command,
      cwd,
      typingSpeedMs: config.typingSpeedMs,
      playbackMode: config.playbackMode,
      highlightCommand: config.highlightTerminalCommand,
      highlightPauseMs: config.commandHighlightPauseMs,
      signal,
      shouldSnapOnAbort: () => this.snapOnAbort,
    });
  }

  private async applyContentToEditor(
    editor: vscode.TextEditor,
    step: StepCastStep,
    signal: AbortSignal
  ): Promise<void> {
    const config = getStepCastConfig();
    const targetContent = normalizeLineEndings(step.content, getDocumentEol(editor.document));
    const oldText = editor.document.getText();
    const changedLines = computeChangedLines(oldText, targetContent);

    const snapAndFinalize = async (): Promise<void> => {
      await this.replaceEditorContentInstant(editor, targetContent);
      this.applyCursorAndScroll(editor, step.cursor, step.scrollLine);
      this.focusDecorator.applyFocus(editor, changedLines);
    };

    if (oldText === targetContent) {
      this.applyCursorAndScroll(editor, step.cursor, step.scrollLine);
      this.focusDecorator.applyFocus(editor, changedLines);
      return;
    }

    if (config.playbackMode === 'instant' || signal.aborted) {
      if (!signal.aborted || this.snapOnAbort) {
        await snapAndFinalize();
      }
      return;
    }

    const plan = computeDiffPlan(oldText, targetContent);

    // If a step only changes whitespace (e.g. auto-indent spaces on empty lines),
    // apply it silently and immediately instead of animating invisible spaces/enters.
    if (isWhitespaceOnlyPlan(oldText, plan)) {
      this.lastStepWasWhitespaceOnly = true;
      await this.replaceEditorContentInstant(editor, targetContent);
      this.applyCursorAndScroll(editor, step.cursor, step.scrollLine);
      return;
    }

    // 1. Apply all deletions in a single edit transaction (no undo spam).
    if (plan.deletions.length > 0) {
      const deleted = await editor.edit(
        (editBuilder) => {
          for (const del of plan.deletions) {
            const startPos = editor.document.positionAt(del.start);
            const endPos = editor.document.positionAt(del.end);
            editBuilder.delete(new vscode.Range(startPos, endPos));
          }
        },
        { undoStopBefore: false, undoStopAfter: false }
      );

      if (!deleted) {
        await snapAndFinalize();
        return;
      }

      const firstVisibleIns = plan.insertions.find((ins) => ins.text.trim().length > 0);
      if (firstVisibleIns && !signal.aborted) {
        const firstInsertLine = editor.document.positionAt(firstVisibleIns.offset).line;
        this.focusDecorator.applyFocus(editor, new Set([firstInsertLine]), { autoClear: false });
        await cancellableDelay(Math.min(config.typingSpeedMs * 3, 60), signal);
      }
    }

    // 2. Type all insertions smoothly in ascending document order, spotlighting
    // only the single line currently being typed.
    const totalInsertChars = plan.insertions.reduce(
      (sum, ins) => sum + ins.text.trim().length,
      0
    );
    const burstSize = chooseBurstSize(totalInsertChars);
    let insertedSoFar = 0;
    let lastLiveLine = -1;
    let lastLiveLineCount = -1;

    const updateLiveTypingFocus = (line: number) => {
      const currentLineCount = editor.document.lineCount;
      if (line !== lastLiveLine || currentLineCount !== lastLiveLineCount) {
        lastLiveLine = line;
        lastLiveLineCount = currentLineCount;
        this.focusDecorator.applyFocus(editor, new Set([line]), { autoClear: false });
      }
    };

    outer: for (const ins of plan.insertions) {
      if (signal.aborted) {
        break;
      }

      const chunks = splitSmartTypingChunks(ins.text, burstSize);
      let liveOffset = ins.offset + insertedSoFar;

      if (ins.text.trim().length > 0) {
        const startPos = editor.document.positionAt(liveOffset);
        editor.revealRange(
          new vscode.Range(startPos, startPos),
          vscode.TextEditorRevealType.InCenterIfOutsideViewport
        );
      }

      for (const chunk of chunks) {
        if (signal.aborted) {
          break outer;
        }

        const insertPos = editor.document.positionAt(liveOffset);
        const ok = await editor.edit(
          (editBuilder) => {
            editBuilder.insert(insertPos, chunk.text);
          },
          { undoStopBefore: false, undoStopAfter: false }
        );

        if (!ok) {
          await snapAndFinalize();
          return;
        }

        liveOffset += chunk.text.length;
        insertedSoFar += chunk.text.length;

        if (chunk.instant) {
          continue;
        }

        const caretPos = editor.document.positionAt(liveOffset);
        editor.selection = new vscode.Selection(caretPos, caretPos);
        updateLiveTypingFocus(caretPos.line);
        editor.revealRange(
          new vscode.Range(caretPos, caretPos),
          vscode.TextEditorRevealType.InCenterIfOutsideViewport
        );

        await cancellableDelay(config.typingSpeedMs, signal);
      }
    }

    if (signal.aborted) {
      if (this.snapOnAbort) {
        await snapAndFinalize();
      }
      return;
    }

    // Guarantee exact final state in case of external edits during typing.
    await snapAndFinalize();
  }

  private async openAndFocusFile(
    uri: vscode.Uri,
    createIfMissing: boolean
  ): Promise<vscode.TextEditor> {
    const active = vscode.window.activeTextEditor;
    if (active && active.document.uri.toString() === uri.toString()) {
      return active;
    }

    if (createIfMissing) {
      try {
        await vscode.workspace.fs.stat(uri);
      } catch {
        await this.ensureParentDirectory(uri);
        await vscode.workspace.fs.writeFile(uri, new Uint8Array());
      }
    }

    const doc = await vscode.workspace.openTextDocument(uri);
    return vscode.window.showTextDocument(doc, { preview: false });
  }

  private async replaceEditorContentInstant(
    editor: vscode.TextEditor,
    content: string
  ): Promise<void> {
    const doc = editor.document;
    const normalized = normalizeLineEndings(content, getDocumentEol(doc));

    if (doc.getText() === normalized) {
      return;
    }

    const fullRange = new vscode.Range(
      doc.positionAt(0),
      doc.positionAt(doc.getText().length)
    );
    await editor.edit(
      (editBuilder) => {
        editBuilder.replace(fullRange, normalized);
      },
      { undoStopBefore: false, undoStopAfter: false }
    );
  }

  private applyCursorAndScroll(
    editor: vscode.TextEditor,
    cursor: CursorPosition,
    scrollLine: number
  ): void {
    const doc = editor.document;
    const maxLine = Math.max(0, doc.lineCount - 1);
    const safeLine = Math.min(Math.max(0, cursor.line), maxLine);
    const lineLen = doc.lineAt(safeLine).text.length;
    const safeChar = Math.min(Math.max(0, cursor.character), lineLen);
    const pos = new vscode.Position(safeLine, safeChar);

    editor.selection = new vscode.Selection(pos, pos);

    const safeScroll = Math.min(Math.max(0, scrollLine), maxLine);
    const scrollPos = new vscode.Position(safeScroll, 0);
    editor.revealRange(new vscode.Range(scrollPos, scrollPos), vscode.TextEditorRevealType.AtTop);
    editor.revealRange(
      new vscode.Range(pos, pos),
      vscode.TextEditorRevealType.InCenterIfOutsideViewport
    );
  }

  private async restoreExistingFile(uri: vscode.Uri, initialContent: string): Promise<void> {
    await this.ensureParentDirectory(uri);
    await vscode.workspace.fs.writeFile(uri, encoder.encode(initialContent));

    const openDoc = findOpenDocument(uri);
    if (!openDoc) {
      return;
    }

    if (openDoc.isDirty) {
      // Revert reloads the exact bytes from disk, clears dirty state, and avoids formatOnSave.
      await vscode.window.showTextDocument(openDoc, { preview: false });
      try {
        await vscode.commands.executeCommand('workbench.action.files.revert');
        return;
      } catch {
        // Fall through to WorkspaceEdit fallback.
      }
    }

    const normalized = normalizeLineEndings(initialContent, getDocumentEol(openDoc));
    if (openDoc.getText() !== normalized) {
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        uri,
        new vscode.Range(openDoc.positionAt(0), openDoc.positionAt(openDoc.getText().length)),
        normalized
      );
      await vscode.workspace.applyEdit(edit);
    }
  }

  private async closeFileTabsSilently(uri: vscode.Uri): Promise<void> {
    // If the document is dirty, revert and close without triggering a save prompt.
    const openDoc = findOpenDocument(uri);
    if (openDoc?.isDirty) {
      try {
        await vscode.window.showTextDocument(openDoc, { preview: false });
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      } catch {
        // Continue to tabGroups close below.
      }
    }

    const tabsToClose = getOpenTabsForUri(uri);
    if (tabsToClose.length > 0) {
      try {
        await vscode.window.tabGroups.close(tabsToClose, true);
      } catch {
        // Ignore tab close failures.
      }
    }
  }

  private async deleteFileIgnoreMissing(uri: vscode.Uri): Promise<void> {
    try {
      await vscode.workspace.fs.delete(uri, { useTrash: false });
    } catch {
      // Ignore FileNotFound or already-deleted files.
    }
  }

  private async ensureParentDirectory(uri: vscode.Uri): Promise<void> {
    const parent = vscode.Uri.joinPath(uri, '..');
    if (parent.toString() !== uri.toString()) {
      await vscode.workspace.fs.createDirectory(parent);
    }
  }

  private reconstructFileStateAt(
    session: StepCastSession,
    filePath: string,
    upToStepIndex: number
  ): ReconstructedFileState {
    for (let i = upToStepIndex; i >= 0; i--) {
      const step = session.steps[i];
      if (step.filePath === filePath) {
        return {
          exists: true,
          content: step.content,
          cursor: step.cursor,
          scrollLine: step.scrollLine,
        };
      }
    }

    const initial = session.initialStates[filePath];
    if (initial === null || initial === undefined) {
      return {
        exists: false,
        content: '',
        cursor: { line: 0, character: 0 },
        scrollLine: 0,
      };
    }

    return {
      exists: true,
      content: initial,
      cursor: { line: 0, character: 0 },
      scrollLine: 0,
    };
  }

  private notifyNonSilent(message: string, kind: 'info' | 'warning'): void {
    const config = getStepCastConfig();
    if (config.silentPlayback) {
      this.statusBar.showTransient(message, kind, 2200);
      return;
    }
    if (kind === 'warning') {
      void vscode.window.showWarningMessage(message);
    } else {
      void vscode.window.showInformationMessage(message);
    }
  }

  dispose(): void {
    this.stopAutoPlay();
    if (this.activeAbortController) {
      this.snapOnAbort = false;
      this.activeAbortController.abort();
    }
    this._onDidChangeState.dispose();
  }
}
