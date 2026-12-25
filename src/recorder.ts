import * as path from 'path';
import * as vscode from 'vscode';
import { SessionStorage } from './storage';
import { STEPCAST_TERMINAL_NAME } from './terminalPlayer';
import { formatCommandLabel } from './terminalUtils';
import { getStepCastConfig, LineRange, StepAction, StepCastSession, StepCastStep } from './types';

const decoder = new TextDecoder('utf-8');
const FS_DEDUP_WINDOW_MS = 1200;

export type SaveStepResult =
  | { status: 'saved'; step: StepCastStep }
  | { status: 'duplicate'; filePath: string }
  | { status: 'no-session' }
  | { status: 'no-editor' }
  | { status: 'ignored-file' };

export type UpdateStepResult =
  | { status: 'updated'; step: StepCastStep }
  | { status: 'no-session' }
  | { status: 'no-active-step' }
  | { status: 'no-editor' }
  | { status: 'ignored-file' }
  | { status: 'file-mismatch'; expected: string; actual: string }
  | { status: 'command-step'; step: StepCastStep }
  | { status: 'unsupported-step'; step: StepCastStep };

function getSelectionLineRange(sel: vscode.Selection): LineRange {
  const startLine = Math.min(sel.start.line, sel.end.line);
  let endLine = Math.max(sel.start.line, sel.end.line);
  if (endLine > startLine && sel.end.character === 0) {
    endLine -= 1;
  }
  return { startLine, endLine };
}

export class Recorder implements vscode.Disposable {
  private session: StepCastSession | undefined;
  private recording = false;
  private suppressDepth = 0;
  private insertAfterIndex: number | undefined;
  private readonly preEditSnapshots = new Map<string, string>();
  private readonly recentCreateTimestamps = new Map<string, number>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly _onDidChangeState = new vscode.EventEmitter<void>();
  private readonly _onDidCaptureStep = new vscode.EventEmitter<StepCastStep>();

  readonly onDidChangeState = this._onDidChangeState.event;
  readonly onDidCaptureStep = this._onDidCaptureStep.event;

  constructor(private readonly storage: SessionStorage) {
    const watcher = vscode.workspace.createFileSystemWatcher('**/*', false, true, true);
    this.disposables.push(
      vscode.workspace.onDidCreateFiles((event) => {
        void this.handleFilesCreated(event.files, true);
      }),
      vscode.workspace.onDidRenameFiles((event) => {
        void this.handleFilesRenamed(event);
      }),
      vscode.workspace.onDidDeleteFiles((event) => {
        void this.handleFilesDeleted(event);
      }),
      vscode.workspace.onDidOpenTextDocument((doc) => {
        this.snapshotDocumentIfNeeded(doc);
      }),
      vscode.workspace.onWillDeleteFiles((event) => {
        if (this.canTrackEvents()) {
          event.waitUntil(this.snapshotFilesBeforeDelete(event.files));
        }
      }),
      watcher,
      watcher.onDidCreate((uri) => {
        void this.handleFilesCreated([uri], false);
      })
    );

    if (typeof vscode.window.onDidEndTerminalShellExecution === 'function') {
      this.disposables.push(
        vscode.window.onDidEndTerminalShellExecution((event) => {
          void this.handleTerminalExecutionEnd(event);
        })
      );
    }
  }

  getActiveSession(): StepCastSession | undefined {
    return this.session;
  }

  isRecording(): boolean {
    return this.recording;
  }

  getInsertAfterIndex(): number | undefined {
    return this.insertAfterIndex;
  }

  setInsertAfterIndex(index: number | undefined): void {
    this.insertAfterIndex = index;
    this._onDidChangeState.fire();
  }

  setSession(session: StepCastSession | undefined, startRecordingNow = false): void {
    this.session = session;
    this.preEditSnapshots.clear();
    this.recentCreateTimestamps.clear();
    this.insertAfterIndex = undefined;
    this.recording = false;
    if (session && startRecordingNow) {
      this.startRecording();
    } else {
      this._onDidChangeState.fire();
    }
  }

