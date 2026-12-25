import * as vscode from 'vscode';

export type StepAction =
  | 'edit'
  | 'createFile'
  | 'createFolder'
  | 'renameFile'
  | 'deleteFile'
  | 'runCommand'
  | 'spotlight'
  | 'closeTab';

export interface CursorPosition {
  line: number;
  character: number;
}

export interface LineRange {
  startLine: number;
  endLine: number;
}

export interface StepCastStep {
  id: string;
  action: StepAction;
  label: string;
  filePath: string;
  content: string;
  cursor: CursorPosition;
  scrollLine: number;
  /** Previous path for `renameFile` steps. */
  oldFilePath?: string;
  /** Highlighted 0-based inclusive line range for `spotlight` steps. */
  highlightRange?: LineRange;
  /** Shell command for `runCommand` steps. */
  command?: string;
  /** Working directory (workspace-relative POSIX path or absolute) for `runCommand` steps. */
  cwd?: string;
  /** Clear the StepCast terminal immediately before executing this `runCommand` step. */
  clearBefore?: boolean;
  /** Optional YouTube chapter title anchored to this step. */
  chapterTitle?: string;
}

export interface StepCastSession {
  name: string;
  createdAt: string;
  /**
   * Maps workspace-relative POSIX file paths to:
   * - `string`: file's initial content before the session began
   * - `null`: file did not exist when recording started
   */
  initialStates: Record<string, string | null>;
  /**
   * Snapshot of workspace-relative POSIX file paths that existed when the session started.
   * Used by clean-room reset to remove untracked/generated files left over from prior takes.
   */
  baselineFiles?: string[];
  /**
   * Snapshot of workspace-relative POSIX directory paths that existed when the session started.
   * Used by clean-room reset to prune newly created empty directories.
   */
  baselineDirs?: string[];
  steps: StepCastStep[];
}

export type PlaybackMode = 'typing' | 'instant';
export type OpenCreatedFilePolicy = 'smart' | 'always' | 'never';

export interface StepCastConfig {
  playbackMode: PlaybackMode;
  typingSpeedMs: number;
  lineDelayMs: number;
  naturalTypingCadence: boolean;
  autoPlayDelayMs: number;
  autoRecordFileCreation: boolean;
  autoRecordFileChanges: boolean;
  autoRecordTerminalCommands: boolean;
  openCreatedFile: OpenCreatedFilePolicy;
  cleanUntrackedOnReset: boolean;
  resetExcludeGlobs: string[];
  resetUseTrash: boolean;
  closeStrayTabsOnReset: boolean;
  highlightTerminalCommand: boolean;
  commandHighlightPauseMs: number;
  terminalPromptTemplate: string;
  clearTerminalBeforeCommand: boolean;
  autoToggleTerminal: boolean;
  showFileCreationToast: boolean;
  fileHighlightDurationMs: number;
  fileHighlightHoldMs: number;
  fileHighlightBadge: string;
  focusHighlight: boolean;
  focusDimOpacity: string;
  focusHighlightDurationMs: number;
  focusLineGlow: boolean;
  focusGlowColor: string;
  focusGlowBorderColor: string;
  suppressIntellisenseDuringTyping: boolean;
  autoStudioModeOnPlayback: boolean;
  studioFontSize: number;
  maxOpenTabs: number;
  silentPlayback: boolean;
}

