import * as vscode from 'vscode';
import { FileHighlighter } from './fileHighlighter';
import { FocusDecorator } from './focusDecorator';
import { Player } from './player';
import { Recorder } from './recorder';
import { StatusBarController } from './statusBar';
import { sanitizeSessionName, SessionStorage } from './storage';
import { StepCastTerminal } from './terminalPlayer';
import { StepCastSession } from './types';

interface SessionQuickPickItem extends vscode.QuickPickItem {
  kindAction: 'create' | 'load' | 'delete-menu';
  session?: StepCastSession;
}

const DELETE_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('trash'),
  tooltip: 'Delete session',
};

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const storage = new SessionStorage(context);
  const fileHighlighter = new FileHighlighter();
  const focusDecorator = new FocusDecorator();
  const statusBar = new StatusBarController();
  const terminalPlayer = new StepCastTerminal();
  const recorder = new Recorder(storage);
  const player = new Player(
    storage,
    recorder,
    fileHighlighter,
    focusDecorator,
    statusBar,
    terminalPlayer
  );

  const syncStatusBar = () => {
    const session = recorder.getActiveSession();
    if (!session) {
      statusBar.update({ mode: 'idle' });
      return;
    }
    if (recorder.isRecording()) {
      statusBar.update({
        mode: 'recording',
        sessionName: session.name,
        stepCount: session.steps.length,
      });
      return;
    }
    statusBar.update({
      mode: 'playback',
      sessionName: session.name,
      currentStep: player.getCurrentStepIndex() + 1,
      totalSteps: session.steps.length,
      autoPlaying: player.isAutoPlaying(),
    });
  };

  context.subscriptions.push(
    recorder.onDidChangeState(syncStatusBar),
    recorder.onDidCaptureStep((step) => {
      statusBar.showTransient(`Captured ${step.id}: ${step.label}`, 'info', 2200);
    }),
    player.onDidChangeState(syncStatusBar)
  );

  const createNewSession = async (): Promise<StepCastSession | undefined> => {
    const rawName = await vscode.window.showInputBox({
      title: 'StepCast: Create New Session',
      prompt: 'Enter a name for the recording session (e.g. spring-boot-intro)',
      placeHolder: 'my-tutorial-session',
      validateInput: (value) => {
        const sanitized = sanitizeSessionName(value);
        if (!sanitized) {
          return 'Please enter a valid session name.';
        }
        return undefined;
      },
    });

    if (!rawName) {
      return undefined;
    }

    const safeName = sanitizeSessionName(rawName);
    const existing = await storage.loadSession(safeName);
    if (existing) {
      const choice = await vscode.window.showWarningMessage(
        `Session "${safeName}" already exists. Overwrite it?`,
        { modal: true },
        'Overwrite'
      );
      if (choice !== 'Overwrite') {
        return undefined;
      }
    }

    const session: StepCastSession = {
      name: safeName,
      createdAt: new Date().toISOString(),
      initialStates: {},
      steps: [],
    };

    await recorder.runWithoutTracking(() => storage.saveSession(session));
    await storage.setLastSessionName(session.name);
    player.onSessionChanged();
    recorder.setSession(session, true);
    syncStatusBar();
    statusBar.showTransient(`Recording "${session.name}"`, 'info', 2000);
    return session;
  };

  const deleteSessionWithConfirm = async (sessionName: string): Promise<boolean> => {
    const confirm = await vscode.window.showWarningMessage(
      `Delete StepCast session "${sessionName}"?`,
      { modal: true },
      'Delete'
    );
    if (confirm !== 'Delete') {
      return false;
    }

    await storage.deleteSession(sessionName);
    if (recorder.getActiveSession()?.name === sessionName) {
      recorder.setSession(undefined, false);
      player.onSessionChanged();
      await storage.setLastSessionName(undefined);
    }
    syncStatusBar();
    statusBar.showTransient(`Deleted "${sessionName}"`, 'info', 2000);
    return true;
  };

  const selectSessionCommand = async (): Promise<StepCastSession | undefined> => {
    const sessions = await storage.listSessions();
    const activeName = recorder.getActiveSession()?.name;

    const items: SessionQuickPickItem[] = [
      {
        label: '$(add) Create New Session',
        description: 'Start recording a new StepCast session',
        kindAction: 'create',
      },
    ];

    for (const s of sessions) {
      const isActive = s.name === activeName;
      const stepLabel = s.steps.length === 1 ? '1 step' : `${s.steps.length} steps`;
      items.push({
        label: `${isActive ? '$(check) ' : '$(file-code) '}${s.name}`,
        description: stepLabel,
        detail: `Created ${new Date(s.createdAt).toLocaleString()}`,
        kindAction: 'load',
        session: s,
        buttons: [DELETE_BUTTON],
      });
    }

    if (sessions.length > 0) {
      items.push({
        label: '$(trash) Delete Session...',
        description: 'Remove a saved StepCast session',
        kindAction: 'delete-menu',
      });
    }

    return new Promise<StepCastSession | undefined>((resolve) => {
      const quickPick = vscode.window.createQuickPick<SessionQuickPickItem>();
      quickPick.title = 'StepCast: Select / Create Session';
      quickPick.placeholder = 'Choose a session to load, create a new one, or delete';
      quickPick.items = items;

      let settled = false;
      const finish = (result: StepCastSession | undefined) => {
        if (!settled) {
          settled = true;
          quickPick.dispose();
          resolve(result);
        }
      };

      quickPick.onDidTriggerItemButton(async (event) => {
        if (event.button === DELETE_BUTTON && event.item.session) {
          quickPick.hide();
          await deleteSessionWithConfirm(event.item.session.name);
          finish(undefined);
        }
      });

      quickPick.onDidAccept(async () => {
        const picked = quickPick.selectedItems[0];
        quickPick.hide();
        if (!picked) {
          finish(undefined);
          return;
        }

        if (picked.kindAction === 'create') {
          const created = await createNewSession();
          finish(created);
          return;
        }

        if (picked.kindAction === 'delete-menu') {
          const toDelete = await vscode.window.showQuickPick(
            sessions.map((s) => ({
              label: s.name,
              description: `${s.steps.length} steps`,
            })),
            {
              title: 'StepCast: Delete Session',
              placeHolder: 'Select a session to delete',
            }
          );
          if (toDelete) {
            await deleteSessionWithConfirm(toDelete.label);
          }
          finish(undefined);
          return;
        }

        if (picked.session) {
          const fresh = (await storage.loadSession(picked.session.name)) ?? picked.session;
          await storage.setLastSessionName(fresh.name);
          player.onSessionChanged();
          recorder.setSession(fresh, false);
          syncStatusBar();
          statusBar.showTransient(`Loaded "${fresh.name}"`, 'info', 1800);
          finish(fresh);
          return;
        }

        finish(undefined);
      });

      quickPick.onDidHide(() => {
        finish(undefined);
      });

      quickPick.show();
    });
  };

  // Register FileDecorationProvider for Explorer highlighting.
  context.subscriptions.push(
    vscode.window.registerFileDecorationProvider(fileHighlighter),
    fileHighlighter,
    focusDecorator,
    statusBar,
    terminalPlayer,
    recorder,
    player
  );

  // Register all StepCast commands.
  context.subscriptions.push(
    vscode.commands.registerCommand('stepcast.selectSession', async () => {
      await selectSessionCommand();
    }),

    vscode.commands.registerCommand('stepcast.toggleRecord', async () => {
      if (!recorder.getActiveSession()) {
        await selectSessionCommand();
        return;
      }
      player.stopAutoPlay();
      const nowRecording = recorder.toggleRecording();
      syncStatusBar();
      statusBar.showTransient(
        nowRecording ? 'StepCast: Recording started' : 'StepCast: Recording stopped',
        'info',
        1800
      );
    }),

    vscode.commands.registerCommand('stepcast.saveStep', async () => {
      if (!recorder.getActiveSession()) {
        const created = await selectSessionCommand();
        if (!created) {
          return;
        }
      }

      const result = await recorder.saveStep();
      switch (result.status) {
        case 'saved':
          syncStatusBar();
          statusBar.showTransient(
            `Saved ${result.step.id}: ${result.step.label}`,
            'info',
            1800
          );
          break;
        case 'duplicate':
          statusBar.showTransient('StepCast: No changes since last step', 'warning', 2200);
          break;
        case 'no-editor':
          statusBar.showTransient('StepCast: Open a file to save a step', 'warning', 2200);
          break;
        case 'ignored-file':
          statusBar.showTransient(
            'StepCast: File is outside workspace or ignored',
            'warning',
            2200
          );
          break;
        case 'no-session':
          break;
      }
    }),

    vscode.commands.registerCommand('stepcast.recordTerminalCommand', async () => {
      if (!recorder.getActiveSession()) {
        const created = await selectSessionCommand();
        if (!created) {
          return;
        }
      }

      const command = await vscode.window.showInputBox({
        title: 'StepCast: Record Terminal Command',
        prompt: 'Enter a shell command to record as a StepCast step',
        placeHolder: 'javac Main.java && java Main',
        validateInput: (value) => (value.trim() ? undefined : 'Please enter a command.'),
      });

      if (!command) {
        return;
      }

      const step = await recorder.recordTerminalCommand(command);
      if (step) {
        syncStatusBar();
      }
    }),

    vscode.commands.registerCommand('stepcast.updateStep', async () => {
      const stepIndex = player.getCurrentStepIndex();
      const result = await recorder.updateStep(stepIndex);
      switch (result.status) {
        case 'updated':
          syncStatusBar();
          statusBar.showTransient(`Updated ${result.step.id}`, 'info', 2000);
          break;
        case 'no-session':
          statusBar.showTransient('StepCast: No active session', 'warning', 2200);
          break;
        case 'no-active-step':
          statusBar.showTransient(
            'StepCast: Navigate to a step before updating',
            'warning',
            2500
          );
          break;
        case 'no-editor':
          statusBar.showTransient('StepCast: No active editor', 'warning', 2200);
          break;
        case 'ignored-file':
          statusBar.showTransient(
            'StepCast: Active file is outside workspace or ignored',
            'warning',
            2200
          );
          break;
        case 'file-mismatch':
          statusBar.showTransient(
            `StepCast: Active file (${result.actual}) doesn't match step (${result.expected})`,
            'warning',
            3000
          );
          break;
        case 'command-step': {
          const edited = await vscode.window.showInputBox({
            title: `StepCast: Update ${result.step.id}`,
            prompt: 'Edit the recorded terminal command',
            value: result.step.command ?? '',
            validateInput: (value) => (value.trim() ? undefined : 'Please enter a command.'),
          });
          if (edited) {
            const updated = await recorder.updateCommandStep(stepIndex, edited);
            if (updated) {
              syncStatusBar();
              statusBar.showTransient(`Updated ${updated.id}`, 'info', 2000);
            }
          }
          break;
        }
      }
    }),

    vscode.commands.registerCommand('stepcast.nextStep', async () => {
      await player.nextStep();
    }),

    vscode.commands.registerCommand('stepcast.prevStep', async () => {
      await player.prevStep();
    }),

    vscode.commands.registerCommand('stepcast.toggleAutoPlay', async () => {
      await player.toggleAutoPlay();
    }),

    vscode.commands.registerCommand('stepcast.resetToStart', async () => {
      await player.resetToStart();
    }),

    vscode.commands.registerCommand('stepcast.clearFocus', () => {
      focusDecorator.clearAll();
    })
  );

  // Restore last used session silently if available.
  const lastSessionName = storage.getLastSessionName();
  if (lastSessionName) {
    const restored = await storage.loadSession(lastSessionName);
    if (restored) {
      recorder.setSession(restored, false);
      syncStatusBar();
    }
  }
}

export function deactivate(): void {
  // All resources are cleaned up via context.subscriptions.
}
