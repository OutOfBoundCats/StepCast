import * as vscode from 'vscode';

export type StatusBarState =
  | { mode: 'idle' }
  | { mode: 'recording'; sessionName: string; stepCount: number }
  | {
      mode: 'playback';
      sessionName: string;
      currentStep: number;
      totalSteps: number;
      autoPlaying?: boolean;
    };

export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private transientTimer: ReturnType<typeof setTimeout> | undefined;
  private lastState: StatusBarState = { mode: 'idle' };

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.command = 'stepcast.selectSession';
    this.update({ mode: 'idle' });
    this.item.show();
  }

  update(state: StatusBarState): void {
    this.lastState = state;
    if (this.transientTimer) {
      clearTimeout(this.transientTimer);
      this.transientTimer = undefined;
    }
    this.renderState(state);
  }

  private renderState(state: StatusBarState): void {
    switch (state.mode) {
      case 'idle':
        this.item.text = '$(play-circle) StepCast';
        this.item.tooltip = 'StepCast: Click to select or create a session';
        this.item.backgroundColor = undefined;
        break;

      case 'recording': {
        const noun = state.stepCount === 1 ? 'step' : 'steps';
        this.item.text = `$(record) StepCast: ${state.sessionName} (${state.stepCount} ${noun})`;
        this.item.tooltip = `Recording "${state.sessionName}" — Ctrl+Alt+C to Save Step, Ctrl+Alt+R to Stop`;
        this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        break;
      }

      case 'playback': {
        const icon = state.autoPlaying ? '$(debug-pause)' : '$(play)';
        this.item.text = `${icon} StepCast: ${state.currentStep}/${state.totalSteps}`;
        this.item.tooltip = `Session "${state.sessionName}" (${state.currentStep}/${state.totalSteps}) — Click to switch session`;
        this.item.backgroundColor = undefined;
        break;
      }
    }
  }

  /**
   * Briefly displays a non-intrusive status message in the StepCast status bar item,
   * avoiding popups that disrupt screen recordings.
   */
  showTransient(
    message: string,
    kind: 'info' | 'warning' = 'info',
    durationMs = 2500
  ): void {
    if (this.transientTimer) {
      clearTimeout(this.transientTimer);
    }

    const icon = kind === 'warning' ? '$(warning)' : '$(check)';
    this.item.text = `${icon} ${message}`;
    this.item.backgroundColor =
      kind === 'warning' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;

    this.transientTimer = setTimeout(() => {
      this.transientTimer = undefined;
      this.renderState(this.lastState);
    }, durationMs);
  }

  dispose(): void {
    if (this.transientTimer) {
      clearTimeout(this.transientTimer);
    }
    this.item.dispose();
  }
}
