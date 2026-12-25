import * as vscode from 'vscode';
import { getStepCastConfig, StepCastConfig } from './types';

function makeWholeLinesRange(
  doc: vscode.TextDocument,
  startLine: number,
  endLine: number
): vscode.Range {
  return new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).text.length);
}

/**
 * Manages TextEditorDecorationTypes that:
 * 1. Dim unchanged lines so viewers immediately focus on newly typed/spotlighted lines.
 * 2. Optionally apply a soft accent glow + left border bar to the active/changed lines.
 */
export class FocusDecorator implements vscode.Disposable {
  private dimDecorationType: vscode.TextEditorDecorationType | undefined;
  private currentOpacity: string | undefined;

  private glowDecorationType: vscode.TextEditorDecorationType | undefined;
  private currentGlowColor: string | undefined;
  private currentGlowBorderColor: string | undefined;

  private cachedConfig: StepCastConfig | undefined;
  private decoratedEditors = new Set<vscode.TextEditor>();
  private autoClearTimers = new Map<vscode.TextEditor, ReturnType<typeof setTimeout>>();
  private suppressAutoClear = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (this.suppressAutoClear) {
          return;
        }
        for (const prev of Array.from(this.decoratedEditors)) {
          if (prev !== editor) {
            this.clearEditor(prev);
          }
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('stepcast')) {
          this.cachedConfig = undefined;
        }
      })
    );
  }

  private getConfig(): StepCastConfig {
    if (!this.cachedConfig) {
      this.cachedConfig = getStepCastConfig();
    }
    return this.cachedConfig;
  }

  private ensureDimDecorationType(opacity: string): vscode.TextEditorDecorationType {
    if (this.dimDecorationType && this.currentOpacity === opacity) {
      return this.dimDecorationType;
    }
    this.dimDecorationType?.dispose();
    this.currentOpacity = opacity;
    this.dimDecorationType = vscode.window.createTextEditorDecorationType({
      opacity,
      isWholeLine: true,
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
    return this.dimDecorationType;
  }

  private ensureGlowDecorationType(
    glowColor: string,
    borderColor: string
  ): vscode.TextEditorDecorationType {
    if (
      this.glowDecorationType &&
      this.currentGlowColor === glowColor &&
      this.currentGlowBorderColor === borderColor
    ) {
      return this.glowDecorationType;
    }
    this.glowDecorationType?.dispose();
    this.currentGlowColor = glowColor;
    this.currentGlowBorderColor = borderColor;
    this.glowDecorationType = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: glowColor,
      borderWidth: '0 0 0 3px',
      borderStyle: 'solid',
      borderColor,
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
    return this.glowDecorationType;
  }

  setSuppressAutoClear(suppress: boolean): void {
    this.suppressAutoClear = suppress;
  }

  /**
   * Dims every line in `editor` NOT in `changedLines` (0-based line indices) and
   * optionally highlights `changedLines` with a soft accent glow + left accent border.
   */
  applyFocus(
    editor: vscode.TextEditor,
    changedLines: ReadonlySet<number>,
    options?: { autoClear?: boolean; forceFocus?: boolean }
  ): void {
    const config = this.getConfig();
    const enableDim = options?.forceFocus ? true : config.focusHighlight;
    const enableGlow = config.focusLineGlow;

    const doc = editor.document;
    const lineCount = doc.lineCount;
    if ((!enableDim && !enableGlow) || lineCount === 0 || changedLines.size === 0) {
      this.clearEditor(editor);
      return;
    }

    const sortedLines = Array.from(changedLines)
      .filter((line) => line >= 0 && line < lineCount)
      .sort((a, b) => a - b);

    const dimRanges: vscode.Range[] = [];
    const glowRanges: vscode.Range[] = [];

    if (sortedLines.length > 0) {
      let dimCursor = 0;
      let runStart = sortedLines[0];
      let runEnd = sortedLines[0];

      const flushRun = (): void => {
        if (enableDim && dimCursor < runStart) {
          dimRanges.push(makeWholeLinesRange(doc, dimCursor, runStart - 1));
        }
        if (enableGlow) {
          glowRanges.push(makeWholeLinesRange(doc, runStart, runEnd));
        }
        dimCursor = runEnd + 1;
      };

      for (let i = 1; i < sortedLines.length; i++) {
        const line = sortedLines[i];
        if (line === runEnd + 1) {
          runEnd = line;
        } else if (line > runEnd + 1) {
          flushRun();
          runStart = line;
          runEnd = line;
        }
      }
      flushRun();

      if (enableDim && dimCursor < lineCount) {
        dimRanges.push(makeWholeLinesRange(doc, dimCursor, lineCount - 1));
      }
    }

    const hasDim = enableDim && dimRanges.length > 0;
    const hasGlow = enableGlow && glowRanges.length > 0;

    if (hasDim) {
      editor.setDecorations(this.ensureDimDecorationType(config.focusDimOpacity), dimRanges);
    } else if (this.dimDecorationType) {
      editor.setDecorations(this.dimDecorationType, []);
    }

    if (hasGlow) {
      editor.setDecorations(
        this.ensureGlowDecorationType(config.focusGlowColor, config.focusGlowBorderColor),
        glowRanges
      );
    } else if (this.glowDecorationType) {
      editor.setDecorations(this.glowDecorationType, []);
    }

    if (!hasDim && !hasGlow) {
      this.clearEditor(editor);
      return;
    }

    this.decoratedEditors.add(editor);
    this.cancelTimer(editor);

    if (options?.autoClear !== false && config.focusHighlightDurationMs > 0) {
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
    if (this.dimDecorationType) {
      editor.setDecorations(this.dimDecorationType, []);
    }
    if (this.glowDecorationType) {
      editor.setDecorations(this.glowDecorationType, []);
    }
    this.decoratedEditors.delete(editor);
  }

  clearAll(): void {
    for (const timer of this.autoClearTimers.values()) {
      clearTimeout(timer);
    }
    this.autoClearTimers.clear();

    const activeTypes = [this.dimDecorationType, this.glowDecorationType].filter(
      (t): t is vscode.TextEditorDecorationType => t !== undefined
    );

    const targets = new Set<vscode.TextEditor>([
      ...vscode.window.visibleTextEditors,
      ...this.decoratedEditors,
    ]);

    for (const decorationType of activeTypes) {
      for (const editor of targets) {
        try {
          editor.setDecorations(decorationType, []);
        } catch {
          // Editor may have been closed.
        }
      }
    }

    this.decoratedEditors.clear();
  }

  dispose(): void {
    this.clearAll();
    this.dimDecorationType?.dispose();
    this.dimDecorationType = undefined;
    this.glowDecorationType?.dispose();
    this.glowDecorationType = undefined;
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
