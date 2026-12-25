import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import { Player } from './player';
import { Recorder } from './recorder';
import { StudioModeController } from './studioMode';
import { getStepCastConfig, StepCastConfig } from './types';

const CONFIG_KEYS: ReadonlyArray<keyof StepCastConfig> = [
  'playbackMode',
  'typingSpeedMs',
  'lineDelayMs',
  'naturalTypingCadence',
  'autoPlayDelayMs',
  'autoRecordFileCreation',
  'autoRecordFileChanges',
  'autoRecordTerminalCommands',
  'openCreatedFile',
  'cleanUntrackedOnReset',
  'resetExcludeGlobs',
  'resetUseTrash',
  'closeStrayTabsOnReset',
  'highlightTerminalCommand',
  'commandHighlightPauseMs',
  'terminalPromptTemplate',
  'clearTerminalBeforeCommand',
  'autoToggleTerminal',
  'showFileCreationToast',
  'fileHighlightDurationMs',
  'fileHighlightHoldMs',
  'fileHighlightBadge',
  'focusHighlight',
  'focusDimOpacity',
  'focusHighlightDurationMs',
  'focusLineGlow',
  'focusGlowColor',
  'focusGlowBorderColor',
  'suppressIntellisenseDuringTyping',
  'autoStudioModeOnPlayback',
  'studioFontSize',
  'maxOpenTabs',
  'silentPlayback',
];

const CONFIG_KEY_SET = new Set<string>(CONFIG_KEYS);

const ALLOWED_COMMANDS = new Set([
  'stepcast.selectSession',
  'stepcast.toggleRecord',
  'stepcast.saveStep',
  'stepcast.recordSpotlight',
  'stepcast.recordTerminalCommand',
  'stepcast.nextStep',
  'stepcast.prevStep',
  'stepcast.toggleAutoPlay',
  'stepcast.resetToStart',
  'stepcast.toggleStudioMode',
  'stepcast.captureBaseline',
  'stepcast.exportChapters',
  'stepcast.importFromGit',
]);

type IncomingMessage =
  | { type: 'ready' }
  | { type: 'updateSetting'; key: string; value: unknown }
  | { type: 'runCommand'; command: string }
  | { type: 'resetDefaults' }
  | { type: 'openSettingsJson' };

/**
 * Sidebar WebviewView providing live playback/recording controls and interactive
 * sliders, toggles, and inputs for every StepCast setting.
 */
