import { ChildProcess, spawn } from 'child_process';
import * as vscode from 'vscode';
import { cancellableDelay } from './asyncUtils';
import { chooseBurstSize, computeChunkDelayMs, splitTypingChunks } from './diffEngine';
import {
  ANSI_ERROR_BADGE,
  ANSI_RESET,
  ANSI_WARN,
  buildHighlightRedrawSequence,
  buildPrompt,
  DEFAULT_PROMPT_TEMPLATE,
  normalizeTerminalOutput,
} from './terminalUtils';
import { PlaybackMode } from './types';

export const STEPCAST_TERMINAL_NAME = 'StepCast';

export interface PlayCommandOptions {
  command: string;
  cwd: string;
  relativeCwd?: string;
  promptTemplate?: string;
  clearBefore?: boolean;
  typingSpeedMs: number;
  naturalTypingCadence?: boolean;
  playbackMode: PlaybackMode;
  highlightCommand: boolean;
  highlightPauseMs: number;
  signal: AbortSignal;
  shouldSnapOnAbort: () => boolean;
}

/**
 * Dedicated Pseudoterminal owned by StepCast for replaying recorded terminal
 * commands with simulated typing, post-typing command highlighting, customizable
 * clean prompts, auto-collapse support, and real live command execution.
 */
export class StepCastTerminal implements vscode.Disposable {
  private terminal: vscode.Terminal | undefined;
  private writeEmitter: vscode.EventEmitter<string> | undefined;
  private openResolve: (() => void) | undefined;
  private openReadyPromise: Promise<void> | undefined;
  private columns = 100;
  private hasOutput = false;
  private panelShownByStepCast = false;
  private activeChild: ChildProcess | undefined;
  private killedActiveChild = false;
  private readonly closeListener: vscode.Disposable;

  constructor() {
    this.closeListener = vscode.window.onDidCloseTerminal((closed) => {
      if (closed === this.terminal) {
        this.killRunningProcess();
        this.cleanupTerminalState();
      }
    });
  }

  isExecutingCommand(): boolean {
    return this.activeChild !== undefined;
  }

  isPanelVisible(): boolean {
    return this.panelShownByStepCast && this.terminal !== undefined;
  }

  stopRunningCommand(): void {
    this.killRunningProcess();
  }

  /**
   * Collapses the VS Code bottom panel when returning to code editing steps so
   * the editor gets full vertical real estate on screen recordings.
   */
  async hidePanelIfShown(): Promise<void> {
    if (!this.panelShownByStepCast) {
      return;
    }
    this.panelShownByStepCast = false;
    try {
      await vscode.commands.executeCommand('workbench.action.closePanel');
    } catch {
      // Ignore if panel is already closed.
    }
  }

  clear(): void {
    this.killRunningProcess();
    if (this.writeEmitter) {
      this.writeEmitter.fire('\x1b[2J\x1b[3J\x1b[H');
    }
    this.hasOutput = false;
  }

  close(): void {
    this.killRunningProcess();
    const term = this.terminal;
    this.cleanupTerminalState();
    term?.dispose();
  }

  async playCommand(options: PlayCommandOptions): Promise<void> {
    await this.ensureOpen();
    if (!this.writeEmitter) {
      return;
    }

    if (options.clearBefore) {
      this.writeEmitter.fire('\x1b[2J\x1b[3J\x1b[H');
      this.hasOutput = false;
    } else if (this.hasOutput) {
      this.writeEmitter.fire('\r\n');
    }
    this.hasOutput = true;

    const prompt = buildPrompt(
      options.cwd,
      options.promptTemplate ?? DEFAULT_PROMPT_TEMPLATE,
      options.relativeCwd
    );
    const command = options.command;
    const printableCommand = normalizeTerminalOutput(command);

    this.writeEmitter.fire(prompt.ansi);

    // 1. Type the command smoothly (or display immediately in instant mode).
    if (options.playbackMode === 'instant' || options.signal.aborted) {
      if (options.signal.aborted && !options.shouldSnapOnAbort()) {
        this.writeEmitter.fire('\r\n');
        return;
      }
      this.writeEmitter.fire(printableCommand);
    } else {
      const burstSize = chooseBurstSize(command.length);
      const chunks = splitTypingChunks(command, burstSize);
      let typedLength = 0;

      for (const chunk of chunks) {
        if (options.signal.aborted) {
          break;
        }
        this.writeEmitter.fire(normalizeTerminalOutput(chunk));
        typedLength += chunk.length;
        const delayMs = computeChunkDelayMs(
          chunk,
          options.typingSpeedMs,
          options.naturalTypingCadence ?? true
        );
        await cancellableDelay(delayMs, options.signal);
      }

      if (options.signal.aborted) {
        if (!options.shouldSnapOnAbort()) {
          this.writeEmitter.fire('\r\n');
          return;
        }
        const remaining = command.slice(typedLength);
        if (remaining.length > 0) {
          this.writeEmitter.fire(normalizeTerminalOutput(remaining));
        }
      }
    }

    // 2. Highlight the typed command in place before running it.
    if (options.highlightCommand) {
      const highlightSeq = buildHighlightRedrawSequence(
        prompt.ansi,
        prompt.visibleLength,
        command,
        this.columns
      );
      this.writeEmitter.fire(highlightSeq);

      if (!options.signal.aborted && options.highlightPauseMs > 0) {
        await cancellableDelay(options.highlightPauseMs, options.signal);
      }

      if (options.signal.aborted && !options.shouldSnapOnAbort()) {
        this.writeEmitter.fire('\r\n');
        return;
      }
    }

    this.writeEmitter.fire('\r\n');

    // 3. Execute the real command live and stream stdout/stderr to the terminal.
    await this.executeLiveCommand(command, options.cwd);
  }