  startRecording(): void {
    if (!this.session) {
      return;
    }
    this.recording = true;
    for (const doc of vscode.workspace.textDocuments) {
      this.snapshotDocumentIfNeeded(doc);
    }
    this._onDidChangeState.fire();
  }

  stopRecording(): void {
    if (!this.recording) {
      return;
    }
    this.recording = false;
    this.insertAfterIndex = undefined;
    this._onDidChangeState.fire();
  }

  toggleRecording(): boolean {
    if (!this.session) {
      return false;
    }
    if (this.recording) {
      this.stopRecording();
    } else {
      this.startRecording();
    }
    return this.recording;
  }

  /**
   * Re-entry guard: ensures programmatic file creations or buffer edits during
   * playback and reset never trigger recording listeners.
   */
  async runWithoutTracking<T>(fn: () => Promise<T>): Promise<T> {
    this.suppressDepth++;
    try {
      return await fn();
    } finally {
      this.suppressDepth = Math.max(0, this.suppressDepth - 1);
    }
  }

  async captureBaseline(): Promise<{ files: number; dirs: number } | undefined> {
    if (!this.session) {
      return undefined;
    }
    const snapshot = await this.storage.scanWorkspaceSnapshot();
    this.session.baselineFiles = snapshot.files;
    this.session.baselineDirs = snapshot.dirs;
    await this.persistSession();
    return { files: snapshot.files.length, dirs: snapshot.dirs.length };
  }

  private canTrackEvents(): boolean {
    return this.recording && this.suppressDepth === 0 && this.session !== undefined;
  }

  private async persistSession(capturedSteps?: readonly StepCastStep[]): Promise<void> {
    if (!this.session) {
      return;
    }
    await this.runWithoutTracking(() => this.storage.saveSession(this.session!));
    this._onDidChangeState.fire();
    if (capturedSteps) {
      for (const step of capturedSteps) {
        this._onDidCaptureStep.fire(step);
      }
    }
  }

  private snapshotDocumentIfNeeded(doc: vscode.TextDocument): void {
    if (!this.canTrackEvents() || doc.uri.scheme !== 'file') {
      return;
    }
    const filePath = this.storage.toSessionFilePath(doc.uri);
    if (!filePath || filePath in this.session!.initialStates || this.preEditSnapshots.has(filePath)) {
      return;
    }
    this.preEditSnapshots.set(filePath, doc.getText());
  }

  private async snapshotFilesBeforeDelete(uris: readonly vscode.Uri[]): Promise<void> {
    if (!this.canTrackEvents()) {
      return;
    }
    await Promise.all(
      uris.map(async (uri) => {
        const filePath = this.storage.toSessionFilePath(uri);
        if (!filePath || filePath in this.session!.initialStates || this.preEditSnapshots.has(filePath)) {
          return;
        }
        const openDoc = vscode.workspace.textDocuments.find(
          (d) => d.uri.toString() === uri.toString()
        );
        if (openDoc) {
          this.preEditSnapshots.set(filePath, openDoc.getText());
          return;
        }
        try {
          const bytes = await vscode.workspace.fs.readFile(uri);
          this.preEditSnapshots.set(filePath, decoder.decode(bytes));
        } catch {
          // Ignore directories or unreadable files.
        }
      })
    );
  }

  private isRecentlyCreated(filePath: string): boolean {
    const now = Date.now();
    const prev = this.recentCreateTimestamps.get(filePath);
    if (prev !== undefined && now - prev < FS_DEDUP_WINDOW_MS) {
      return true;
    }
    this.recentCreateTimestamps.set(filePath, now);
    if (this.recentCreateTimestamps.size > 200) {
      for (const [k, ts] of this.recentCreateTimestamps) {
        if (now - ts > FS_DEDUP_WINDOW_MS * 4) {
          this.recentCreateTimestamps.delete(k);
        }
      }
    }
    return false;
  }

