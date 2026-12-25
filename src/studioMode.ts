import * as vscode from 'vscode';
import { getStepCastConfig } from './types';

const STUDIO_BACKUP_KEY = 'stepcast.studioModeBackup';

interface SettingSnapshot {
  key: string;
  hadValue: boolean;
  value: unknown;
}

const STUDIO_BASE_OVERRIDES: ReadonlyArray<[string, unknown]> = [
  ['editor.minimap.enabled', false],
  ['breadcrumbs.enabled', false],
  ['editor.quickSuggestions', false],
  ['editor.suggestOnTriggerCharacters', false],
  ['editor.parameterHints.enabled', false],
  ['editor.hover.enabled', false],
  ['editor.inlayHints.enabled', 'off'],
  ['editor.lightbulb.enabled', 'off'],
  ['scm.diffDecorations', 'none'],
];

const TYPING_SUPPRESS_OVERRIDES: ReadonlyArray<[string, unknown]> = [
  ['editor.quickSuggestions', false],
  ['editor.suggestOnTriggerCharacters', false],
  ['editor.parameterHints.enabled', false],
  ['editor.hover.enabled', false],
  ['editor.inlineSuggest.enabled', false],
];

/**
 * Manages:
 * 1. One-click "YouTube Studio Mode" — cleanly hides distracting VS Code chrome and
 *    restores exact previous settings when disabled or on reload.
 * 2. Transient IntelliSense suppression while actively animating typing playback.
 */
export class StudioModeController implements vscode.Disposable {
  private active = false;
  private typingSuppressionDepth = 0;
  private typingBackup: SettingSnapshot[] | undefined;
  private readonly _onDidChangeState = new vscode.EventEmitter<boolean>();

  readonly onDidChangeState = this._onDidChangeState.event;

  constructor(private readonly context: vscode.ExtensionContext) {
    const existing = this.context.workspaceState.get<SettingSnapshot[]>(STUDIO_BACKUP_KEY);
    if (existing && existing.length > 0) {
      this.active = true;
    }
  }

  isActive(): boolean {
    return this.active;
  }

  async toggle(): Promise<boolean> {
    if (this.active) {
      await this.disable();
    } else {
      await this.enable();
    }
    return this.active;
  }

  async enable(): Promise<void> {
    if (this.active) {
      return;
    }

    const target = this.getConfigurationTarget();
    const overrides: Array<[string, unknown]> = [...STUDIO_BASE_OVERRIDES];
    const { studioFontSize } = getStepCastConfig();
    if (studioFontSize > 0) {
      overrides.push(['editor.fontSize', studioFontSize]);
    }

    const snapshots = await this.applyOverrides(overrides, target);
    await this.context.workspaceState.update(STUDIO_BACKUP_KEY, snapshots);
    this.active = true;
    this._onDidChangeState.fire(true);
  }

  async disable(): Promise<void> {
    const snapshots = this.context.workspaceState.get<SettingSnapshot[]>(STUDIO_BACKUP_KEY);
    if (snapshots && snapshots.length > 0) {
      await this.restoreSnapshots(snapshots, this.getConfigurationTarget());
    }

    await this.context.workspaceState.update(STUDIO_BACKUP_KEY, undefined);
    if (this.active) {
      this.active = false;
      this._onDidChangeState.fire(false);
    }
  }

  /**
   * Temporarily suppresses IntelliSense/autocomplete popups during a typing animation.
   */
  async runWithTypingCleanliness<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active || !getStepCastConfig().suppressIntellisenseDuringTyping) {
      return fn();
    }

    const target = this.getConfigurationTarget();
    if (this.typingSuppressionDepth === 0) {
      this.typingBackup = await this.applyOverrides(TYPING_SUPPRESS_OVERRIDES, target);
    }
    this.typingSuppressionDepth += 1;

    try {
      return await fn();
    } finally {
      this.typingSuppressionDepth = Math.max(0, this.typingSuppressionDepth - 1);
      if (this.typingSuppressionDepth === 0 && this.typingBackup) {
        const toRestore = this.typingBackup;
        this.typingBackup = undefined;
        await this.restoreSnapshots(toRestore, target);
      }
    }
  }

  private getConfigurationTarget(): vscode.ConfigurationTarget {
    return vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  }

  private async applyOverrides(
    overrides: ReadonlyArray<[string, unknown]>,
    target: vscode.ConfigurationTarget
  ): Promise<SettingSnapshot[]> {
    const rootCfg = vscode.workspace.getConfiguration();
    const snapshots: SettingSnapshot[] = [];
    const updates: Promise<void>[] = [];

    for (const [key, value] of overrides) {
      // Skip writing settings that already have the target effective value.
      if (rootCfg.get(key) === value) {
        continue;
      }
      const inspected = rootCfg.inspect(key);
      const prev =
        target === vscode.ConfigurationTarget.Workspace
          ? inspected?.workspaceValue
          : inspected?.globalValue;

      snapshots.push({ key, hadValue: prev !== undefined, value: prev });
      updates.push(
        Promise.resolve(rootCfg.update(key, value, target)).catch(() => {
          // Ignore settings unavailable in older VS Code hosts.
        })
      );
    }

    if (updates.length > 0) {
      await Promise.all(updates);
    }
    return snapshots;
  }

  private async restoreSnapshots(
    snapshots: readonly SettingSnapshot[],
    target: vscode.ConfigurationTarget
  ): Promise<void> {
    const rootCfg = vscode.workspace.getConfiguration();
    await Promise.all(
      snapshots.map((snap) =>
        Promise.resolve(
          rootCfg.update(snap.key, snap.hadValue ? snap.value : undefined, target)
        ).catch(() => {
          // Ignore settings restore failures.
        })
      )
    );
  }

  dispose(): void {
    this._onDidChangeState.dispose();
  }
}
