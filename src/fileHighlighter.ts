import * as vscode from 'vscode';
import { getStepCastConfig } from './types';

export type FileHighlightKind = 'create' | 'rename' | 'delete';

interface HighlightEntry {
  kind: FileHighlightKind;
  badge: string;
}

/**
 * Provides temporary Explorer decorations (badge + color + parent propagation)
 * when StepCast creates, renames, or deletes files/folders during playback.
 */
export class FileHighlighter implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly highlighted = new Map<string, HighlightEntry>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly _onDidChangeFileDecorations = new vscode.EventEmitter<
    vscode.Uri | vscode.Uri[] | undefined
  >();

  readonly onDidChangeFileDecorations = this._onDidChangeFileDecorations.event;

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const entry = this.highlighted.get(uri.toString());
    if (!entry) {
      return undefined;
    }

    let color: vscode.ThemeColor;
    let tooltip: string;
    switch (entry.kind) {
      case 'rename':
        color = new vscode.ThemeColor('charts.yellow');
        tooltip = 'Renamed by StepCast';
        break;
      case 'delete':
        color = new vscode.ThemeColor('charts.red');
        tooltip = 'Deleted by StepCast';
        break;
      case 'create':
      default:
        color = new vscode.ThemeColor('charts.green');
        tooltip = 'Created by StepCast';
        break;
    }

    const decoration = new vscode.FileDecoration(entry.badge, tooltip, color);
    decoration.propagate = true;
    return decoration;
  }

  highlightFile(
    uri: vscode.Uri,
    durationMs: number,
    kind: FileHighlightKind = 'create',
    createBadge?: string
  ): void {
    const key = uri.toString();

    const existingTimer = this.timers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.timers.delete(key);
    }

    const badge =
      kind === 'rename'
        ? 'R'
        : kind === 'delete'
          ? '−'
          : (createBadge ?? getStepCastConfig().fileHighlightBadge);

    this.highlighted.set(key, { kind, badge });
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

  clearUri(uri: vscode.Uri): void {
    const key = uri.toString();
    const timer = this.timers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(key);
    }
    if (this.highlighted.delete(key)) {
      this._onDidChangeFileDecorations.fire(uri);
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