  private async ensureOpen(): Promise<void> {
    if (this.terminal && this.openReadyPromise) {
      this.terminal.show(true);
      this.panelShownByStepCast = true;
      await this.openReadyPromise;
      return;
    }

    const writeEmitter = new vscode.EventEmitter<string>();
    this.writeEmitter = writeEmitter;
    this.hasOutput = false;

    this.openReadyPromise = new Promise<void>((resolve) => {
      this.openResolve = resolve;
    });

    const pty: vscode.Pseudoterminal = {
      onDidWrite: writeEmitter.event,
      open: (initialDimensions?: vscode.TerminalDimensions) => {
        if (initialDimensions?.columns) {
          this.columns = initialDimensions.columns;
        }
        this.openResolve?.();
        this.openResolve = undefined;
      },
      close: () => {
        this.killRunningProcess();
      },
      setDimensions: (dimensions: vscode.TerminalDimensions) => {
        if (dimensions.columns) {
          this.columns = dimensions.columns;
        }
      },
      handleInput: (data: string) => {
        if (!this.activeChild) {
          return;
        }
        // Ctrl+C interrupts the active command.
        if (data === '\x03') {
          this.killRunningProcess();
          return;
        }
        if (this.activeChild.stdin && !this.activeChild.stdin.destroyed) {
          const normalized = data === '\r' ? '\n' : data;
          this.activeChild.stdin.write(normalized);
          this.writeEmitter?.fire(data === '\r' ? '\r\n' : data);
        }
      },
    };

    this.terminal = vscode.window.createTerminal({
      name: STEPCAST_TERMINAL_NAME,
      pty,
      iconPath: new vscode.ThemeIcon('play-circle'),
    });
    this.terminal.show(true);
    this.panelShownByStepCast = true;

    // Wait for VS Code to initialize the Pseudoterminal (with a short safety cap).
    await Promise.race([this.openReadyPromise, cancellableDelay(1000)]);
  }

  private executeLiveCommand(command: string, cwd: string): Promise<void> {
    this.killRunningProcess();

    return new Promise<void>((resolve) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        FORCE_COLOR: '1',
        CLICOLOR: '1',
        CLICOLOR_FORCE: '1',
        TERM: 'xterm-256color',
      };

      let child: ChildProcess;
      try {
        child = spawn(command, {
          cwd,
          env,
          shell: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.writeEmitter?.fire(
          `${ANSI_ERROR_BADGE}Failed to launch command: ${message}${ANSI_RESET}\r\n`
        );
        resolve();
        return;
      }

      this.activeChild = child;
      this.killedActiveChild = false;

      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        if (this.activeChild === child) {
          this.activeChild = undefined;
        }
        resolve();
      };

      child.stdout?.on('data', (chunk: Buffer | string) => {
        this.writeEmitter?.fire(normalizeTerminalOutput(chunk.toString()));
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        this.writeEmitter?.fire(normalizeTerminalOutput(chunk.toString()));
      });

      child.on('error', (err) => {
        this.writeEmitter?.fire(
          `${ANSI_ERROR_BADGE}Error: ${err.message}${ANSI_RESET}\r\n`
        );
        finish();
      });

      child.on('close', (code) => {
        if (this.killedActiveChild) {
          this.writeEmitter?.fire(`${ANSI_WARN}^C${ANSI_RESET}\r\n`);
        } else if (typeof code === 'number' && code !== 0) {
          this.writeEmitter?.fire(
            `${ANSI_ERROR_BADGE}✖ Exited with code ${code}${ANSI_RESET}\r\n`
          );
        }
        finish();
      });
    });
  }

  private killRunningProcess(): void {
    const child = this.activeChild;
    if (!child) {
      return;
    }
    this.killedActiveChild = true;
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore kill errors if process already exited.
    }
  }

  private cleanupTerminalState(): void {
    this.terminal = undefined;
    this.openResolve?.();
    this.openResolve = undefined;
    this.openReadyPromise = undefined;
    this.writeEmitter?.dispose();
    this.writeEmitter = undefined;
    this.hasOutput = false;
    this.panelShownByStepCast = false;
  }

  dispose(): void {
    this.closeListener.dispose();
    this.close();
  }
}
