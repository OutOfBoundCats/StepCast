import * as vscode from 'vscode';
import { Player } from './player';
import { Recorder } from './recorder';
import { StepAction, StepCastStep } from './types';

function iconForAction(action: StepAction, isActive: boolean): vscode.ThemeIcon {
  if (isActive) {
    return new vscode.ThemeIcon('debug-step-over', new vscode.ThemeColor('charts.green'));
  }
  switch (action) {
    case 'createFile':
      return new vscode.ThemeIcon('new-file', new vscode.ThemeColor('charts.green'));
    case 'createFolder':
      return new vscode.ThemeIcon('new-folder', new vscode.ThemeColor('charts.green'));
    case 'renameFile':
      return new vscode.ThemeIcon('edit', new vscode.ThemeColor('charts.yellow'));
    case 'deleteFile':
      return new vscode.ThemeIcon('trash', new vscode.ThemeColor('charts.red'));
    case 'runCommand':
      return new vscode.ThemeIcon('terminal', new vscode.ThemeColor('charts.purple'));
    case 'spotlight':
      return new vscode.ThemeIcon('eye', new vscode.ThemeColor('charts.blue'));
    case 'closeTab':
      return new vscode.ThemeIcon('close');
    case 'edit':
    default:
      return new vscode.ThemeIcon('file-code');
  }
}

export class TimelineStepItem extends vscode.TreeItem {
  constructor(
    public readonly stepIndex: number,
    public readonly step: StepCastStep,
    isActive: boolean,
    isInsertAnchor: boolean,
    canMergeNext: boolean
  ) {
    const prefix = `${stepIndex + 1}. `;
    const activeMark = isActive ? '▶ ' : '';
    super(`${activeMark}${prefix}${step.label}`, vscode.TreeItemCollapsibleState.None);

    const descParts: string[] = [];
    if (step.filePath) {
      descParts.push(step.filePath);
    } else if (step.command) {
      descParts.push(`$ ${step.command}`);
    }
    if (step.chapterTitle) {
      descParts.push(`★ ${step.chapterTitle}`);
    }
    if (isInsertAnchor) {
      descParts.push('[inserting after]');
    }
    this.description = descParts.join(' · ');

    const tooltipLines = [
      `Step ${stepIndex + 1} (${step.id})`,
      `Action: ${step.action}`,
      step.oldFilePath ? `From: ${step.oldFilePath}` : undefined,
      step.filePath ? `Path: ${step.filePath}` : undefined,
      step.command ? `Command: ${step.command}` : undefined,
      step.highlightRange
        ? `Lines: ${step.highlightRange.startLine + 1}–${step.highlightRange.endLine + 1}`
        : undefined,
      step.chapterTitle ? `YouTube Chapter: ${step.chapterTitle}` : undefined,
      '',
      'Click to jump workspace to this step.',
    ].filter((l): l is string => l !== undefined);

    this.tooltip = tooltipLines.join('\n');
    this.iconPath = iconForAction(step.action, isActive);
    this.contextValue = canMergeNext ? 'stepcastStepMergeable' : 'stepcastStep';

    this.command = {
      command: 'stepcast.timeline.jumpToStep',
      title: 'Jump to Step',
      arguments: [stepIndex],
    };
  }
}

export class TimelineInfoItem extends vscode.TreeItem {
  constructor(label: string, description: string, icon: string, commandId?: string) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.iconPath = new vscode.ThemeIcon(icon);
    this.contextValue = 'stepcastInfo';
    if (commandId) {
      this.command = { command: commandId, title: label };
    }
  }
}

export type TimelineTreeItem = TimelineStepItem | TimelineInfoItem;

/**
 * Sidebar TreeView showing all recorded steps of the active StepCast session,
 * active playback position, YouTube chapters, and quick reorder/edit/jump actions.
 */
export class StepTimelineProvider
  implements vscode.TreeDataProvider<TimelineTreeItem>, vscode.Disposable
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    TimelineTreeItem | undefined | void
  >();
  private readonly disposables: vscode.Disposable[] = [];

  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(
    private readonly recorder: Recorder,
    private readonly player: Player
  ) {
    this.disposables.push(
      recorder.onDidChangeState(() => this.refresh()),
      player.onDidChangeState(() => this.refresh())
    );
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: TimelineTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: TimelineTreeItem): TimelineTreeItem[] {
    if (element) {
      return [];
    }

    const session = this.recorder.getActiveSession();
    if (!session) {
      return [
        new TimelineInfoItem(
          'Select or Create Session',
          'Click to get started',
          'add',
          'stepcast.selectSession'
        ),
        new TimelineInfoItem(
          'Import from Git Commits',
          'Convert commits into steps',
          'git-commit',
          'stepcast.importFromGit'
        ),
      ];
    }

    if (session.steps.length === 0) {
      return [
        new TimelineInfoItem(
          `Session "${session.name}"`,
          '0 steps — press Ctrl+Alt+C to save a step',
          'record',
          'stepcast.saveStep'
        ),
      ];
    }

    const activeIndex = this.player.getCurrentStepIndex();
    const insertAnchor = this.recorder.getInsertAfterIndex();

    return session.steps.map((step, index) => {
      const next = session.steps[index + 1];
      const canMergeNext =
        next !== undefined &&
        next.filePath === step.filePath &&
        (step.action === 'edit' || step.action === 'createFile') &&
        next.action === 'edit';
      return new TimelineStepItem(
        index,
        step,
        index === activeIndex,
        insertAnchor === index,
        canMergeNext
      );
    });
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