  private pushStep(step: StepCastStep): void {
    if (!this.session) {
      return;
    }
    if (
      this.insertAfterIndex !== undefined &&
      this.insertAfterIndex >= -1 &&
      this.insertAfterIndex < this.session.steps.length
    ) {
      const insertPos = this.insertAfterIndex + 1;
      this.session.steps.splice(insertPos, 0, step);
      this.insertAfterIndex = insertPos;
    } else {
      this.session.steps.push(step);
    }
  }

  private async handleFilesCreated(
    uris: readonly vscode.Uri[],
    fromVsCodeEvent: boolean
  ): Promise<void> {
    if (!this.canTrackEvents()) {
      return;
    }

    const session = this.session!;
    const config = getStepCastConfig();
    let changed = false;
    const captured: StepCastStep[] = [];

    for (const uri of uris) {
      const filePath = this.storage.toSessionFilePath(uri);
      if (!filePath || this.isRecentlyCreated(filePath)) {
        continue;
      }

      let isDir = false;
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        isDir = (stat.type & vscode.FileType.Directory) !== 0;
      } catch {
        continue;
      }

      if (isDir) {
        if (fromVsCodeEvent && config.autoRecordFileChanges) {
          const step: StepCastStep = {
            id: this.nextStepId(session),
            action: 'createFolder',
            label: `Create folder ${path.posix.basename(filePath)}`,
            filePath,
            content: '',
            cursor: { line: 0, character: 0 },
            scrollLine: 0,
          };
          this.pushStep(step);
          captured.push(step);
          changed = true;
        }
        continue;
      }

      if (!(filePath in session.initialStates)) {
        session.initialStates[filePath] = null;
        changed = true;
      }

      if (config.autoRecordFileCreation) {
        let initialText = '';
        if (!fromVsCodeEvent) {
          try {
            const bytes = await vscode.workspace.fs.readFile(uri);
            if (bytes.byteLength <= 65536) {
              initialText = decoder.decode(bytes);
            }
          } catch {
            // Keep empty content if unreadable.
          }
        }
        const step: StepCastStep = {
          id: this.nextStepId(session),
          action: 'createFile',
          label: `Create ${path.posix.basename(filePath)}`,
          filePath,
          content: initialText,
          cursor: { line: 0, character: 0 },
          scrollLine: 0,
        };
        this.pushStep(step);
        captured.push(step);
        changed = true;
      }
    }

