import * as path from 'path';
import * as vscode from 'vscode';
import { SessionStorage } from './storage';
import { STEPCAST_TERMINAL_NAME } from './terminalPlayer';
import { formatCommandLabel } from './terminalUtils';
import { getStepCastConfig, StepAction, StepCastSession, StepCastStep } from './types';

const decoder = new TextDecoder('utf-8');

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
  | { status: 'command-step'; step: StepCastStep };

export class Recorder implements vscode.Disposable {
  private session: StepCastSession | undefined;
  private recording = false;
  private suppressDepth = 0;
  private readonly preEditSnapshots = new Map<string, string>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly _onDidChangeState = new vscode.EventEmitter<void>();
  private readonly _onDidCaptureStep = new vscode.EventEmitter<StepCastStep>();

  readonly onDidChangeState = this._onDidChangeState.event;
  readonly onDidCaptureStep = this._onDidCaptureStep.event;

  constructor(private readonly storage: SessionStorage) {
    this.disposables.push(
      vscode.workspace.onDidCreateFiles((event) => {
        void this.handleFilesCreated(event);
      }),
      vscode.workspace.onDidOpenTextDocument((doc) => {
        this.snapshotDocumentIfNeeded(doc);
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

  setSession(session: StepCastSession | undefined, startRecordingNow = false): void {
    this.session = session;
    this.preEditSnapshots.clear();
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
    this.snapshotOpenDocuments();
    this._onDidChangeState.fire();
  }

  stopRecording(): void {
    if (!this.recording) {
      return;
    }
    this.recording = false;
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

  private snapshotOpenDocuments(): void {
    for (const doc of vscode.workspace.textDocuments) {
      this.snapshotDocumentIfNeeded(doc);
    }
  }

  private snapshotDocumentIfNeeded(doc: vscode.TextDocument): void {
    if (!this.recording || this.suppressDepth > 0 || !this.session) {
      return;
    }
    if (doc.uri.scheme !== 'file') {
      return;
    }
    const filePath = this.storage.toSessionFilePath(doc.uri);
    if (!filePath) {
      return;
    }
    if (filePath in this.session.initialStates || this.preEditSnapshots.has(filePath)) {
      return;
    }
    this.preEditSnapshots.set(filePath, doc.getText());
  }

  private async handleFilesCreated(event: vscode.FileCreateEvent): Promise<void> {
    if (!this.recording || this.suppressDepth > 0 || !this.session) {
      return;
    }

    const config = getStepCastConfig();
    let changed = false;

    for (const uri of event.files) {
      const filePath = this.storage.toSessionFilePath(uri);
      if (!filePath) {
        continue;
      }

      // Skip directories; only track actual files.
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        if ((stat.type & vscode.FileType.Directory) !== 0) {
          continue;
        }
      } catch {
        continue;
      }

      if (!(filePath in this.session.initialStates)) {
        this.session.initialStates[filePath] = null;
        changed = true;
      }

      if (config.autoRecordFileCreation) {
        const step: StepCastStep = {
          id: this.nextStepId(this.session),
          action: 'createFile',
          label: `Create ${path.posix.basename(filePath)}`,
          filePath,
          content: '',
          cursor: { line: 0, character: 0 },
          scrollLine: 0,
        };
        this.session.steps.push(step);
        changed = true;
      }
    }

    if (changed) {
      await this.runWithoutTracking(() => this.storage.saveSession(this.session!));
      this._onDidChangeState.fire();
    }
  }

  private async handleTerminalExecutionEnd(
    event: vscode.TerminalShellExecutionEndEvent
  ): Promise<void> {
    if (!this.recording || this.suppressDepth > 0 || !this.session) {
      return;
    }

    const config = getStepCastConfig();
    if (!config.autoRecordTerminalCommands) {
      return;
    }

    if (event.terminal.name === STEPCAST_TERMINAL_NAME) {
      return;
    }

    const command = event.execution.commandLine.value.trim();
    if (!command) {
      return;
    }

    const cwd = event.execution.cwd
      ? this.storage.toSessionDirectoryPath(event.execution.cwd)
      : undefined;

    await this.appendCommandStep(command, cwd);
  }

  async recordTerminalCommand(command: string, cwd?: string): Promise<StepCastStep | undefined> {
    if (!this.session) {
      return undefined;
    }
    const trimmed = command.trim();
    if (!trimmed) {
      return undefined;
    }
    return this.appendCommandStep(trimmed, cwd);
  }

  private async appendCommandStep(command: string, cwd?: string): Promise<StepCastStep> {
    const step: StepCastStep = {
      id: this.nextStepId(this.session!),
      action: 'runCommand',
      label: formatCommandLabel(command),
      filePath: '',
      content: '',
      cursor: { line: 0, character: 0 },
      scrollLine: 0,
      command,
      ...(cwd ? { cwd } : {}),
    };

    this.session!.steps.push(step);
    await this.runWithoutTracking(() => this.storage.saveSession(this.session!));
    this._onDidChangeState.fire();
    this._onDidCaptureStep.fire(step);
    return step;
  }

  async saveStep(): Promise<SaveStepResult> {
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

    const content = editor.document.getText();
    const cursor = {
      line: editor.selection.active.line,
      character: editor.selection.active.character,
    };
    const scrollLine = editor.visibleRanges[0]?.start.line ?? 0;

    // Deduplicate against the most recent step for the same file.
    const previousFileStep = this.findLastStepForFile(this.session, filePath);
    if (previousFileStep && previousFileStep.content === content) {
      return { status: 'duplicate', filePath };
    }

    // Ensure initialStates has the pre-edit state of this file.
    if (!(filePath in this.session.initialStates)) {
      const initialContent = await this.resolveInitialContent(filePath, editor.document);
      this.session.initialStates[filePath] = initialContent;
    }

    // If the file was created during this session and autoRecordFileCreation was false,
    // tag the first Save Step for this file as `createFile`.
    let action: StepAction = 'edit';
    if (this.session.initialStates[filePath] === null && !previousFileStep) {
      action = 'createFile';
    }

    const baseName = path.posix.basename(filePath);
    const step: StepCastStep = {
      id: this.nextStepId(this.session),
      action,
      label: action === 'createFile' ? `Create ${baseName}` : `Edit ${baseName}`,
      filePath,
      content,
      cursor,
      scrollLine,
    };

    this.session.steps.push(step);
    await this.runWithoutTracking(() => this.storage.saveSession(this.session!));
    this._onDidChangeState.fire();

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

    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      return { status: 'no-editor' };
    }

    const filePath = this.storage.toSessionFilePath(editor.document.uri);
    if (!filePath) {
      return { status: 'ignored-file' };
    }

    if (targetStep.filePath !== filePath) {
      return {
        status: 'file-mismatch',
        expected: targetStep.filePath,
        actual: filePath,
      };
    }

    targetStep.content = editor.document.getText();
    targetStep.cursor = {
      line: editor.selection.active.line,
      character: editor.selection.active.character,
    };
    targetStep.scrollLine = editor.visibleRanges[0]?.start.line ?? 0;

    await this.runWithoutTracking(() => this.storage.saveSession(this.session!));
    this._onDidChangeState.fire();

    return { status: 'updated', step: targetStep };
  }

  async updateCommandStep(stepIndex: number, command: string): Promise<StepCastStep | undefined> {
    if (!this.session || stepIndex < 0 || stepIndex >= this.session.steps.length) {
      return undefined;
    }
    const targetStep = this.session.steps[stepIndex];
    if (targetStep.action !== 'runCommand') {
      return undefined;
    }
    const trimmed = command.trim();
    if (!trimmed) {
      return undefined;
    }
    targetStep.command = trimmed;
    targetStep.label = formatCommandLabel(trimmed);
    await this.runWithoutTracking(() => this.storage.saveSession(this.session!));
    this._onDidChangeState.fire();
    return targetStep;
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
        const bytes = await vscode.workspace.fs.readFile(document.uri);
        return decoder.decode(bytes);
      } catch {
        // File might not exist on disk yet.
      }
    }

    return '';
  }

  private findLastStepForFile(
    session: StepCastSession,
    filePath: string
  ): StepCastStep | undefined {
    for (let i = session.steps.length - 1; i >= 0; i--) {
      if (session.steps[i].filePath === filePath) {
        return session.steps[i];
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
