import * as vscode from 'vscode';
import { cancellableDelay } from './asyncUtils';
import { ChapterTracker } from './chapters';
import {
  chooseBurstSize,
  computeChangedLines,
  computeChunkDelayMs,
  computeDiffPlan,
  computeLineDelayMs,
  isWhitespaceOnlyPlan,
  normalizeLineEndings,
  recordTypedChunkLines,
  splitSmartTypingChunks,
} from './diffEngine';
import { FileHighlighter, FileHighlightKind } from './fileHighlighter';
import { FocusDecorator } from './focusDecorator';
import { Recorder } from './recorder';
import { StatusBarController } from './statusBar';
import { SessionStorage } from './storage';
import { StudioModeController } from './studioMode';
import { StepCastTerminal } from './terminalPlayer';
import {
  CursorPosition,
  getStepCastConfig,
  StepCastConfig,
  StepCastSession,
  StepCastStep,
} from './types';
import {
  CleanRoomPlan,
  computeCleanRoomPlan,
  reconstructWorkspaceAtStep,
  shouldOpenCreatedFile,
} from './workspaceCleaner';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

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
  private cachedConfig: StepCastConfig | undefined;
  private readonly configListener: vscode.Disposable;
  private readonly tabAccessOrder: string[] = [];
  private readonly _onDidChangeState = new vscode.EventEmitter<void>();

  readonly onDidChangeState = this._onDidChangeState.event;

  constructor(
    private readonly storage: SessionStorage,
    private readonly recorder: Recorder,
    private readonly fileHighlighter: FileHighlighter,
    private readonly focusDecorator: FocusDecorator,
    private readonly statusBar: StatusBarController,
    private readonly terminalPlayer: StepCastTerminal,
    private readonly studioMode: StudioModeController,
    private readonly chapterTracker: ChapterTracker
  ) {
    this.configListener = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('stepcast')) {
        this.cachedConfig = undefined;
      }
    });
  }

  private getLiveConfig(): StepCastConfig {
    if (!this.cachedConfig) {
      this.cachedConfig = getStepCastConfig();
    }
    return this.cachedConfig;
  }

  getCurrentStepIndex(): number {
    return this.currentStepIndex;
  }

  isAutoPlaying(): boolean {
    return this.autoPlaying;
  }

  isAnimating(): boolean {
    return this.activeAnimationPromise !== null;
  }

  onSessionChanged(): void {
    this.stopAutoPlay();
    if (this.activeAbortController) {
      this.snapOnAbort = false;
      this.activeAbortController.abort();
    }
    this.terminalPlayer.close();
    this.currentStepIndex = -1;
    this.tabAccessOrder.length = 0;
    this.chapterTracker.clear();
    this.focusDecorator.clearAll();
    this._onDidChangeState.fire();
  }

  clampStepIndex(): void {
    const session = this.recorder.getActiveSession();
    if (!session) {
      this.currentStepIndex = -1;
      return;
    }
    if (this.currentStepIndex >= session.steps.length) {
      this.currentStepIndex = session.steps.length - 1;
    }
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
    const cleanedCount = await this.resetWorkspaceToInitialStates(session);
    this.chapterTracker.startTake();

    this._onDidChangeState.fire();
    const detail = cleanedCount > 0 ? ` (cleaned ${cleanedCount} extra items)` : '';
    this.notifyNonSilent(`StepCast: Reset to start${detail}.`, 'info');
  }

  async jumpToStep(targetIndex: number): Promise<void> {
    const session = this.recorder.getActiveSession();
    if (!session) {
      return;
    }

    this.stopAutoPlay();
    await this.cancelActiveAnimation(false);
    this.recorder.stopRecording();

    const clamped = Math.max(-1, Math.min(targetIndex, session.steps.length - 1));
    if (clamped === -1) {
      await this.resetToStart();
      return;
    }

    const reconstructed = reconstructWorkspaceAtStep(session, clamped);
    const config = this.getLiveConfig();

    this.focusDecorator.clearAll();
    this.fileHighlighter.clearAll();
    this.focusDecorator.setSuppressAutoClear(true);

    try {
      await this.recorder.runWithoutTracking(async () => {
        for (const trackedPath of this.collectAllTrackedFilePaths(session)) {
          if (!reconstructed.files.has(trackedPath)) {
            const uri = this.storage.resolveFileUri(trackedPath);
            await this.closeFileTabsSilently(uri);
            await this.deleteFileIgnoreMissing(uri, config.resetUseTrash);
          }
        }

        for (const folderPath of reconstructed.folders) {
          try {
            await vscode.workspace.fs.createDirectory(this.storage.resolveFileUri(folderPath));
          } catch {
            // Ignore folder creation failures.
          }
        }

        for (const [filePath, entry] of reconstructed.files) {
          await this.restoreExistingFile(this.storage.resolveFileUri(filePath), entry.content);
        }

        this.currentStepIndex = clamped;
        await this.focusStepEditor(session.steps[clamped], config);
      });
    } finally {
      this.focusDecorator.setSuppressAutoClear(false);
    }

    this._onDidChangeState.fire();
  }

  private collectAllTrackedFilePaths(session: StepCastSession): Set<string> {
    const paths = new Set<string>(Object.keys(session.initialStates));
    for (const step of session.steps) {
      if (step.filePath && step.action !== 'createFolder' && step.action !== 'runCommand') {
        paths.add(step.filePath);
      }
      if (step.oldFilePath) {
        paths.add(step.oldFilePath);
      }
    }
    return paths;
  }

  private async resetWorkspaceToInitialStates(
    session: StepCastSession,
    precomputedPlan?: CleanRoomPlan
  ): Promise<number> {
    const config = this.getLiveConfig();
    this.recorder.stopRecording();
    this.focusDecorator.clearAll();
    this.fileHighlighter.clearAll();
    this.terminalPlayer.close();
    this.tabAccessOrder.length = 0;

    let cleanedItems = 0;
    this.focusDecorator.setSuppressAutoClear(true);
    try {
      await this.recorder.runWithoutTracking(async () => {
        const plan =
          precomputedPlan ??
          computeCleanRoomPlan({
            session,
            ...(await this.getSnapshotForCleaner()),
            cleanUntracked: config.cleanUntrackedOnReset,
            excludeGlobs: config.resetExcludeGlobs,
          });

        for (const filePath of plan.filesToDelete) {
          const uri = this.storage.resolveFileUri(filePath);
          await this.closeFileTabsSilently(uri);
          if (await this.deleteFileIgnoreMissing(uri, config.resetUseTrash)) {
            cleanedItems += 1;
          }
        }

        let firstExistingUri: vscode.Uri | undefined;
        const allowedKeepUris = new Set<string>();
        for (const [filePath, initialContent] of Object.entries(session.initialStates)) {
          if (typeof initialContent === 'string') {
            const uri = this.storage.resolveFileUri(filePath);
            allowedKeepUris.add(uri.toString());
            firstExistingUri ??= uri;
            await this.restoreExistingFile(uri, initialContent);
          }
        }
        if (session.baselineFiles) {
          for (const baseFile of session.baselineFiles) {
            allowedKeepUris.add(this.storage.resolveFileUri(baseFile).toString());
          }
        }

        for (const dirPath of plan.dirsToPrune) {
          if (
            await this.deleteDirectoryIfEmpty(
              this.storage.resolveFileUri(dirPath),
              config.resetUseTrash
            )
          ) {
            cleanedItems += 1;
          }
        }

        if (config.closeStrayTabsOnReset) {
          await this.closeStrayTabs(allowedKeepUris);
        }

        this.currentStepIndex = -1;

        if (firstExistingUri) {
          try {
            const doc = await vscode.workspace.openTextDocument(firstExistingUri);
            await vscode.window.showTextDocument(doc, { preview: false });
            this.recordTabAccess(firstExistingUri);
          } catch {
            // Ignore if opening the first file fails.
          }
        }
      });
    } finally {
      this.focusDecorator.setSuppressAutoClear(false);
    }

    return cleanedItems;
  }

  private async getSnapshotForCleaner(): Promise<{
    currentFiles: string[];
    currentDirs: string[];
  }> {
    const snapshot = await this.storage.scanWorkspaceSnapshot();
    return { currentFiles: snapshot.files, currentDirs: snapshot.dirs };
  }

  /**
   * Checks whether workspace differs from initialStates/baseline, reusing the computed
   * CleanRoomPlan so `resetWorkspaceToInitialStates` never scans disk a second time.
   */
  private async inspectResetState(
    session: StepCastSession,
    config: StepCastConfig
  ): Promise<{ needed: boolean; plan?: CleanRoomPlan }> {
    let plan: CleanRoomPlan | undefined;

    if (config.cleanUntrackedOnReset && session.baselineFiles !== undefined) {
      const snapshot = await this.storage.scanWorkspaceSnapshot();
      plan = computeCleanRoomPlan({
        session,
        currentFiles: snapshot.files,
        currentDirs: snapshot.dirs,
        cleanUntracked: true,
        excludeGlobs: config.resetExcludeGlobs,
      });
      if (plan.filesToDelete.length > 0) {
        return { needed: true, plan };
      }
      const existingDirs = new Set(snapshot.dirs);
      if (plan.dirsToPrune.some((d) => existingDirs.has(d))) {
        return { needed: true, plan };
      }
    }

    for (const [filePath, initialContent] of Object.entries(session.initialStates)) {
      const uri = this.storage.resolveFileUri(filePath);
      if (initialContent === null) {
        try {
          await vscode.workspace.fs.stat(uri);
          return { needed: true, plan };
        } catch {
          if (getOpenTabsForUri(uri).length > 0) {
            return { needed: true, plan };
          }
        }
      } else {
        const expectedLf = normalizeLineEndings(initialContent, '\n');
        const openDoc = findOpenDocument(uri);
        if (openDoc) {
          if (normalizeLineEndings(openDoc.getText(), '\n') !== expectedLf) {
            return { needed: true, plan };
          }
          continue;
        }
        try {
          const bytes = await vscode.workspace.fs.readFile(uri);
          if (normalizeLineEndings(decoder.decode(bytes), '\n') !== expectedLf) {
            return { needed: true, plan };
          }
        } catch {
          return { needed: true, plan };
        }
      }
    }

    return { needed: false, plan };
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

    const config = this.getLiveConfig();
    if (config.autoStudioModeOnPlayback && !this.studioMode.isActive()) {
      await this.studioMode.enable();
    }

    if (this.currentStepIndex === -1) {
      const resetCheck = await this.inspectResetState(session, config);
      if (resetCheck.needed) {
        await this.resetWorkspaceToInitialStates(session, resetCheck.plan);
      }
      if (!this.chapterTracker.isRunning()) {
        this.chapterTracker.startTake();
      }
    }

    this.currentStepIndex += 1;
    this.lastStepWasWhitespaceOnly = false;
    const step = session.steps[this.currentStepIndex];
    this.chapterTracker.recordStepReached(step);
    this._onDidChangeState.fire();

    const controller = new AbortController();
    this.activeAbortController = controller;
    this.snapOnAbort = true;

    const runPromise = (async () => {
      this.focusDecorator.setSuppressAutoClear(true);
      try {
        await this.recorder.runWithoutTracking(async () => {
          if (step.action !== 'runCommand' && config.autoToggleTerminal) {
            await this.terminalPlayer.hidePanelIfShown();
          }

          switch (step.action) {
            case 'createFile':
              await this.playCreateFileStep(
                session,
                this.currentStepIndex,
                step,
                config,
                controller.signal
              );
              break;
            case 'createFolder':
              await this.playCreateFolderStep(step, config, controller.signal);
              break;
            case 'renameFile':
              await this.playRenameFileStep(step, config, controller.signal);
              break;
            case 'deleteFile':
              await this.playDeleteFileStep(step, config, controller.signal);
              break;
            case 'runCommand':
              await this.playRunCommandStep(step, config, controller.signal);
              break;
            case 'spotlight':
              await this.playSpotlightStep(step, config);
              break;
            case 'closeTab':
              await this.closeFileTabsSilently(this.storage.resolveFileUri(step.filePath));
              break;
            case 'edit':
            default:
              await this.playEditStep(step, config, controller.signal);
              break;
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
    const targetIndex = this.currentStepIndex - 1;
    const config = this.getLiveConfig();
    this.currentStepIndex = targetIndex;
    this.focusDecorator.clearAll();

    this.focusDecorator.setSuppressAutoClear(true);
    try {
      await this.recorder.runWithoutTracking(async () => {
        if (leavingStep.action === 'runCommand') {
          this.terminalPlayer.clear();
        } else if (leavingStep.action === 'createFolder') {
          await this.deleteDirectoryIfEmpty(
            this.storage.resolveFileUri(leavingStep.filePath),
            config.resetUseTrash
          );
        } else if (leavingStep.action === 'closeTab') {
          try {
            await this.openAndFocusFile(this.storage.resolveFileUri(leavingStep.filePath), false, config);
          } catch {
            // Ignore if missing.
          }
        } else {
          const reconstructed = reconstructWorkspaceAtStep(session, targetIndex);
          const pathsToSync = new Set<string>();
          if (leavingStep.filePath) {
            pathsToSync.add(leavingStep.filePath);
          }
          if (leavingStep.oldFilePath) {
            pathsToSync.add(leavingStep.oldFilePath);
          }

          for (const syncPath of pathsToSync) {
            const uri = this.storage.resolveFileUri(syncPath);
            const expected = reconstructed.files.get(syncPath);
            if (!expected) {
              await this.closeFileTabsSilently(uri);
              await this.deleteFileIgnoreMissing(uri, config.resetUseTrash);
            } else {
              const editor = await this.openAndFocusFile(uri, true, config);
              await this.replaceEditorContentInstant(editor, expected.content);
              this.applyCursorAndScroll(editor, expected.cursor, expected.scrollLine);
            }
          }
        }

        if (this.currentStepIndex >= 0) {
          const activeStep = session.steps[this.currentStepIndex];
          if (activeStep.filePath !== leavingStep.filePath || activeStep.action === 'spotlight') {
            await this.focusStepEditor(activeStep, config);
          }
        } else {
          const firstExisting = Object.entries(session.initialStates).find(
            ([, val]) => typeof val === 'string'
          );
          if (firstExisting) {
            try {
              await this.openAndFocusFile(this.storage.resolveFileUri(firstExisting[0]), false, config);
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
      const config = this.getLiveConfig();
      const atEnd = this.currentStepIndex + 1 >= session.steps.length;
      const resetCheck =
        !atEnd && this.currentStepIndex === -1
          ? await this.inspectResetState(session, config)
          : { needed: atEnd };

      if (resetCheck.needed) {
        await this.cancelActiveAnimation(false);
        await this.resetWorkspaceToInitialStates(session, resetCheck.plan);
        this.chapterTracker.startTake();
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

        if (!this.lastStepWasWhitespaceOnly) {
          await cancellableDelay(this.getLiveConfig().autoPlayDelayMs, controller.signal);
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

  private async revealHighlightAndHold(
    uri: vscode.Uri,
    kind: FileHighlightKind,
    toastTitle: string,
    config: StepCastConfig,
    signal: AbortSignal,
    holdMs = config.fileHighlightHoldMs
  ): Promise<void> {
    this.fileHighlighter.highlightFile(
      uri,
      config.fileHighlightDurationMs,
      kind,
      config.fileHighlightBadge
    );
    try {
      await vscode.commands.executeCommand('workbench.view.explorer');
      await vscode.commands.executeCommand('revealInExplorer', uri);
    } catch {
      // Explorer commands may be unavailable in headless or single-file windows.
    }

    if (config.showFileCreationToast) {
      void vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: toastTitle,
          cancellable: false,
        },
        () => cancellableDelay(Math.max(1100, holdMs))
      );
    }

    if (holdMs > 0) {
      await cancellableDelay(holdMs, signal);
    }
  }

  private async focusStepEditor(step: StepCastStep, config: StepCastConfig): Promise<void> {
    if (!step.filePath) {
      return;
    }
    if (step.action === 'spotlight') {
      try {
        const editor = await this.openAndFocusFile(this.storage.resolveFileUri(step.filePath), false, config);
        this.applySpotlightFocus(editor, step);
      } catch {
        // Skip if missing.
      }
      return;
    }
    if (step.action === 'edit' || step.action === 'createFile' || step.action === 'renameFile') {
      try {
        const editor = await this.openAndFocusFile(this.storage.resolveFileUri(step.filePath), false, config);
        this.applyCursorAndScroll(editor, step.cursor, step.scrollLine);
      } catch {
        // Skip if missing.
      }
    }
  }

  private async playCreateFileStep(
    session: StepCastSession,
    stepIndex: number,
    step: StepCastStep,
    config: StepCastConfig,
    signal: AbortSignal
  ): Promise<void> {
    const uri = this.storage.resolveFileUri(step.filePath);
    await this.ensureParentDirectory(uri);
    await vscode.workspace.fs.writeFile(uri, new Uint8Array());

    await this.revealHighlightAndHold(
      uri,
      'create',
      `Creating file: ${step.filePath}`,
      config,
      signal
    );

    if (signal.aborted && !this.snapOnAbort) {
      return;
    }

    if (!shouldOpenCreatedFile(session.steps, stepIndex, config.openCreatedFile)) {
      return;
    }

    const editor = await this.openAndFocusFile(uri, false, config);
    this.focusDecorator.clearAll();

    if (step.content.length > 0) {
      await this.applyContentToEditor(editor, step, config, signal);
    } else {
      this.applyCursorAndScroll(editor, step.cursor, step.scrollLine);
    }
  }

  private async playCreateFolderStep(
    step: StepCastStep,
    config: StepCastConfig,
    signal: AbortSignal
  ): Promise<void> {
    const uri = this.storage.resolveFileUri(step.filePath);
    await vscode.workspace.fs.createDirectory(uri);
    await this.revealHighlightAndHold(
      uri,
      'create',
      `Creating folder: ${step.filePath}`,
      config,
      signal
    );
  }

  private async playRenameFileStep(
    step: StepCastStep,
    config: StepCastConfig,
    signal: AbortSignal
  ): Promise<void> {
    if (!step.oldFilePath) {
      return;
    }
    const oldUri = this.storage.resolveFileUri(step.oldFilePath);
    const newUri = this.storage.resolveFileUri(step.filePath);

    await this.closeFileTabsSilently(oldUri);
    await this.ensureParentDirectory(newUri);

    try {
      await vscode.workspace.fs.rename(oldUri, newUri, { overwrite: true });
    } catch {
      await vscode.workspace.fs.writeFile(newUri, encoder.encode(step.content));
    }

    await this.revealHighlightAndHold(
      newUri,
      'rename',
      `Renaming: ${step.oldFilePath} → ${step.filePath}`,
      config,
      signal
    );

    if (signal.aborted && !this.snapOnAbort) {
      return;
    }

    const editor = await this.openAndFocusFile(newUri, false, config);
    if (step.content.length > 0 && editor.document.getText() !== step.content) {
      await this.replaceEditorContentInstant(editor, step.content);
    }
  }

  private async playDeleteFileStep(
    step: StepCastStep,
    config: StepCastConfig,
    signal: AbortSignal
  ): Promise<void> {
    const uri = this.storage.resolveFileUri(step.filePath);
    await this.revealHighlightAndHold(
      uri,
      'delete',
      `Deleting file: ${step.filePath}`,
      config,
      signal,
      Math.min(900, config.fileHighlightHoldMs)
    );

    await this.closeFileTabsSilently(uri);
    await this.deleteFileIgnoreMissing(uri, config.resetUseTrash);
    this.fileHighlighter.clearUri(uri);
  }

  private async playSpotlightStep(step: StepCastStep, config: StepCastConfig): Promise<void> {
    const editor = await this.openAndFocusFile(this.storage.resolveFileUri(step.filePath), false, config);
    this.applySpotlightFocus(editor, step);
  }

  private applySpotlightFocus(editor: vscode.TextEditor, step: StepCastStep): void {
    const maxLine = Math.max(0, editor.document.lineCount - 1);
    const startLine = Math.min(Math.max(0, step.highlightRange?.startLine ?? step.cursor.line), maxLine);
    const endLine = Math.min(Math.max(startLine, step.highlightRange?.endLine ?? startLine), maxLine);

    const spotlightLines = new Set<number>();
    for (let l = startLine; l <= endLine; l++) {
      spotlightLines.add(l);
    }

    const range = new vscode.Range(
      startLine,
      0,
      endLine,
      editor.document.lineAt(endLine).text.length
    );
    editor.selection = new vscode.Selection(startLine, 0, startLine, 0);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
    this.focusDecorator.applyFocus(editor, spotlightLines, { autoClear: false, forceFocus: true });
  }

  private async playEditStep(
    step: StepCastStep,
    config: StepCastConfig,
    signal: AbortSignal
  ): Promise<void> {
    const editor = await this.openAndFocusFile(this.storage.resolveFileUri(step.filePath), true, config);
    this.focusDecorator.clearAll();
    await this.applyContentToEditor(editor, step, config, signal);
  }

  private async playRunCommandStep(
    step: StepCastStep,
    config: StepCastConfig,
    signal: AbortSignal
  ): Promise<void> {
    const command = step.command?.trim();
    if (!command) {
      return;
    }

    await vscode.workspace.saveAll(false);
    this.focusDecorator.clearAll();

    await this.terminalPlayer.playCommand({
      command,
      cwd: this.storage.resolveDirectoryPath(step.cwd),
      relativeCwd: step.cwd,
      promptTemplate: config.terminalPromptTemplate,
      clearBefore: step.clearBefore ?? config.clearTerminalBeforeCommand,
      typingSpeedMs: config.typingSpeedMs,
      naturalTypingCadence: config.naturalTypingCadence,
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
    config: StepCastConfig,
    signal: AbortSignal
  ): Promise<void> {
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
    if (isWhitespaceOnlyPlan(oldText, plan)) {
      this.lastStepWasWhitespaceOnly = true;
      await this.replaceEditorContentInstant(editor, targetContent);
      this.applyCursorAndScroll(editor, step.cursor, step.scrollLine);
      return;
    }

    await this.studioMode.runWithTypingCleanliness(async () => {
      if (plan.deletions.length > 0) {
        const deleted = await editor.edit(
          (editBuilder) => {
            for (const del of plan.deletions) {
              editBuilder.delete(
                new vscode.Range(
                  editor.document.positionAt(del.start),
                  editor.document.positionAt(del.end)
                )
              );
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

      const totalInsertChars = plan.insertions.reduce(
        (sum, ins) => sum + ins.text.trim().length,
        0
      );
      const burstSize = chooseBurstSize(totalInsertChars);
      const writtenLines = new Set<number>();
      let insertedSoFar = 0;
      let lastLiveLine = -1;
      let lastLiveLineCount = -1;
      let lastRenderedWrittenSize = 0;
      let hasTypedVisibleText = false;
      let pausedForNextLine = false;
      let lastTypedLine = -1;
      let cachedLineIndex = -1;
      let cachedLineText = '';

      const waitBetweenLines = async (): Promise<boolean> => {
        const liveCfg = this.getLiveConfig();
        const lineWaitMs = computeLineDelayMs(
          liveCfg.lineDelayMs,
          liveCfg.typingSpeedMs,
          liveCfg.naturalTypingCadence
        );
        await cancellableDelay(lineWaitMs, signal);
        pausedForNextLine = true;
        return signal.aborted;
      };

      outer: for (const ins of plan.insertions) {
        if (signal.aborted) {
          break;
        }

        const chunks = splitSmartTypingChunks(ins.text, burstSize);
        let liveOffset = ins.offset + insertedSoFar;

        if (ins.text.trim().length > 0) {
          const startPos = editor.document.positionAt(liveOffset);
          if (hasTypedVisibleText && !pausedForNextLine && startPos.line !== lastTypedLine) {
            if (await waitBetweenLines()) {
              break outer;
            }
          }
          editor.revealRange(
            new vscode.Range(startPos, startPos),
            vscode.TextEditorRevealType.InCenterIfOutsideViewport
          );
        }

        for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
          const chunk = chunks[chunkIndex];
          if (signal.aborted) {
            break outer;
          }

          const isLastChunk = chunkIndex === chunks.length - 1;
          const startsWithNewline = chunk.text.startsWith('\n') || chunk.text.startsWith('\r');

          // Pause between two lines before starting the next line (skip trailing EOF newlines).
          if (
            startsWithNewline &&
            hasTypedVisibleText &&
            !pausedForNextLine &&
            (!chunk.instant || !isLastChunk)
          ) {
            if (await waitBetweenLines()) {
              break outer;
            }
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

          const caretPos = editor.document.positionAt(liveOffset);
          recordTypedChunkLines(
            writtenLines,
            insertPos.line,
            insertPos.character,
            caretPos.line,
            chunk,
            isLastChunk
          );

          if (chunk.instant) {
            continue;
          }

          editor.selection = new vscode.Selection(caretPos, caretPos);

          const currentLineCount = editor.document.lineCount;
          if (
            writtenLines.size !== lastRenderedWrittenSize ||
            caretPos.line !== lastLiveLine ||
            currentLineCount !== lastLiveLineCount
          ) {
            lastRenderedWrittenSize = writtenLines.size;
            lastLiveLine = caretPos.line;
            lastLiveLineCount = currentLineCount;
            this.focusDecorator.applyFocus(editor, writtenLines, { autoClear: false });
          }

          editor.revealRange(
            new vscode.Range(caretPos, caretPos),
            vscode.TextEditorRevealType.InCenterIfOutsideViewport
          );

          if (caretPos.line !== cachedLineIndex || caretPos.character <= 24) {
            cachedLineIndex = caretPos.line;
            cachedLineText = editor.document.lineAt(caretPos.line).text;
          }

          if (!startsWithNewline) {
            hasTypedVisibleText = true;
            pausedForNextLine = false;
            lastTypedLine = caretPos.line;

            const liveCfg = this.getLiveConfig();
            const delayMs = computeChunkDelayMs(
              chunk.text,
              liveCfg.typingSpeedMs,
              liveCfg.naturalTypingCadence,
              cachedLineText
            );
            await cancellableDelay(delayMs, signal);
          }
        }
      }

      if (signal.aborted) {
        if (this.snapOnAbort) {
          await snapAndFinalize();
        }
        return;
      }

      await snapAndFinalize();
    });
  }

  private recordTabAccess(uri: vscode.Uri): void {
    const key = uri.toString();
    const existingIdx = this.tabAccessOrder.indexOf(key);
    if (existingIdx !== -1) {
      this.tabAccessOrder.splice(existingIdx, 1);
    }
    this.tabAccessOrder.push(key);
  }

  private async enforceMaxOpenTabs(activeUri: vscode.Uri, maxTabs: number): Promise<void> {
    if (maxTabs <= 0) {
      return;
    }

    const activeKey = activeUri.toString();
    const allTextTabs: Array<{ tab: vscode.Tab; uri: vscode.Uri }> = [];
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (tab.input instanceof vscode.TabInputText) {
          allTextTabs.push({ tab, uri: tab.input.uri });
        }
      }
    }

    if (allTextTabs.length <= maxTabs) {
      return;
    }

    const toClose = allTextTabs
      .filter((entry) => entry.uri.toString() !== activeKey && !entry.tab.isDirty)
      .sort(
        (a, b) =>
          this.tabAccessOrder.indexOf(a.uri.toString()) -
          this.tabAccessOrder.indexOf(b.uri.toString())
      )
      .slice(0, allTextTabs.length - maxTabs)
      .map((c) => c.tab);

    if (toClose.length > 0) {
      try {
        await vscode.window.tabGroups.close(toClose, true);
      } catch {
        // Ignore tab close failures.
      }
    }
  }

  private async openAndFocusFile(
    uri: vscode.Uri,
    createIfMissing: boolean,
    config: StepCastConfig
  ): Promise<vscode.TextEditor> {
    const active = vscode.window.activeTextEditor;
    if (active && active.document.uri.toString() === uri.toString()) {
      this.recordTabAccess(uri);
      await this.enforceMaxOpenTabs(uri, config.maxOpenTabs);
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
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    this.recordTabAccess(uri);
    await this.enforceMaxOpenTabs(uri, config.maxOpenTabs);
    return editor;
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
    const safeChar = Math.min(Math.max(0, cursor.character), doc.lineAt(safeLine).text.length);
    const pos = new vscode.Position(safeLine, safeChar);

    editor.selection = new vscode.Selection(pos, pos);
    const scrollPos = new vscode.Position(Math.min(Math.max(0, scrollLine), maxLine), 0);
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

  private async closeStrayTabs(allowedUris: ReadonlySet<string>): Promise<void> {
    const strayTabs: vscode.Tab[] = [];
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (
          tab.input instanceof vscode.TabInputText &&
          !tab.isDirty &&
          !allowedUris.has(tab.input.uri.toString())
        ) {
          strayTabs.push(tab);
        }
      }
    }
    if (strayTabs.length > 0) {
      try {
        await vscode.window.tabGroups.close(strayTabs, true);
      } catch {
        // Ignore tab close failures.
      }
    }
  }

  private async closeFileTabsSilently(uri: vscode.Uri): Promise<void> {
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

  private async deleteFileIgnoreMissing(uri: vscode.Uri, useTrash: boolean): Promise<boolean> {
    try {
      await vscode.workspace.fs.delete(uri, { useTrash });
      return true;
    } catch {
      return false;
    }
  }

  private async deleteDirectoryIfEmpty(uri: vscode.Uri, useTrash: boolean): Promise<boolean> {
    try {
      const entries = await vscode.workspace.fs.readDirectory(uri);
      if (entries.length > 0) {
        return false;
      }
      await vscode.workspace.fs.delete(uri, { recursive: true, useTrash });
      return true;
    } catch {
      return false;
    }
  }

  private async ensureParentDirectory(uri: vscode.Uri): Promise<void> {
    const parent = vscode.Uri.joinPath(uri, '..');
    if (parent.toString() !== uri.toString()) {
      await vscode.workspace.fs.createDirectory(parent);
    }
  }

  private notifyNonSilent(message: string, kind: 'info' | 'warning'): void {
    if (this.getLiveConfig().silentPlayback) {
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
    this.configListener.dispose();
    this._onDidChangeState.dispose();
  }
}
