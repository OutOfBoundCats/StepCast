import * as vscode from 'vscode';
import { ChapterTracker } from './chapters';
import { ControlPanelViewProvider } from './controlPanelView';
import { FileHighlighter } from './fileHighlighter';
import { FocusDecorator } from './focusDecorator';
import { importSessionFromGit, listRecentGitCommits } from './gitImporter';
import { Player } from './player';
import { Recorder } from './recorder';
import { StatusBarController } from './statusBar';
import { sanitizeSessionName, SessionStorage } from './storage';
import { StudioModeController } from './studioMode';
import { StepCastTerminal } from './terminalPlayer';
import { StepTimelineProvider, TimelineStepItem } from './timelineView';
import { StepCastSession } from './types';

interface SessionQuickPickItem extends vscode.QuickPickItem {
  kindAction: 'create' | 'load' | 'delete-menu' | 'import-git';
  session?: StepCastSession;
}

const DELETE_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('trash'),
  tooltip: 'Delete session',
};

let studioModeRef: StudioModeController | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const storage = new SessionStorage(context);
  const fileHighlighter = new FileHighlighter();
  const focusDecorator = new FocusDecorator();
  const statusBar = new StatusBarController();
  const terminalPlayer = new StepCastTerminal();
  const studioMode = new StudioModeController(context);
  studioModeRef = studioMode;
  const chapterTracker = new ChapterTracker();
  const recorder = new Recorder(storage);
  const player = new Player(
    storage,
    recorder,
    fileHighlighter,
    focusDecorator,
    statusBar,
    terminalPlayer,
    studioMode,
    chapterTracker
  );
  const timelineProvider = new StepTimelineProvider(recorder, player);
  const controlPanelProvider = new ControlPanelViewProvider(recorder, player, studioMode);

  const syncStatusBar = () => {
    const session = recorder.getActiveSession();
    const isStudio = studioMode.isActive();
    if (!session) {
      statusBar.update({ mode: 'idle', studioMode: isStudio });
      return;
    }
    if (recorder.isRecording()) {
      statusBar.update({
        mode: 'recording',
        sessionName: session.name,
        stepCount: session.steps.length,
        insertAfterIndex: recorder.getInsertAfterIndex(),
        studioMode: isStudio,
      });
      return;
    }
    statusBar.update({
      mode: 'playback',
      sessionName: session.name,
      currentStep: player.getCurrentStepIndex() + 1,
      totalSteps: session.steps.length,
      autoPlaying: player.isAutoPlaying(),
      studioMode: isStudio,
    });
  };

  const activateSession = async (
    session: StepCastSession,
    startRecordingNow: boolean,
    toastMessage: string
  ): Promise<StepCastSession> => {
    await storage.setLastSessionName(session.name);
    player.onSessionChanged();
    recorder.setSession(session, startRecordingNow);
    syncStatusBar();
    statusBar.showTransient(toastMessage, 'info', 2200);
    return session;
  };

  const createNewSession = async (): Promise<StepCastSession | undefined> => {
    const rawName = await vscode.window.showInputBox({
      title: 'StepCast: Create New Session',
      prompt: 'Enter a name for the recording session (e.g. spring-boot-intro)',
      placeHolder: 'my-tutorial-session',
      validateInput: (value) =>
        sanitizeSessionName(value) ? undefined : 'Please enter a valid session name.',
    });
    if (!rawName) {
      return undefined;
    }

    const safeName = sanitizeSessionName(rawName);
    if (await storage.loadSession(safeName)) {
      const choice = await vscode.window.showWarningMessage(
        `Session "${safeName}" already exists. Overwrite it?`,
        { modal: true },
        'Overwrite'
      );
      if (choice !== 'Overwrite') {
        return undefined;
      }
    }

    const baseline = await storage.scanWorkspaceSnapshot();
    const session: StepCastSession = {
      name: safeName,
      createdAt: new Date().toISOString(),
      initialStates: {},
      baselineFiles: baseline.files,
      baselineDirs: baseline.dirs,
      steps: [],
    };

    await recorder.runWithoutTracking(() => storage.saveSession(session));
    return activateSession(
      session,
      true,
      `Recording "${session.name}" (baseline: ${baseline.files.length} files)`
    );
  };

  const importFromGitCommand = async (): Promise<StepCastSession | undefined> => {
    const root = storage.getWorkspaceRoot();
    if (!root) {
      vscode.window.showWarningMessage('StepCast: Open a Git workspace folder to import commits.');
      return undefined;
    }

    let commits;
    try {
      commits = await listRecentGitCommits(root.fsPath, 50);
    } catch {
      vscode.window.showErrorMessage(
        'StepCast: Could not read Git history. Make sure this folder is a Git repository.'
      );
      return undefined;
    }
    if (commits.length === 0) {
      vscode.window.showWarningMessage('StepCast: No Git commits found in this workspace.');
      return undefined;
    }

    const commitItems = commits.map((c, idx) => ({
      label: `$(git-commit) ${c.shortHash}  ${c.subject}`,
      description: c.date,
      commit: c,
      index: idx,
    }));

    const startPick = await vscode.window.showQuickPick(commitItems, {
      title: 'StepCast: Import from Git (1/3) — Oldest Commit to Include',
      placeHolder: 'Pick the FIRST commit of your tutorial sequence',
    });
    if (!startPick) {
      return undefined;
    }

    const endCandidates = commitItems.filter((item) => item.index <= startPick.index);
    const endPick =
      endCandidates.length === 1
        ? endCandidates[0]
        : await vscode.window.showQuickPick(endCandidates, {
            title: 'StepCast: Import from Git (2/3) — Newest Commit to Include',
            placeHolder: 'Pick the LAST commit of your tutorial sequence (default: HEAD)',
          });
    if (!endPick) {
      return undefined;
    }

    const rawName = await vscode.window.showInputBox({
      title: 'StepCast: Import from Git (3/3) — Session Name',
      prompt: 'Enter a name for the imported StepCast session',
      value: sanitizeSessionName(startPick.commit.subject || 'git-import') || 'git-import',
      validateInput: (value) =>
        sanitizeSessionName(value) ? undefined : 'Please enter a valid session name.',
    });
    if (!rawName) {
      return undefined;
    }

    const chapterPick = await vscode.window.showQuickPick(
      [
        { label: '$(bookmark) Yes — mark each commit as a YouTube Chapter', value: true },
        { label: '$(list-flat) No — plain steps only', value: false },
      ],
      { title: 'StepCast: Auto-Mark Commits as YouTube Chapters?' }
    );
    if (!chapterPick) {
      return undefined;
    }

    try {
      const session = await importSessionFromGit({
        cwd: root.fsPath,
        sessionName: sanitizeSessionName(rawName),
        fromCommit: startPick.commit.hash,
        toCommit: endPick.commit.hash,
        markCommitsAsChapters: chapterPick.value,
      });
      await recorder.runWithoutTracking(() => storage.saveSession(session));
      return activateSession(
        session,
        false,
        `Imported "${session.name}" (${session.steps.length} steps)`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`StepCast: Git import failed — ${msg}`);
      return undefined;
    }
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
      {
        label: '$(git-commit) Import Session from Git Commits',
        description: 'Generate a StepCast session from a Git commit range',
        kindAction: 'import-git',
      },
      ...sessions.map<SessionQuickPickItem>((s) => ({
        label: `${s.name === activeName ? '$(check) ' : '$(file-code) '}${s.name}`,
        description: s.steps.length === 1 ? '1 step' : `${s.steps.length} steps`,
        detail: `Created ${new Date(s.createdAt).toLocaleString()}`,
        kindAction: 'load',
        session: s,
        buttons: [DELETE_BUTTON],
      })),
    ];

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
      quickPick.placeholder = 'Choose a session to load, create a new one, import from Git, or delete';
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
          finish(await createNewSession());
          return;
        }
        if (picked.kindAction === 'import-git') {
          finish(await importFromGitCommand());
          return;
        }
        if (picked.kindAction === 'delete-menu') {
          const toDelete = await vscode.window.showQuickPick(
            sessions.map((s) => ({ label: s.name, description: `${s.steps.length} steps` })),
            { title: 'StepCast: Delete Session', placeHolder: 'Select a session to delete' }
          );
          if (toDelete) {
            await deleteSessionWithConfirm(toDelete.label);
          }
          finish(undefined);
          return;
        }
        if (picked.session) {
          const fresh = (await storage.loadSession(picked.session.name)) ?? picked.session;
          finish(await activateSession(fresh, false, `Loaded "${fresh.name}"`));
          return;
        }
        finish(undefined);
      });

      quickPick.onDidHide(() => finish(undefined));
      quickPick.show();
    });
  };

  const ensureActiveSession = async (): Promise<boolean> => {
    if (recorder.getActiveSession()) {
      return true;
    }
    return (await selectSessionCommand()) !== undefined;
  };

  const promptChapterForStep = async (stepIndex: number): Promise<void> => {
    const session = recorder.getActiveSession();
    const step = session?.steps[stepIndex];
    if (!step) {
      return;
    }
    const title = await vscode.window.showInputBox({
      title: `StepCast: YouTube Chapter for Step ${stepIndex + 1}`,
      prompt: 'Enter a YouTube chapter title (leave empty to remove chapter marker)',
      value: step.chapterTitle ?? step.label,
    });
    if (title === undefined) {
      return;
    }
    await recorder.setStepChapter(stepIndex, title || undefined);
    statusBar.showTransient(
      title.trim() ? `Chapter set: ${title.trim()}` : 'Chapter marker removed',
      'info',
      2000
    );
  };

  const resolveStepIndex = (arg: unknown): number | undefined => {
    if (typeof arg === 'number') {
      return arg;
    }
    if (arg instanceof TimelineStepItem) {
      return arg.stepIndex;
    }
    const current = player.getCurrentStepIndex();
    return current >= 0 ? current : undefined;
  };

  context.subscriptions.push(
    recorder.onDidChangeState(syncStatusBar),
    recorder.onDidCaptureStep((step) => {
      statusBar.showTransient(`Captured ${step.id}: ${step.label}`, 'info', 2200);
    }),
    player.onDidChangeState(syncStatusBar),
    studioMode.onDidChangeState(syncStatusBar),
    vscode.window.registerFileDecorationProvider(fileHighlighter),
    vscode.window.registerTreeDataProvider('stepcast.timeline', timelineProvider),
    vscode.window.registerWebviewViewProvider(
      ControlPanelViewProvider.viewId,
      controlPanelProvider,
      { webviewOptions: { retainContextWhenHidden: true } }
    ),
    fileHighlighter,
    focusDecorator,
    statusBar,
    terminalPlayer,
    studioMode,
    timelineProvider,
    controlPanelProvider,
    recorder,
    player
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stepcast.selectSession', () => selectSessionCommand()),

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
      if (!(await ensureActiveSession())) {
        return;
      }
      const result = await recorder.saveStep();
      switch (result.status) {
        case 'saved':
          syncStatusBar();
          statusBar.showTransient(`Saved ${result.step.id}: ${result.step.label}`, 'info', 1800);
          break;
        case 'duplicate':
          statusBar.showTransient('StepCast: No changes since last step', 'warning', 2200);
          break;
        case 'no-editor':
          statusBar.showTransient('StepCast: Open a file to save a step', 'warning', 2200);
          break;
        case 'ignored-file':
          statusBar.showTransient('StepCast: File is outside workspace or ignored', 'warning', 2200);
          break;
        case 'no-session':
          break;
      }
    }),

    vscode.commands.registerCommand('stepcast.recordSpotlight', async () => {
      if (!(await ensureActiveSession())) {
        return;
      }
      const label = await vscode.window.showInputBox({
        title: 'StepCast: Record Spotlight / Explain Step',
        prompt: 'Optional label for this code explanation spotlight (leave empty for default)',
        placeHolder: 'Explain authentication middleware',
      });
      if (label === undefined) {
        return;
      }
      const result = await recorder.recordSpotlight(label);
      if (result.status === 'saved') {
        syncStatusBar();
      } else if (result.status === 'no-editor') {
        statusBar.showTransient('StepCast: Select lines in an editor first', 'warning', 2200);
      } else if (result.status === 'ignored-file') {
        statusBar.showTransient('StepCast: File is outside workspace or ignored', 'warning', 2200);
      }
    }),

    vscode.commands.registerCommand('stepcast.recordCloseTab', async () => {
      if (!(await ensureActiveSession())) {
        return;
      }
      const result = await recorder.recordCloseTab();
      if (result.status === 'saved') {
        syncStatusBar();
      } else if (result.status === 'no-editor') {
        statusBar.showTransient('StepCast: Open a file to record Close Tab', 'warning', 2200);
      }
    }),

    vscode.commands.registerCommand('stepcast.recordTerminalCommand', async () => {
      if (!(await ensureActiveSession())) {
        return;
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
      const clearPick = await vscode.window.showQuickPick(
        [
          { label: 'Keep existing terminal output', clearBefore: false },
          { label: 'Clear terminal before running this command', clearBefore: true },
        ],
        { title: 'StepCast: Terminal Clear Option' }
      );
      if (clearPick && (await recorder.recordTerminalCommand(command, undefined, clearPick.clearBefore))) {
        syncStatusBar();
      }
    }),

    vscode.commands.registerCommand('stepcast.captureBaseline', async () => {
      const counts = await recorder.captureBaseline();
      if (!counts) {
        statusBar.showTransient('StepCast: No active session', 'warning', 2200);
        return;
      }
      statusBar.showTransient(
        `Baseline captured (${counts.files} files, ${counts.dirs} dirs)`,
        'info',
        2400
      );
    }),

    vscode.commands.registerCommand('stepcast.toggleStudioMode', async () => {
      const enabled = await studioMode.toggle();
      syncStatusBar();
      statusBar.showTransient(
        enabled ? 'StepCast: YouTube Studio Mode ON' : 'StepCast: Studio Mode OFF (restored)',
        'info',
        2200
      );
    }),

    vscode.commands.registerCommand('stepcast.markChapter', async () => {
      const session = recorder.getActiveSession();
      if (!session || session.steps.length === 0) {
        statusBar.showTransient('StepCast: Record at least one step first', 'warning', 2200);
        return;
      }
      const targetIdx =
        player.getCurrentStepIndex() >= 0
          ? player.getCurrentStepIndex()
          : session.steps.length - 1;
      await promptChapterForStep(targetIdx);
    }),

    vscode.commands.registerCommand('stepcast.startTakeTimer', () => {
      chapterTracker.startTake();
      statusBar.showTransient('StepCast: Take timer started (00:00)', 'info', 2000);
    }),

    vscode.commands.registerCommand('stepcast.exportChapters', async () => {
      const text = chapterTracker.exportText(recorder.getActiveSession());
      if (!text) {
        vscode.window.showInformationMessage(
          'StepCast: No chapters marked yet. Use "StepCast: Mark Step as YouTube Chapter" on key steps first.'
        );
        return;
      }
      await vscode.env.clipboard.writeText(text);
      const doc = await vscode.workspace.openTextDocument({ content: text, language: 'markdown' });
      await vscode.window.showTextDocument(doc, { preview: false });
      statusBar.showTransient('YouTube chapters copied to clipboard!', 'info', 2500);
    }),

    vscode.commands.registerCommand('stepcast.importFromGit', () => importFromGitCommand()),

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
          statusBar.showTransient('StepCast: Navigate to a step before updating', 'warning', 2500);
          break;
        case 'no-editor':
          statusBar.showTransient('StepCast: No active editor', 'warning', 2200);
          break;
        case 'ignored-file':
          statusBar.showTransient('StepCast: Active file is outside workspace or ignored', 'warning', 2200);
          break;
        case 'file-mismatch':
          statusBar.showTransient(
            `StepCast: Active file (${result.actual}) doesn't match step (${result.expected})`,
            'warning',
            3000
          );
          break;
        case 'unsupported-step':
          statusBar.showTransient(
            `StepCast: Cannot update "${result.step.action}" step from editor`,
            'warning',
            2400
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

    vscode.commands.registerCommand('stepcast.nextStep', () => player.nextStep()),
    vscode.commands.registerCommand('stepcast.prevStep', () => player.prevStep()),
    vscode.commands.registerCommand('stepcast.toggleAutoPlay', () => player.toggleAutoPlay()),
    vscode.commands.registerCommand('stepcast.resetToStart', () => player.resetToStart()),
    vscode.commands.registerCommand('stepcast.clearFocus', () => focusDecorator.clearAll()),

    // Timeline TreeView commands
    vscode.commands.registerCommand('stepcast.timeline.jumpToStep', async (arg?: unknown) => {
      const idx = resolveStepIndex(arg);
      if (idx !== undefined) {
        await player.jumpToStep(idx);
      }
    }),

    vscode.commands.registerCommand('stepcast.timeline.renameStep', async (arg?: unknown) => {
      const idx = resolveStepIndex(arg);
      const step = idx !== undefined ? recorder.getActiveSession()?.steps[idx] : undefined;
      if (idx === undefined || !step) {
        return;
      }
      const nextLabel = await vscode.window.showInputBox({
        title: `Rename Step ${idx + 1}`,
        value: step.label,
        validateInput: (v) => (v.trim() ? undefined : 'Label cannot be empty.'),
      });
      if (nextLabel) {
        await recorder.renameStep(idx, nextLabel);
      }
    }),

    vscode.commands.registerCommand('stepcast.timeline.moveStepUp', async (arg?: unknown) => {
      const idx = resolveStepIndex(arg);
      if (idx !== undefined && idx > 0) {
        await recorder.moveStep(idx, idx - 1);
      }
    }),

    vscode.commands.registerCommand('stepcast.timeline.moveStepDown', async (arg?: unknown) => {
      const idx = resolveStepIndex(arg);
      const len = recorder.getActiveSession()?.steps.length ?? 0;
      if (idx !== undefined && idx + 1 < len) {
        await recorder.moveStep(idx, idx + 1);
      }
    }),

    vscode.commands.registerCommand('stepcast.timeline.deleteStep', async (arg?: unknown) => {
      const idx = resolveStepIndex(arg);
      if (idx === undefined) {
        return;
      }
      const removed = await recorder.deleteStep(idx);
      if (removed) {
        player.clampStepIndex();
        statusBar.showTransient(`Deleted step: ${removed.label}`, 'info', 2000);
      }
    }),

    vscode.commands.registerCommand('stepcast.timeline.mergeWithNext', async (arg?: unknown) => {
      const idx = resolveStepIndex(arg);
      if (idx === undefined) {
        return;
      }
      if (await recorder.mergeStepWithNext(idx)) {
        player.clampStepIndex();
        statusBar.showTransient(`Merged step ${idx + 1} with step ${idx + 2}`, 'info', 2000);
      } else {
        statusBar.showTransient(
          'Can only merge consecutive edits on the same file',
          'warning',
          2200
        );
      }
    }),

    vscode.commands.registerCommand('stepcast.timeline.toggleChapter', async (arg?: unknown) => {
      const idx = resolveStepIndex(arg);
      if (idx !== undefined) {
        await promptChapterForStep(idx);
      }
    }),

    vscode.commands.registerCommand('stepcast.timeline.insertAfter', async (arg?: unknown) => {
      const idx = resolveStepIndex(arg);
      if (idx === undefined) {
        return;
      }
      await player.jumpToStep(idx);
      recorder.setInsertAfterIndex(idx);
      recorder.startRecording();
      syncStatusBar();
      statusBar.showTransient(
        `Recording new steps after #${idx + 1} (Ctrl+Alt+R to stop)`,
        'info',
        2600
      );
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

export async function deactivate(): Promise<void> {
  if (studioModeRef?.isActive()) {
    await studioModeRef.disable();
  }
  studioModeRef = undefined;
}
