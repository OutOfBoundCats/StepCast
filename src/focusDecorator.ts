import * as vscode from 'vscode';
import { getStepCastConfig } from './types';

/**
 * Manages a TextEditorDecorationType that dims unchanged lines so
 * viewers immediately focus on the newly typed/modified lines.
 */
export class FocusDecorator implements vscode.Disposable {
  private decorationType: vscode.TextEditorDecorationType | undefined;
  private currentOpacity: string | undefined;
  private dimmedEditors = new Set<vscode.TextEditor>();
  private autoClearTimers = new Map<vscode.TextEditor, ReturnType<typeof setTimeout>>();
  private suppressAutoClear = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (this.suppressAutoClear) {
          return;
        }
        // Clear dimming when the user switches away from a dimmed editor.
        for (const prev of Array.from(this.dimmedEditors)) {
          if (prev !== editor) {
            this.clearEditor(prev);
          }
        }
      })
    );
  }

  private ensureDecorationType(opacity: string): vscode.TextEditorDecorationType {
    if (this.decorationType && this.currentOpacity === opacity) {
      return this.decorationType;
    }

    if (this.decorationType) {
      this.decorationType.dispose();
    }

    this.currentOpacity = opacity;
    this.decorationType = vscode.window.createTextEditorDecorationType({
      opacity,
      isWholeLine: true,
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });

    return this.decorationType;
  }

  setSuppressAutoClear(suppress: boolean): void {
    this.suppressAutoClear = suppress;
  }

  /**
   * Dims every line in `editor` that is NOT in `changedLines` (0-based line indices).
   * Pass `{ autoClear: false }` during active typing so the spotlight stays on the
   * current line until typing completes.
   */
  applyFocus(
    editor: vscode.TextEditor,
    changedLines: ReadonlySet<number>,
    options?: { autoClear?: boolean }
  ): void {
    const config = getStepCastConfig();
    if (!config.focusHighlight) {
      this.clearEditor(editor);
      return;
    }

    const lineCount = editor.document.lineCount;
    if (lineCount === 0 || changedLines.size === 0 || changedLines.size >= lineCount) {
      this.clearEditor(editor);
      return;
    }

    const ranges: vscode.Range[] = [];
    let rangeStart: number | null = null;

    for (let line = 0; line < lineCount; line++) {
      if (!changedLines.has(line)) {
        if (rangeStart === null) {
          rangeStart = line;
        }
      } else if (rangeStart !== null) {
        const endLine = line - 1;
        ranges.push(
          new vscode.Range(rangeStart, 0, endLine, editor.document.lineAt(endLine).text.length)
        );
        rangeStart = null;
      }
    }

    if (rangeStart !== null) {
      const endLine = lineCount - 1;
      ranges.push(
        new vscode.Range(rangeStart, 0, endLine, editor.document.lineAt(endLine).text.length)
      );
    }

    if (ranges.length === 0) {
      this.clearEditor(editor);
      return;
    }

    const decoration = this.ensureDecorationType(config.focusDimOpacity);
    editor.setDecorations(decoration, ranges);
    this.dimmedEditors.add(editor);

    this.cancelTimer(editor);
    const shouldAutoClear = options?.autoClear !== false;
    if (shouldAutoClear && config.focusHighlightDurationMs > 0) {
      const timer = setTimeout(() => {
        this.autoClearTimers.delete(editor);
        this.clearEditor(editor);
      }, config.focusHighlightDurationMs);
      this.autoClearTimers.set(editor, timer);
    }
  }

  private cancelTimer(editor: vscode.TextEditor): void {
    const existing = this.autoClearTimers.get(editor);
    if (existing) {
      clearTimeout(existing);
      this.autoClearTimers.delete(editor);
    }
  }

  clearEditor(editor: vscode.TextEditor): void {
    this.cancelTimer(editor);
    if (this.decorationType) {
      editor.setDecorations(this.decorationType, []);
    }
    this.dimmedEditors.delete(editor);
  }

  clearAll(): void {
    for (const timer of this.autoClearTimers.values()) {
      clearTimeout(timer);
    }
    this.autoClearTimers.clear();
    if (this.decorationType) {
      for (const editor of vscode.window.visibleTextEditors) {
        editor.setDecorations(this.decorationType, []);
      }
      for (const editor of this.dimmedEditors) {
        try {
          editor.setDecorations(this.decorationType, []);
        } catch {
          // Editor may have been closed.
        }
      }
    }
    this.dimmedEditors.clear();
  }

  dispose(): void {
    this.clearAll();
    this.decorationType?.dispose();
    this.decorationType = undefined;
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