export class ControlPanelViewProvider
  implements vscode.WebviewViewProvider, vscode.Disposable
{
  public static readonly viewId = 'stepcast.controls';

  private view: vscode.WebviewView | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly recorder: Recorder,
    private readonly player: Player,
    private readonly studioMode: StudioModeController
  ) {
    this.disposables.push(
      recorder.onDidChangeState(() => this.postState()),
      player.onDidChangeState(() => this.postState()),
      studioMode.onDidChangeState(() => this.postState()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('stepcast')) {
          this.postState();
        }
      })
    );
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.renderHtml(webviewView.webview);

    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = undefined;
      }
    });

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        this.postState();
      }
    });

    webviewView.webview.onDidReceiveMessage((msg: IncomingMessage) => {
      void this.handleMessage(msg);
    });

    this.postState();
  }

  private async handleMessage(msg: IncomingMessage): Promise<void> {
    if (!msg || typeof msg !== 'object') {
      return;
    }

    switch (msg.type) {
      case 'ready':
        this.postState();
        break;

      case 'runCommand':
        if (ALLOWED_COMMANDS.has(msg.command)) {
          await vscode.commands.executeCommand(msg.command);
        }
        break;

      case 'updateSetting': {
        if (!CONFIG_KEY_SET.has(msg.key)) {
          return;
        }
        const key = msg.key as keyof StepCastConfig;
        const cfg = vscode.workspace.getConfiguration('stepcast');
        const inspected = cfg.inspect(key);
        const target =
          inspected?.workspaceValue !== undefined
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;
        await cfg.update(key, msg.value, target);
        break;
      }

      case 'resetDefaults': {
        const confirm = await vscode.window.showWarningMessage(
          'Reset all StepCast settings back to defaults?',
          { modal: true },
          'Reset Defaults'
        );
        if (confirm !== 'Reset Defaults') {
          return;
        }
        const cfg = vscode.workspace.getConfiguration('stepcast');
        await Promise.all(
          CONFIG_KEYS.flatMap((key) => [
            Promise.resolve(cfg.update(key, undefined, vscode.ConfigurationTarget.Global)),
            Promise.resolve(cfg.update(key, undefined, vscode.ConfigurationTarget.Workspace)),
          ]).map((p) => p.catch(() => undefined))
        );
        this.postState();
        break;
      }

      case 'openSettingsJson':
        await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:stepcast.stepcast');
        break;
    }
  }

  private postState(): void {
    if (!this.view || !this.view.visible) {
      return;
    }
    const session = this.recorder.getActiveSession();
    void this.view.webview.postMessage({
      type: 'state',
      config: getStepCastConfig(),
      status: {
        sessionName: session?.name ?? null,
        totalSteps: session?.steps.length ?? 0,
        currentStep: this.player.getCurrentStepIndex() + 1,
        isRecording: this.recorder.isRecording(),
        isAutoPlaying: this.player.isAutoPlaying(),
        isStudioMode: this.studioMode.isActive(),
      },
    });
  }

  private renderHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('hex');
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'nonce-${nonce}'`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <title>StepCast Controls &amp; Settings</title>
  <style nonce="${nonce}">
    :root {
      color-scheme: light dark;
      --sc-gap: 8px;
      --sc-radius: 5px;
      --sc-border: var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
      --sc-muted: var(--vscode-descriptionForeground);
      --sc-card-bg: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.08));
      --sc-accent: var(--vscode-button-background);
      --sc-accent-fg: var(--vscode-button-foreground);
      --sc-accent-hover: var(--vscode-button-hoverBackground);
      --sc-sec-bg: var(--vscode-button-secondaryBackground);
      --sc-sec-fg: var(--vscode-button-secondaryForeground);
      --sc-sec-hover: var(--vscode-button-secondaryHoverBackground);
      --sc-input-bg: var(--vscode-input-background);
      --sc-input-fg: var(--vscode-input-foreground);
      --sc-input-border: var(--vscode-input-border, rgba(128, 128, 128, 0.35));
      --sc-focus: var(--vscode-focusBorder);
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      padding: 10px;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size, 13px);
      line-height: 1.4;
      color: var(--vscode-foreground);
      background: transparent;
    }

    /* Session Status Card */
    .status-card {
      background: var(--sc-card-bg);
      border: 1px solid var(--sc-border);
      border-radius: var(--sc-radius);
      padding: 9px 10px;
      margin-block-end: 10px;
    }

    .status-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-block-end: 8px;
    }

    .session-title {
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      flex-shrink: 0;
    }

    .badge[data-mode="recording"] {
      background: var(--vscode-inputValidation-errorBackground, #8b1e1e);
      color: #fff;
    }

    .badge[data-mode="autoplay"] {
      background: var(--sc-accent);
      color: var(--sc-accent-fg);
    }

    .btn-row {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 5px;
      margin-block-end: 6px;
    }

    .btn-row.two {
      grid-template-columns: repeat(2, 1fr);
    }

    .btn-row:last-child {
      margin-block-end: 0;
    }

    button {
      font: inherit;
      font-size: 12px;
      border-radius: 4px;
      border: 1px solid transparent;
      padding: 5px 7px;
      cursor: pointer;
      color: var(--sc-sec-fg);
      background: var(--sc-sec-bg);
      text-align: center;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    button:hover {
      background: var(--sc-sec-hover);
    }

    button.primary {
      background: var(--sc-accent);
      color: var(--sc-accent-fg);
    }

    button.primary:hover {
      background: var(--sc-accent-hover);
    }

    button[aria-pressed="true"] {
      background: var(--sc-accent);
      color: var(--sc-accent-fg);
      border-color: var(--sc-focus);
    }

    button:focus-visible,
    input:focus-visible,
    summary:focus-visible {
      outline: 2px solid var(--sc-focus);
      outline-offset: 1px;
    }

    /* Collapsible Settings Sections */
    .sections {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    details {
      border: 1px solid var(--sc-border);
      border-radius: var(--sc-radius);
      background: var(--sc-card-bg);
    }

    summary {
      list-style: none;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 7px 9px;
      font-weight: 600;
      font-size: 12px;
      cursor: pointer;
      user-select: none;
    }

    summary::-webkit-details-marker {
      display: none;
    }

    summary::before {
      content: "";
      inline-size: 0;
      block-size: 0;
      border-inline-start: 4px solid transparent;
      border-inline-end: 4px solid transparent;
      border-block-start: 5px solid currentColor;
      transform: rotate(-90deg);
      flex-shrink: 0;
    }

    details[open] > summary::before {
      transform: rotate(0deg);
    }

    @media (prefers-reduced-motion: no-preference) {
      summary::before {
        transition: transform 0.16s ease;
      }

      details::details-content {
        interpolate-size: allow-keywords;
        overflow: clip;
        contain: layout;
        transition: block-size 0.2s ease, content-visibility 0.2s ease allow-discrete;
      }

      details:not([open])::details-content {
        block-size: 0;
      }
    }

    .section-body {
      padding: 4px 10px 10px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      border-top: 1px solid var(--sc-border);
    }

    /* Form Controls */
    .field {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .field-header {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 6px;
    }

    label {
      font-size: 12px;
      font-weight: 500;
    }

    .value-pill {
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      color: var(--sc-muted);
    }

    .hint {
      font-size: 11px;
      color: var(--sc-muted);
    }

    .slider-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }

    input[type="range"] {
      flex: 1;
      min-width: 0;
      accent-color: var(--sc-accent);
      margin: 0;
      cursor: pointer;
    }

    input[type="number"],
    input[type="text"] {
      font: inherit;
      font-size: 12px;
      color: var(--sc-input-fg);
      background: var(--sc-input-bg);
      border: 1px solid var(--sc-input-border);
      border-radius: 3px;
      padding: 4px 6px;
      width: 100%;
    }

    input[type="number"].compact {
      width: 68px;
      flex-shrink: 0;
      text-align: right;
    }

    .preset-row {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }

    .preset-btn {
      font-size: 11px;
      padding: 2px 6px;
    }

    fieldset.typing-only-group {
      border: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    fieldset.typing-only-group:disabled {
      opacity: 0.5;
    }

    .visually-hidden {
      position: absolute;
      clip-path: inset(50%);
      overflow: hidden;
      width: 1px;
      height: 1px;
      margin: -1px;
      padding: 0;
      border: 0;
      white-space: nowrap;
    }

    /* Segmented Radio Fieldset */
    fieldset.segmented {
      border: none;
      margin: 0;
      padding: 0;
    }

    fieldset.segmented legend {
      font-size: 12px;
      font-weight: 500;
      padding: 0;
      margin-block-end: 4px;
    }

    .seg-group {
      display: grid;
      grid-auto-flow: column;
      grid-auto-columns: 1fr;
      border: 1px solid var(--sc-input-border);
      border-radius: 4px;
      overflow: hidden;
    }

    .seg-option {
      position: relative;
    }

    .seg-option input[type="radio"] {
      position: absolute;
      clip-path: inset(50%);
      overflow: hidden;
      width: 1px;
      height: 1px;
      margin: -1px;
      padding: 0;
      border: 0;
    }

    .seg-option label {
      display: block;
      text-align: center;
      padding: 4px 6px;
      font-size: 11.5px;
      cursor: pointer;
      background: var(--sc-input-bg);
      color: var(--vscode-foreground);
      user-select: none;
    }

    .seg-option input[type="radio"]:checked + label {
      background: var(--sc-accent);
      color: var(--sc-accent-fg);
      font-weight: 600;
    }

    .seg-option input[type="radio"]:focus-visible + label {
      outline: 2px solid var(--sc-focus);
      outline-offset: -2px;
    }

    /* Checkbox rows (checkbox before inline label) */
    .check-row {
      display: flex;
      align-items: center;
      gap: 7px;
    }

    .check-row input[type="checkbox"] {
      accent-color: var(--sc-accent);
      width: 14px;
      height: 14px;
      margin: 0;
      flex-shrink: 0;
      cursor: pointer;
    }

    .check-row label {
      cursor: pointer;
      font-weight: 400;
    }

    .two-col {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }

    .footer-actions {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
      margin-block-start: 10px;
    }
  </style>
</head>
<body>
  <section class="status-card" aria-label="Session Controls">
    <div class="status-top">
      <span id="session-name" class="session-title">No active session</span>
      <span id="status-badge" class="badge">Idle</span>
    </div>

    <div class="btn-row">
      <button type="button" data-cmd="stepcast.prevStep" title="Previous Step">◀ Prev</button>
      <button type="button" class="primary" data-cmd="stepcast.nextStep" title="Next Step">Next ▶</button>
      <button type="button" id="btn-autoplay" data-cmd="stepcast.toggleAutoPlay" aria-pressed="false" title="Toggle Auto-Play">Auto-Play</button>
    </div>

    <div class="btn-row">
      <button type="button" data-cmd="stepcast.resetToStart" title="Clean-Room Reset to Start">↺ Reset</button>
      <button type="button" id="btn-record" data-cmd="stepcast.toggleRecord" aria-pressed="false" title="Start / Stop Recording">● Record</button>
      <button type="button" data-cmd="stepcast.saveStep" title="Save Step Snapshot">+ Step</button>
    </div>

    <div class="btn-row two">
      <button type="button" data-cmd="stepcast.selectSession">Sessions…</button>
      <button type="button" id="btn-studio" data-cmd="stepcast.toggleStudioMode" aria-pressed="false">Studio Mode</button>
    </div>

    <div class="btn-row">
      <button type="button" data-cmd="stepcast.recordSpotlight" title="Record Spotlight / Explain Step">Spotlight</button>
      <button type="button" data-cmd="stepcast.exportChapters" title="Export YouTube Chapters">Chapters</button>
      <button type="button" data-cmd="stepcast.importFromGit" title="Import from Git Commits">Git Import</button>
    </div>
  </section>

  <form id="settings-form" class="sections" aria-label="StepCast Configuration">
    <!-- 1. Replay Speed & Pacing -->
    <details open>
      <summary>Replay Speed &amp; Pacing</summary>
      <div class="section-body">
        <fieldset class="segmented">
          <legend>Playback Mode</legend>
          <div class="seg-group">
            <div class="seg-option">
              <input type="radio" id="mode-typing" name="playbackMode" value="typing" data-key="playbackMode">
              <label for="mode-typing">Typing</label>
            </div>
            <div class="seg-option">
              <input type="radio" id="mode-instant" name="playbackMode" value="instant" data-key="playbackMode">
              <label for="mode-instant">Instant</label>
            </div>
          </div>
        </fieldset>

        <fieldset id="typing-settings-group" class="typing-only-group">
          <legend class="visually-hidden">Typing mode speed and line pause settings</legend>

          <div class="field">
            <div class="field-header">
              <label for="typingSpeedMs-num">Typing Speed (ms / burst)</label>
              <span id="typingSpeedMs-label" class="value-pill">12 ms</span>
            </div>
            <div class="slider-row">
              <input type="range" id="typingSpeedMs-range" min="1" max="80" step="1" data-range-for="typingSpeedMs" aria-label="Typing Speed slider">
              <input type="number" id="typingSpeedMs-num" class="compact" min="1" max="500" step="1" data-key="typingSpeedMs" data-type="number">
            </div>
            <div class="preset-row">
              <button type="button" class="preset-btn" data-preset-key="typingSpeedMs" data-preset-val="6">Blazing (6ms)</button>
              <button type="button" class="preset-btn" data-preset-key="typingSpeedMs" data-preset-val="12">Crisp (12ms)</button>
              <button type="button" class="preset-btn" data-preset-key="typingSpeedMs" data-preset-val="25">Natural (25ms)</button>
              <button type="button" class="preset-btn" data-preset-key="typingSpeedMs" data-preset-val="45">Slow (45ms)</button>
            </div>
          </div>

          <div class="field">
            <div class="field-header">
              <label for="lineDelayMs-num">Wait Between Lines (Typing)</label>
              <span id="lineDelayMs-label" class="value-pill">120 ms</span>
            </div>
            <div class="slider-row">
              <input type="range" id="lineDelayMs-range" min="0" max="1500" step="20" data-range-for="lineDelayMs" aria-label="Wait between lines slider">
              <input type="number" id="lineDelayMs-num" class="compact" min="0" max="10000" step="20" data-key="lineDelayMs" data-type="number" aria-describedby="lineDelayMs-hint">
            </div>
            <div class="preset-row">
              <button type="button" class="preset-btn" data-preset-key="lineDelayMs" data-preset-val="0">None (0ms)</button>
              <button type="button" class="preset-btn" data-preset-key="lineDelayMs" data-preset-val="120">Crisp (120ms)</button>
              <button type="button" class="preset-btn" data-preset-key="lineDelayMs" data-preset-val="300">Beat (300ms)</button>
              <button type="button" class="preset-btn" data-preset-key="lineDelayMs" data-preset-val="600">Slow (600ms)</button>
            </div>
            <span id="lineDelayMs-hint" class="hint">Pause between two lines in Typing mode (0 uses default typing beat).</span>
          </div>

          <div class="check-row">
            <input type="checkbox" id="naturalTypingCadence" data-key="naturalTypingCadence">
            <label for="naturalTypingCadence">Natural typing cadence (rhythm &amp; pauses)</label>
          </div>
        </fieldset>

        <div class="field">
          <div class="field-header">
            <label for="autoPlayDelayMs-num">Spacing Between Steps (Auto-Play)</label>
            <span id="autoPlayDelayMs-label" class="value-pill">1000 ms</span>
          </div>
          <div class="slider-row">
            <input type="range" id="autoPlayDelayMs-range" min="0" max="5000" step="100" data-range-for="autoPlayDelayMs" aria-label="Spacing between steps slider">
            <input type="number" id="autoPlayDelayMs-num" class="compact" min="0" max="60000" step="100" data-key="autoPlayDelayMs" data-type="number">
          </div>
          <div class="preset-row">
            <button type="button" class="preset-btn" data-preset-key="autoPlayDelayMs" data-preset-val="400">0.4s</button>
            <button type="button" class="preset-btn" data-preset-key="autoPlayDelayMs" data-preset-val="1000">1.0s</button>
            <button type="button" class="preset-btn" data-preset-key="autoPlayDelayMs" data-preset-val="2000">2.0s</button>
            <button type="button" class="preset-btn" data-preset-key="autoPlayDelayMs" data-preset-val="3500">3.5s</button>
          </div>
        </div>
      </div>
    </details>

    <!-- 2. File Creation & Clean-Room Reset -->
    <details open>
      <summary>Files, Explorer &amp; Clean Reset</summary>
      <div class="section-body">
        <fieldset class="segmented">
          <legend>Open Created File</legend>
          <div class="seg-group">
            <div class="seg-option">
              <input type="radio" id="open-smart" name="openCreatedFile" value="smart" data-key="openCreatedFile">
              <label for="open-smart">Smart</label>
            </div>
            <div class="seg-option">
              <input type="radio" id="open-always" name="openCreatedFile" value="always" data-key="openCreatedFile">
              <label for="open-always">Always</label>
            </div>
            <div class="seg-option">
              <input type="radio" id="open-never" name="openCreatedFile" value="never" data-key="openCreatedFile">
              <label for="open-never">Never</label>
            </div>
          </div>
          <span class="hint">Smart opens only if edited/spotlighted next.</span>
        </fieldset>

        <div class="field">
          <div class="field-header">
            <label for="fileHighlightHoldMs-num">Explorer Highlight Hold (before open)</label>
            <span id="fileHighlightHoldMs-label" class="value-pill">1100 ms</span>
          </div>
          <div class="slider-row">
            <input type="range" id="fileHighlightHoldMs-range" min="0" max="3000" step="100" data-range-for="fileHighlightHoldMs" aria-label="Explorer highlight hold slider">
            <input type="number" id="fileHighlightHoldMs-num" class="compact" min="0" max="15000" step="100" data-key="fileHighlightHoldMs" data-type="number">
          </div>
        </div>

        <div class="field">
          <div class="field-header">
            <label for="fileHighlightDurationMs-num">Explorer Badge Duration</label>
            <span id="fileHighlightDurationMs-label" class="value-pill">2500 ms</span>
          </div>
          <div class="slider-row">
            <input type="range" id="fileHighlightDurationMs-range" min="0" max="6000" step="100" data-range-for="fileHighlightDurationMs" aria-label="Explorer badge duration slider">
            <input type="number" id="fileHighlightDurationMs-num" class="compact" min="0" max="30000" step="100" data-key="fileHighlightDurationMs" data-type="number">
          </div>
        </div>

        <div class="two-col">
          <div class="field">
            <label for="fileHighlightBadge">Explorer Badge</label>
            <input type="text" id="fileHighlightBadge" maxlength="2" data-key="fileHighlightBadge" autocorrect="off" autocapitalize="none" spellcheck="false">
          </div>
          <div class="field">
            <label for="maxOpenTabs">Max Open Tabs (0=∞)</label>
            <input type="number" id="maxOpenTabs" min="0" max="50" step="1" data-key="maxOpenTabs" data-type="number">
          </div>
        </div>

        <div class="check-row">
          <input type="checkbox" id="showFileCreationToast" data-key="showFileCreationToast">
          <label for="showFileCreationToast">Show brief file creation toast</label>
        </div>
        <div class="check-row">
          <input type="checkbox" id="autoRecordFileCreation" data-key="autoRecordFileCreation">
          <label for="autoRecordFileCreation">Auto-record new files during recording</label>
        </div>
        <div class="check-row">
          <input type="checkbox" id="autoRecordFileChanges" data-key="autoRecordFileChanges">
          <label for="autoRecordFileChanges">Auto-record folders, renames &amp; deletes</label>
        </div>
        <div class="check-row">
          <input type="checkbox" id="cleanUntrackedOnReset" data-key="cleanUntrackedOnReset">
          <label for="cleanUntrackedOnReset">Clean untracked files &amp; empty dirs on reset</label>
        </div>
        <div class="check-row">
          <input type="checkbox" id="closeStrayTabsOnReset" data-key="closeStrayTabsOnReset">
          <label for="closeStrayTabsOnReset">Close stray editor tabs on reset</label>
        </div>
        <div class="check-row">
          <input type="checkbox" id="resetUseTrash" data-key="resetUseTrash">
          <label for="resetUseTrash">Send deleted files to OS trash</label>
        </div>

        <div class="field">
          <label for="resetExcludeGlobs">Protected Exclude Globs (comma-separated)</label>
          <input type="text" id="resetExcludeGlobs" data-key="resetExcludeGlobs" data-type="csv" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder=".env, .env.*, *.vsix">
        </div>

        <button type="button" data-cmd="stepcast.captureBaseline">Capture Clean Baseline Now</button>
      </div>
    </details>

    <!-- 3. Focus, Glow & Studio Polish -->
    <details>
      <summary>Focus, Glow &amp; Studio Polish</summary>
      <div class="section-body">
        <div class="check-row">
          <input type="checkbox" id="focusHighlight" data-key="focusHighlight">
          <label for="focusHighlight">Dim unchanged lines on edits</label>
        </div>

        <div class="field">
          <div class="field-header">
            <label for="focusDimOpacity-range">Unchanged Line Opacity</label>
            <span id="focusDimOpacity-label" class="value-pill">0.35</span>
          </div>
          <div class="slider-row">
            <input type="range" id="focusDimOpacity-range" min="0.1" max="0.9" step="0.05" data-key="focusDimOpacity" data-type="string-float" aria-label="Unchanged line opacity slider">
          </div>
        </div>

        <div class="field">
          <div class="field-header">
            <label for="focusHighlightDurationMs-num">Focus Auto-Clear (0 = stay)</label>
            <span id="focusHighlightDurationMs-label" class="value-pill">3000 ms</span>
          </div>
          <div class="slider-row">
            <input type="range" id="focusHighlightDurationMs-range" min="0" max="8000" step="250" data-range-for="focusHighlightDurationMs" aria-label="Focus auto-clear slider">
            <input type="number" id="focusHighlightDurationMs-num" class="compact" min="0" max="60000" step="250" data-key="focusHighlightDurationMs" data-type="number">
          </div>
        </div>

        <div class="check-row">
          <input type="checkbox" id="focusLineGlow" data-key="focusLineGlow">
          <label for="focusLineGlow">Glow &amp; left accent bar on active lines</label>
        </div>

        <div class="two-col">
          <div class="field">
            <label for="focusGlowColor">Glow Fill CSS</label>
            <input type="text" id="focusGlowColor" data-key="focusGlowColor" autocorrect="off" autocapitalize="none" spellcheck="false">
          </div>
          <div class="field">
            <label for="focusGlowBorderColor">Glow Border CSS</label>
            <input type="text" id="focusGlowBorderColor" data-key="focusGlowBorderColor" autocorrect="off" autocapitalize="none" spellcheck="false">
          </div>
        </div>

        <div class="check-row">
          <input type="checkbox" id="suppressIntellisenseDuringTyping" data-key="suppressIntellisenseDuringTyping">
          <label for="suppressIntellisenseDuringTyping">Suppress IntelliSense popups while typing</label>
        </div>
        <div class="check-row">
          <input type="checkbox" id="autoStudioModeOnPlayback" data-key="autoStudioModeOnPlayback">
          <label for="autoStudioModeOnPlayback">Auto-enable Studio Mode on playback</label>
        </div>
        <div class="check-row">
          <input type="checkbox" id="silentPlayback" data-key="silentPlayback">
          <label for="silentPlayback">Silent playback (suppress VS Code popups)</label>
        </div>

        <div class="field">
          <label for="studioFontSize">Studio Mode Font Size (0 = keep current)</label>
          <input type="number" id="studioFontSize" min="0" max="48" step="1" data-key="studioFontSize" data-type="number">
        </div>
      </div>
    </details>

    <!-- 4. Terminal Replay -->
    <details>
      <summary>Terminal Replay</summary>
      <div class="section-body">
        <div class="check-row">
          <input type="checkbox" id="autoRecordTerminalCommands" data-key="autoRecordTerminalCommands">
          <label for="autoRecordTerminalCommands">Auto-record integrated terminal commands</label>
        </div>
        <div class="check-row">
          <input type="checkbox" id="autoToggleTerminal" data-key="autoToggleTerminal">
          <label for="autoToggleTerminal">Auto-hide terminal on code steps</label>
        </div>
        <div class="check-row">
          <input type="checkbox" id="highlightTerminalCommand" data-key="highlightTerminalCommand">
          <label for="highlightTerminalCommand">Highlight command before executing</label>
        </div>

        <div class="field">
          <div class="field-header">
            <label for="commandHighlightPauseMs-num">Command Highlight Pause</label>
            <span id="commandHighlightPauseMs-label" class="value-pill">450 ms</span>
          </div>
          <div class="slider-row">
            <input type="range" id="commandHighlightPauseMs-range" min="0" max="2000" step="50" data-range-for="commandHighlightPauseMs" aria-label="Command highlight pause slider">
            <input type="number" id="commandHighlightPauseMs-num" class="compact" min="0" max="10000" step="50" data-key="commandHighlightPauseMs" data-type="number">
          </div>
        </div>

        <div class="check-row">
          <input type="checkbox" id="clearTerminalBeforeCommand" data-key="clearTerminalBeforeCommand">
          <label for="clearTerminalBeforeCommand">Clear terminal before every command</label>
        </div>

        <div class="field">
          <label for="terminalPromptTemplate">Terminal Prompt Template</label>
          <input type="text" id="terminalPromptTemplate" data-key="terminalPromptTemplate" autocorrect="off" autocapitalize="none" spellcheck="false" placeholder="➜ {dir} ">
          <span class="hint">Tokens: {dir} (folder name), {cwd} (relative path)</span>
        </div>

        <button type="button" data-cmd="stepcast.recordTerminalCommand">+ Record Terminal Command</button>
      </div>
    </details>
  </form>

  <div class="footer-actions">
    <button type="button" id="btn-reset-defaults">Reset Defaults</button>
    <button type="button" id="btn-open-settings">VS Code Settings</button>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const timers = new Map();

    // Cache DOM references once on load so state updates and slider drags do zero DOM queries.
    const nameEl = document.getElementById('session-name');
    const badgeEl = document.getElementById('status-badge');
    const btnRecord = document.getElementById('btn-record');
    const btnAutoPlay = document.getElementById('btn-autoplay');
    const btnStudio = document.getElementById('btn-studio');
    const typingGroup = document.getElementById('typing-settings-group');

    const inputsByKey = new Map();
    const rangeByKey = new Map();
    const labelByKey = new Map();

    document.querySelectorAll('[data-key]').forEach((input) => {
      const key = input.getAttribute('data-key');
      if (!inputsByKey.has(key)) inputsByKey.set(key, []);
      inputsByKey.get(key).push(input);
      const labelEl = document.getElementById(key + '-label');
      if (labelEl) labelByKey.set(key, labelEl);
    });

    document.querySelectorAll('input[data-range-for]').forEach((range) => {
      rangeByKey.set(range.getAttribute('data-range-for'), range);
    });

    function clampRange(range, val) {
      return String(Math.min(Number(range.max), Math.max(Number(range.min), val)));
    }

    function sendSettingDebounced(key, value, delayMs = 120) {
      const prev = timers.get(key);
      if (prev) clearTimeout(prev);
      if (delayMs <= 0) {
        timers.delete(key);
        vscode.postMessage({ type: 'updateSetting', key, value });
        return;
      }
      timers.set(key, setTimeout(() => {
        timers.delete(key);
        vscode.postMessage({ type: 'updateSetting', key, value });
      }, delayMs));
    }

    function updateUnitLabel(key, val) {
      const el = labelByKey.get(key);
      if (!el) return;
      el.textContent = key === 'focusDimOpacity' ? String(val) : val + ' ms';
    }

    // Wire action buttons
    document.querySelectorAll('button[data-cmd]').forEach((btn) => {
      btn.addEventListener('click', () => {
        vscode.postMessage({ type: 'runCommand', command: btn.getAttribute('data-cmd') });
      });
    });

    // Wire preset buttons
    document.querySelectorAll('button[data-preset-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-preset-key');
        const val = Number(btn.getAttribute('data-preset-val'));
        const numInput = inputsByKey.get(key)?.[0];
        const rangeInput = rangeByKey.get(key);
        if (numInput) numInput.value = String(val);
        if (rangeInput) rangeInput.value = clampRange(rangeInput, val);
        updateUnitLabel(key, val);
        sendSettingDebounced(key, val, 0);
      });
    });

    // Wire linked range sliders -> number inputs
    rangeByKey.forEach((range, key) => {
      const numInput = inputsByKey.get(key)?.[0];
      range.addEventListener('input', () => {
        const val = Number(range.value);
        if (numInput) numInput.value = String(val);
        updateUnitLabel(key, val);
        sendSettingDebounced(key, val, 100);
      });
    });

    // Wire all settings inputs
    inputsByKey.forEach((inputs, key) => {
      inputs.forEach((input) => {
        const type = input.getAttribute('data-type');

        if (input.type === 'checkbox') {
          input.addEventListener('change', () => {
            sendSettingDebounced(key, input.checked, 0);
          });
        } else if (input.type === 'radio') {
          input.addEventListener('change', () => {
            if (input.checked) {
              if (key === 'playbackMode' && typingGroup) {
                typingGroup.disabled = input.value !== 'typing';
              }
              sendSettingDebounced(key, input.value, 0);
            }
          });
        } else if (type === 'string-float') {
          input.addEventListener('input', () => {
            const formatted = Number(input.value).toFixed(2);
            updateUnitLabel(key, formatted);
            sendSettingDebounced(key, formatted, 100);
          });
        } else if (type === 'number') {
          input.addEventListener('input', () => {
            if (input.value === '') return;
            const min = input.min !== '' ? Number(input.min) : 0;
            const val = Math.max(min, Number(input.value));
            if (!Number.isFinite(val)) return;
            const range = rangeByKey.get(key);
            if (range) range.value = clampRange(range, val);
            updateUnitLabel(key, val);
            sendSettingDebounced(key, val, 150);
          });
        } else if (type === 'csv') {
          input.addEventListener('input', () => {
            const list = input.value.split(',').map((s) => s.trim()).filter(Boolean);
            sendSettingDebounced(key, list, 250);
          });
        } else {
          input.addEventListener('input', () => {
            sendSettingDebounced(key, input.value, 200);
          });
        }
      });
    });

    document.getElementById('btn-reset-defaults').addEventListener('click', () => {
      vscode.postMessage({ type: 'resetDefaults' });
    });

    document.getElementById('btn-open-settings').addEventListener('click', () => {
      vscode.postMessage({ type: 'openSettingsJson' });
    });

    document.getElementById('settings-form').addEventListener('submit', (e) => {
      e.preventDefault();
    });

    function applyState(config, status) {
      nameEl.textContent = status.sessionName ? status.sessionName : 'No active session';

      if (status.isRecording) {
        badgeEl.textContent = 'REC · ' + status.totalSteps;
        badgeEl.setAttribute('data-mode', 'recording');
      } else if (status.isAutoPlaying) {
        badgeEl.textContent = 'PLAY · ' + status.currentStep + '/' + status.totalSteps;
        badgeEl.setAttribute('data-mode', 'autoplay');
      } else if (status.sessionName) {
        badgeEl.textContent = status.currentStep + '/' + status.totalSteps;
        badgeEl.removeAttribute('data-mode');
      } else {
        badgeEl.textContent = 'Idle';
        badgeEl.removeAttribute('data-mode');
      }

      btnRecord.setAttribute('aria-pressed', String(status.isRecording));
      btnRecord.textContent = status.isRecording ? '■ Stop' : '● Record';

      btnAutoPlay.setAttribute('aria-pressed', String(status.isAutoPlaying));
      btnAutoPlay.textContent = status.isAutoPlaying ? '⏸ Pause' : 'Auto-Play';

      btnStudio.setAttribute('aria-pressed', String(status.isStudioMode));
      btnStudio.textContent = status.isStudioMode ? 'Studio: ON' : 'Studio Mode';

      if (typingGroup) {
        typingGroup.disabled = config.playbackMode !== 'typing';
      }

      const activeEl = document.activeElement;

      for (const [key, val] of Object.entries(config)) {
        const inputs = inputsByKey.get(key);
        if (inputs) {
          for (const input of inputs) {
            if (input === activeEl && (input.type === 'text' || input.type === 'number')) {
              continue;
            }
            if (input.type === 'checkbox') {
              input.checked = Boolean(val);
            } else if (input.type === 'radio') {
              input.checked = input.value === String(val);
            } else if (input.getAttribute('data-type') === 'csv') {
              input.value = Array.isArray(val) ? val.join(', ') : '';
            } else {
              input.value = String(val);
            }
          }
        }

        const range = rangeByKey.get(key);
        if (range && range !== activeEl && typeof val === 'number') {
          range.value = clampRange(range, val);
        }

        if (typeof val === 'number' || key === 'focusDimOpacity') {
          updateUnitLabel(key, val);
        }
      }
    }

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg && msg.type === 'state') {
        applyState(msg.config, msg.status);
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