    if (changed) {
      await this.persistSession(captured);
    }
  }

  private async handleFilesRenamed(event: vscode.FileRenameEvent): Promise<void> {
    if (!this.canTrackEvents() || !getStepCastConfig().autoRecordFileChanges) {
      return;
    }

    const session = this.session!;
    const captured: StepCastStep[] = [];

    for (const { oldUri, newUri } of event.files) {
      const oldPath = this.storage.toSessionFilePath(oldUri);
      const newPath = this.storage.toSessionFilePath(newUri);
      if (!oldPath || !newPath || oldPath === newPath) {
        continue;
      }

      try {
        const stat = await vscode.workspace.fs.stat(newUri);
        if ((stat.type & vscode.FileType.Directory) !== 0) {
          continue;
        }
      } catch {
        continue;
      }

      let content = '';
      try {
        content = decoder.decode(await vscode.workspace.fs.readFile(newUri));
      } catch {
        // Ignore read failure.
      }

      if (!(oldPath in session.initialStates)) {
        session.initialStates[oldPath] = this.preEditSnapshots.get(oldPath) ?? content;
      }
      if (!(newPath in session.initialStates)) {
        session.initialStates[newPath] = null;
      }

      const step: StepCastStep = {
        id: this.nextStepId(session),
        action: 'renameFile',
        label: `Rename ${path.posix.basename(oldPath)} → ${path.posix.basename(newPath)}`,
        oldFilePath: oldPath,
        filePath: newPath,
        content,
        cursor: { line: 0, character: 0 },
        scrollLine: 0,
      };
      this.pushStep(step);
      captured.push(step);
    }

    if (captured.length > 0) {
      await this.persistSession(captured);
    }
  }

  private async handleFilesDeleted(event: vscode.FileDeleteEvent): Promise<void> {
    if (!this.canTrackEvents() || !getStepCastConfig().autoRecordFileChanges) {
      return;
    }

    const session = this.session!;
    const captured: StepCastStep[] = [];

    for (const uri of event.files) {
      const filePath = this.storage.toSessionFilePath(uri);
      if (!filePath) {
        continue;
      }

      if (!(filePath in session.initialStates)) {
        const snapshot = this.preEditSnapshots.get(filePath);
        if (snapshot !== undefined) {
          session.initialStates[filePath] = snapshot;
        }
      }

      const step: StepCastStep = {
        id: this.nextStepId(session),
        action: 'deleteFile',
        label: `Delete ${path.posix.basename(filePath)}`,
        filePath,
        content: '',
        cursor: { line: 0, character: 0 },
        scrollLine: 0,
      };
      this.pushStep(step);
      captured.push(step);
    }

    if (captured.length > 0) {
      await this.persistSession(captured);
    }
  }

  private async handleTerminalExecutionEnd(
    event: vscode.TerminalShellExecutionEndEvent
  ): Promise<void> {
    if (
      !this.canTrackEvents() ||
      !getStepCastConfig().autoRecordTerminalCommands ||
      event.terminal.name === STEPCAST_TERMINAL_NAME
    ) {
      return;
    }

    const command = event.execution.commandLine.value.trim();
    if (!command) {
      return;
    }

    const cwd = event.execution.cwd
      ? this.storage.toSessionDirectoryPath(event.execution.cwd)
      : undefined;

    await this.recordTerminalCommand(command, cwd);
  }

  async recordTerminalCommand(
    command: string,
    cwd?: string,
    clearBefore = false
  ): Promise<StepCastStep | undefined> {
    if (!this.session) {
      return undefined;
    }
    const trimmed = command.trim();
    if (!trimmed) {
      return undefined;
    }

    const step: StepCastStep = {
      id: this.nextStepId(this.session),
      action: 'runCommand',
      label: formatCommandLabel(trimmed),
      filePath: '',
      content: '',
      cursor: { line: 0, character: 0 },
      scrollLine: 0,
      command: trimmed,
      ...(cwd ? { cwd } : {}),
      ...(clearBefore ? { clearBefore: true } : {}),
    };

    this.pushStep(step);
    await this.persistSession([step]);
    return step;
  }

  async recordSpotlight(customLabel?: string): Promise<SaveStepResult> {
    const resolved = this.resolveActiveEditorTarget();
    if ('status' in resolved) {
      return resolved;
    }
    const { session, editor, filePath } = resolved;

    const range = getSelectionLineRange(editor.selection);
    const baseName = path.posix.basename(filePath);
    const rangeText =
      range.startLine === range.endLine
        ? `L${range.startLine + 1}`
        : `L${range.startLine + 1}–L${range.endLine + 1}`;

    if (!(filePath in session.initialStates)) {
      session.initialStates[filePath] = await this.resolveInitialContent(filePath, editor.document);
    }

    const step: StepCastStep = {
      id: this.nextStepId(session),
      action: 'spotlight',
      label: customLabel?.trim() || `Spotlight ${baseName} (${rangeText})`,
      filePath,
      content: '',
      highlightRange: range,
      cursor: { line: range.startLine, character: 0 },
      scrollLine: editor.visibleRanges[0]?.start.line ?? range.startLine,
    };

    this.pushStep(step);
    await this.persistSession([step]);
    return { status: 'saved', step };
  }

  async recordCloseTab(): Promise<SaveStepResult> {
    const resolved = this.resolveActiveEditorTarget();
    if ('status' in resolved) {
      return resolved;
    }
    const { session, filePath } = resolved;

    const step: StepCastStep = {
      id: this.nextStepId(session),
      action: 'closeTab',
      label: `Close ${path.posix.basename(filePath)}`,
      filePath,
      content: '',
      cursor: { line: 0, character: 0 },
      scrollLine: 0,
    };

    this.pushStep(step);
    await this.persistSession([step]);
    return { status: 'saved', step };
  }

  async saveStep(): Promise<SaveStepResult> {
    const resolved = this.resolveActiveEditorTarget();
    if ('status' in resolved) {
      return resolved;
    }
    const { session, editor, filePath } = resolved;

    const content = editor.document.getText();
    const searchLimit =
      this.insertAfterIndex !== undefined
        ? Math.min(this.insertAfterIndex, session.steps.length - 1)
        : session.steps.length - 1;
    const previousFileStep = this.findLastContentStepForFile(session, filePath, searchLimit);
    if (previousFileStep && previousFileStep.content === content) {
      return { status: 'duplicate', filePath };
    }

    if (!(filePath in session.initialStates)) {
      session.initialStates[filePath] = await this.resolveInitialContent(filePath, editor.document);
    }

    const action: StepAction =
      session.initialStates[filePath] === null && !previousFileStep ? 'createFile' : 'edit';
    const baseName = path.posix.basename(filePath);
    const step: StepCastStep = {
      id: this.nextStepId(session),
      action,
      label: action === 'createFile' ? `Create ${baseName}` : `Edit ${baseName}`,
      filePath,
      content,
      cursor: {
        line: editor.selection.active.line,
        character: editor.selection.active.character,
      },
      scrollLine: editor.visibleRanges[0]?.start.line ?? 0,
    };

    this.pushStep(step);
    await this.persistSession();
    return { status: 'saved', step };
  }

  async updateStep(stepIndex: number): Promise<UpdateStepResult> {
    if (!this.session) {
      return { status: 'no-session' };
    }
    if (stepIndex < 0 || stepIndex >= this.session.steps.length) {
      return { status: 'no-active-step' };
    }

    const targetStep = this.session.steps[stepIndex];
    if (targetStep.action === 'runCommand') {
      return { status: 'command-step', step: targetStep };
    }
    if (
      targetStep.action !== 'edit' &&
      targetStep.action !== 'createFile' &&
      targetStep.action !== 'spotlight'
    ) {
      return { status: 'unsupported-step', step: targetStep };
    }

    const resolved = this.resolveActiveEditorTarget();
    if ('status' in resolved) {
      return resolved;
    }
    const { editor, filePath } = resolved;

    if (targetStep.filePath !== filePath) {
      return { status: 'file-mismatch', expected: targetStep.filePath, actual: filePath };
    }

    if (targetStep.action === 'spotlight') {
      const range = getSelectionLineRange(editor.selection);
      targetStep.highlightRange = range;
      targetStep.cursor = { line: range.startLine, character: 0 };
      targetStep.scrollLine = editor.visibleRanges[0]?.start.line ?? range.startLine;
    } else {
      targetStep.content = editor.document.getText();
      targetStep.cursor = {
        line: editor.selection.active.line,
        character: editor.selection.active.character,
      };
      targetStep.scrollLine = editor.visibleRanges[0]?.start.line ?? 0;
    }

    await this.persistSession();
    return { status: 'updated', step: targetStep };
  }

  async updateCommandStep(
    stepIndex: number,
    command: string,
    clearBefore?: boolean
  ): Promise<StepCastStep | undefined> {
    const targetStep = this.session?.steps[stepIndex];
    const trimmed = command.trim();
    if (!targetStep || targetStep.action !== 'runCommand' || !trimmed) {
      return undefined;
    }
    targetStep.command = trimmed;
    targetStep.label = formatCommandLabel(trimmed);
    if (clearBefore !== undefined) {
      if (clearBefore) {
        targetStep.clearBefore = true;
      } else {
        delete targetStep.clearBefore;
      }
    }
    await this.persistSession();
    return targetStep;
  }

  async renameStep(stepIndex: number, newLabel: string): Promise<boolean> {
    const targetStep = this.session?.steps[stepIndex];
    const trimmed = newLabel.trim();
    if (!targetStep || !trimmed) {
      return false;
    }
    targetStep.label = trimmed;
    await this.persistSession();
    return true;
  }

  async setStepChapter(stepIndex: number, chapterTitle: string | undefined): Promise<boolean> {
    const targetStep = this.session?.steps[stepIndex];
    if (!targetStep) {
      return false;
    }
    const trimmed = chapterTitle?.trim();
    if (trimmed) {
      targetStep.chapterTitle = trimmed;
    } else {
      delete targetStep.chapterTitle;
    }
    await this.persistSession();
    return true;
  }

  async moveStep(fromIndex: number, toIndex: number): Promise<boolean> {
    const steps = this.session?.steps;
    if (
      !steps ||
      fromIndex < 0 ||
      fromIndex >= steps.length ||
      toIndex < 0 ||
      toIndex >= steps.length ||
      fromIndex === toIndex
    ) {
      return false;
    }
    const [moved] = steps.splice(fromIndex, 1);
    steps.splice(toIndex, 0, moved);
    await this.persistSession();
    return true;
  }

  async deleteStep(stepIndex: number): Promise<StepCastStep | undefined> {
    const steps = this.session?.steps;
    if (!steps || stepIndex < 0 || stepIndex >= steps.length) {
      return undefined;
    }
    const [removed] = steps.splice(stepIndex, 1);
    await this.persistSession();
    return removed;
  }

  async mergeStepWithNext(stepIndex: number): Promise<boolean> {
    const steps = this.session?.steps;
    if (!steps || stepIndex < 0 || stepIndex + 1 >= steps.length) {
      return false;
    }
    const first = steps[stepIndex];
    const second = steps[stepIndex + 1];
    if (
      first.filePath !== second.filePath ||
      (first.action !== 'edit' && first.action !== 'createFile') ||
      second.action !== 'edit'
    ) {
      return false;
    }

    first.content = second.content;
    first.cursor = second.cursor;
    first.scrollLine = second.scrollLine;
    if (!first.chapterTitle && second.chapterTitle) {
      first.chapterTitle = second.chapterTitle;
    }
    steps.splice(stepIndex + 1, 1);
    await this.persistSession();
    return true;
  }

  private resolveActiveEditorTarget():
    | { session: StepCastSession; editor: vscode.TextEditor; filePath: string }
    | { status: 'no-session' | 'no-editor' | 'ignored-file' } {
    if (!this.session) {
      return { status: 'no-session' };
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      return { status: 'no-editor' };
    }
    const filePath = this.storage.toSessionFilePath(editor.document.uri);
    if (!filePath) {
      return { status: 'ignored-file' };
    }
    return { session: this.session, editor, filePath };
  }

  private async resolveInitialContent(
    filePath: string,
    document: vscode.TextDocument
  ): Promise<string> {
    const snapshot = this.preEditSnapshots.get(filePath);
    if (snapshot !== undefined) {
      return snapshot;
    }
    if (document.isDirty && document.uri.scheme === 'file') {
      try {
        return decoder.decode(await vscode.workspace.fs.readFile(document.uri));
      } catch {
        // File might not exist on disk yet.
      }
    }
    return '';
  }

  private findLastContentStepForFile(
    session: StepCastSession,
    filePath: string,
    maxIndex: number
  ): StepCastStep | undefined {
    for (let i = maxIndex; i >= 0; i--) {
      const s = session.steps[i];
      if (
        s.filePath === filePath &&
        (s.action === 'edit' || s.action === 'createFile' || s.action === 'renameFile')
      ) {
        return s;
      }
    }
    return undefined;
  }

  private nextStepId(session: StepCastSession): string {
    let maxNum = session.steps.length;
    for (const step of session.steps) {
      const match = /^step-(\d+)$/.exec(step.id);
      if (match) {
        const n = Number(match[1]);
        if (n >= maxNum) {
          maxNum = n;
        }
      }
    }
    return `step-${maxNum + 1}`;
  }

  dispose(): void {
    this._onDidChangeState.dispose();
    this._onDidCaptureStep.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
