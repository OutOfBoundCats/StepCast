import * as vscode from 'vscode';

export type StepAction = 'edit' | 'createFile' | 'runCommand';

export interface CursorPosition {
  line: number;
  character: number;
}

export interface StepCastStep {
  id: string;
  action: StepAction;
  label: string;
  filePath: string;
  content: string;
  cursor: CursorPosition;
  scrollLine: number;
  command?: string;
  cwd?: string;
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
  steps: StepCastStep[];
}

export type PlaybackMode = 'typing' | 'instant';

export interface StepCastConfig {
  playbackMode: PlaybackMode;
  typingSpeedMs: number;
  autoPlayDelayMs: number;
  autoRecordFileCreation: boolean;
  autoRecordTerminalCommands: boolean;
  highlightTerminalCommand: boolean;
  commandHighlightPauseMs: number;
  showFileCreationToast: boolean;
  fileHighlightDurationMs: number;
  focusHighlight: boolean;
  focusDimOpacity: string;
  focusHighlightDurationMs: number;
  silentPlayback: boolean;
}

export function getStepCastConfig(): StepCastConfig {
  const cfg = vscode.workspace.getConfiguration('stepcast');
  const rawMode = cfg.get<string>('playbackMode', 'typing');
  const playbackMode: PlaybackMode = rawMode === 'instant' ? 'instant' : 'typing';
  const typingSpeedMs = Math.max(1, cfg.get<number>('typingSpeedMs', 12));
  const autoPlayDelayMs = Math.max(0, cfg.get<number>('autoPlayDelayMs', 1000));
  const fileHighlightDurationMs = Math.max(0, cfg.get<number>('fileHighlightDurationMs', 2000));
  const commandHighlightPauseMs = Math.max(0, cfg.get<number>('commandHighlightPauseMs', 450));
  const focusHighlightDurationMs = Math.max(0, cfg.get<number>('focusHighlightDurationMs', 3000));

  return {
    playbackMode,
    typingSpeedMs,
    autoPlayDelayMs,
    autoRecordFileCreation: cfg.get<boolean>('autoRecordFileCreation', true),
    autoRecordTerminalCommands: cfg.get<boolean>('autoRecordTerminalCommands', true),
    highlightTerminalCommand: cfg.get<boolean>('highlightTerminalCommand', true),
    commandHighlightPauseMs,
    showFileCreationToast: cfg.get<boolean>('showFileCreationToast', true),
    fileHighlightDurationMs,
    focusHighlight: cfg.get<boolean>('focusHighlight', true),
    focusDimOpacity: cfg.get<string>('focusDimOpacity', '0.35'),
    focusHighlightDurationMs,
    silentPlayback: cfg.get<boolean>('silentPlayback', true),
  };
}