export function getStepCastConfig(): StepCastConfig {
  const cfg = vscode.workspace.getConfiguration('stepcast');
  const rawMode = cfg.get<string>('playbackMode', 'typing');
  const playbackMode: PlaybackMode = rawMode === 'instant' ? 'instant' : 'typing';

  const rawOpenPolicy = cfg.get<string>('openCreatedFile', 'smart');
  const openCreatedFile: OpenCreatedFilePolicy =
    rawOpenPolicy === 'always' || rawOpenPolicy === 'never' ? rawOpenPolicy : 'smart';

  const typingSpeedMs = Math.max(1, cfg.get<number>('typingSpeedMs', 12));
  const lineDelayMs = Math.max(0, cfg.get<number>('lineDelayMs', 120));
  const autoPlayDelayMs = Math.max(0, cfg.get<number>('autoPlayDelayMs', 1000));
  const fileHighlightDurationMs = Math.max(0, cfg.get<number>('fileHighlightDurationMs', 2500));
  const fileHighlightHoldMs = Math.max(0, cfg.get<number>('fileHighlightHoldMs', 1100));
  const commandHighlightPauseMs = Math.max(0, cfg.get<number>('commandHighlightPauseMs', 450));
  const focusHighlightDurationMs = Math.max(0, cfg.get<number>('focusHighlightDurationMs', 3000));
  const studioFontSize = Math.max(0, cfg.get<number>('studioFontSize', 0));
  const maxOpenTabs = Math.max(0, Math.floor(cfg.get<number>('maxOpenTabs', 0)));

  const rawBadge = cfg.get<string>('fileHighlightBadge', '+').trim();
  const fileHighlightBadge = rawBadge.length > 0 ? Array.from(rawBadge).slice(0, 2).join('') : '+';

  const rawExcludes = cfg.get<string[]>('resetExcludeGlobs', ['.env', '.env.*', '*.vsix']);
  const resetExcludeGlobs = Array.isArray(rawExcludes)
    ? rawExcludes.filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
    : ['.env', '.env.*', '*.vsix'];

  return {
    playbackMode,
    typingSpeedMs,
    lineDelayMs,
    naturalTypingCadence: cfg.get<boolean>('naturalTypingCadence', true),
    autoPlayDelayMs,
    autoRecordFileCreation: cfg.get<boolean>('autoRecordFileCreation', true),
    autoRecordFileChanges: cfg.get<boolean>('autoRecordFileChanges', true),
    autoRecordTerminalCommands: cfg.get<boolean>('autoRecordTerminalCommands', true),
    openCreatedFile,
    cleanUntrackedOnReset: cfg.get<boolean>('cleanUntrackedOnReset', true),
    resetExcludeGlobs,
    resetUseTrash: cfg.get<boolean>('resetUseTrash', false),
    closeStrayTabsOnReset: cfg.get<boolean>('closeStrayTabsOnReset', true),
    highlightTerminalCommand: cfg.get<boolean>('highlightTerminalCommand', true),
    commandHighlightPauseMs,
    terminalPromptTemplate: cfg.get<string>('terminalPromptTemplate', '➜ {dir} '),
    clearTerminalBeforeCommand: cfg.get<boolean>('clearTerminalBeforeCommand', false),
    autoToggleTerminal: cfg.get<boolean>('autoToggleTerminal', true),
    showFileCreationToast: cfg.get<boolean>('showFileCreationToast', true),
    fileHighlightDurationMs,
    fileHighlightHoldMs,
    fileHighlightBadge,
    focusHighlight: cfg.get<boolean>('focusHighlight', true),
    focusDimOpacity: cfg.get<string>('focusDimOpacity', '0.35'),
    focusHighlightDurationMs,
    focusLineGlow: cfg.get<boolean>('focusLineGlow', true),
    focusGlowColor: cfg.get<string>('focusGlowColor', 'rgba(56, 189, 248, 0.12)'),
    focusGlowBorderColor: cfg.get<string>('focusGlowBorderColor', 'rgba(56, 189, 248, 0.75)'),
    suppressIntellisenseDuringTyping: cfg.get<boolean>('suppressIntellisenseDuringTyping', true),
    autoStudioModeOnPlayback: cfg.get<boolean>('autoStudioModeOnPlayback', false),
    studioFontSize,
    maxOpenTabs,
    silentPlayback: cfg.get<boolean>('silentPlayback', true),
  };
}
