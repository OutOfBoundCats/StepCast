import * as vscode from 'vscode';

/**
 * Provides temporary Explorer decorations ("NEW" badge + green tint)
 * when StepCast creates a new file during playback.
 */
export class FileHighlighter implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly highlighted = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly _onDidChangeFileDecorations = new vscode.EventEmitter<
    vscode.Uri | vscode.Uri[] | undefined
  >();

  readonly onDidChangeFileDecorations = this._onDidChangeFileDecorations.event;

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (!this.highlighted.has(uri.toString())) {
      return undefined;
    }

    const color = new vscode.ThemeColor('charts.green');
    try {
      // Spec requests badge "NEW"; fall back to "N+" if the host VS Code build
      // strictly enforces the 2-character badge length limit.
      return new vscode.FileDecoration('NEW', 'Created by StepCast', color);
    } catch {
      return new vscode.FileDecoration('N+', 'Created by StepCast', color);
    }
  }

  highlightFile(uri: vscode.Uri, durationMs: number): void {
    const key = uri.toString();

    const existingTimer = this.timers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.timers.delete(key);
    }

    this.highlighted.add(key);
    this._onDidChangeFileDecorations.fire(uri);

    if (durationMs > 0) {
      const timer = setTimeout(() => {
        this.timers.delete(key);
        if (this.highlighted.delete(key)) {
          this._onDidChangeFileDecorations.fire(uri);
        }
      }, durationMs);
      this.timers.set(key, timer);
    }
  }

  clearAll(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();

    if (this.highlighted.size > 0) {
      this.highlighted.clear();
      this._onDidChangeFileDecorations.fire(undefined);
    }
  }

  dispose(): void {
    this.clearAll();
    this._onDidChangeFileDecorations.dispose();
  }
}
