import * as path from 'path';
import * as vscode from 'vscode';
import { LineRange, StepAction, StepCastSession, StepCastStep } from './types';
import { isIgnoredStepCastPath } from './workspaceCleaner';

const STEPCAST_DIR_SEGMENTS = ['.vscode', 'stepcast'] as const;
const GLOBAL_STATE_KEY = 'stepcast.sessions';
const LAST_SESSION_KEY = 'stepcast.lastSession';

const VALID_ACTIONS = new Set<StepAction>([
  'edit',
  'createFile',
  'createFolder',
  'renameFile',
  'deleteFile',
  'runCommand',
  'spotlight',
  'closeTab',
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

export function sanitizeSessionName(rawName: string): string {
  const trimmed = rawName.trim();
  const cleaned = trimmed
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/\.+/g, (m) => (m === '.' ? '.' : '-'))
    .replace(/^-+|-+$/g, '');
  return cleaned;
}

function parseLineRange(raw: unknown): LineRange | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.startLine !== 'number' || typeof obj.endLine !== 'number') {
    return undefined;
  }
  const startLine = Math.max(0, Math.floor(obj.startLine));
  const endLine = Math.max(startLine, Math.floor(obj.endLine));
  return { startLine, endLine };
}

function normalizeStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const list = raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.replace(/^\/+/, ''));
  return Array.from(new Set(list)).sort();
}

export function normalizeSession(raw: unknown): StepCastSession | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.name !== 'string' || !obj.name.trim()) {
    return null;
  }

  const initialStates: Record<string, string | null> = {};
  if (obj.initialStates && typeof obj.initialStates === 'object') {
    for (const [key, value] of Object.entries(obj.initialStates as Record<string, unknown>)) {
      if (typeof value === 'string' || value === null) {
        initialStates[key] = value;
      }
    }
  }

  const steps: StepCastStep[] = [];
  if (Array.isArray(obj.steps)) {
    for (let i = 0; i < obj.steps.length; i++) {
      const item = obj.steps[i] as Record<string, unknown> | null;
      if (!item || typeof item !== 'object') {
        continue;
      }

      const rawAction = typeof item.action === 'string' ? (item.action as StepAction) : 'edit';
      const action: StepAction = VALID_ACTIONS.has(rawAction) ? rawAction : 'edit';
      const chapterTitle =
        typeof item.chapterTitle === 'string' && item.chapterTitle.trim()
          ? item.chapterTitle.trim()
          : undefined;

      if (action === 'runCommand') {
        if (typeof item.command !== 'string' || !item.command.trim()) {
          continue;
        }
        const trimmedCmd = item.command.trim();
        steps.push({
          id: typeof item.id === 'string' ? item.id : `step-${i + 1}`,
          action: 'runCommand',
          label: typeof item.label === 'string' ? item.label : `Run: ${trimmedCmd}`,
          filePath: typeof item.filePath === 'string' ? item.filePath : '',
          content: '',
          cursor: { line: 0, character: 0 },
          scrollLine: 0,
          command: trimmedCmd,
          ...(typeof item.cwd === 'string' && item.cwd.trim() ? { cwd: item.cwd.trim() } : {}),
          ...(item.clearBefore === true ? { clearBefore: true } : {}),
          ...(chapterTitle ? { chapterTitle } : {}),
        });
        continue;
      }

      if (typeof item.filePath !== 'string' || !item.filePath.trim()) {
        continue;
      }

      if (action === 'renameFile' && (typeof item.oldFilePath !== 'string' || !item.oldFilePath.trim())) {
        continue;
      }

      const cursorObj = item.cursor as Record<string, unknown> | undefined;
      const highlightRange = parseLineRange(item.highlightRange);
      steps.push({
        id: typeof item.id === 'string' ? item.id : `step-${i + 1}`,
        action,
        label: typeof item.label === 'string' ? item.label : `Step ${i + 1}`,
        filePath: item.filePath,
        content: typeof item.content === 'string' ? item.content : '',
        cursor: {
          line: typeof cursorObj?.line === 'number' ? cursorObj.line : 0,
          character: typeof cursorObj?.character === 'number' ? cursorObj.character : 0,
        },
        scrollLine: typeof item.scrollLine === 'number' ? item.scrollLine : 0,
        ...(action === 'renameFile' && typeof item.oldFilePath === 'string'
          ? { oldFilePath: item.oldFilePath }
          : {}),
        ...(action === 'spotlight' && highlightRange ? { highlightRange } : {}),
        ...(chapterTitle ? { chapterTitle } : {}),
      });
    }
  }

  const baselineFiles = normalizeStringArray(obj.baselineFiles);
  const baselineDirs = normalizeStringArray(obj.baselineDirs);

  return {
    name: obj.name,
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : new Date().toISOString(),
    initialStates,
    ...(baselineFiles ? { baselineFiles } : {}),
    ...(baselineDirs ? { baselineDirs } : {}),
    steps,
  };
}

export class SessionStorage {
  constructor(private readonly context: vscode.ExtensionContext) {}

  getWorkspaceRoot(): vscode.Uri | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri;
  }

  private getSessionDirUri(): vscode.Uri | undefined {
    const root = this.getWorkspaceRoot();
    if (!root) {
      return undefined;
    }
    return vscode.Uri.joinPath(root, ...STEPCAST_DIR_SEGMENTS);
  }

  private getSessionFileUri(sessionName: string): vscode.Uri | undefined {
    const dir = this.getSessionDirUri();
    if (!dir) {
      return undefined;
    }
    const safeName = sanitizeSessionName(sessionName);
    return vscode.Uri.joinPath(dir, `${safeName}.json`);
  }

  /**
   * Converts a workspace file URI into a normalized POSIX relative path,
   * or returns `undefined` if the file is outside the workspace or inside an ignored folder.
   */
  toSessionFilePath(uri: vscode.Uri): string | undefined {
    const root = this.getWorkspaceRoot();
    if (!root) {
      if (uri.scheme === 'file') {
        return uri.fsPath;
      }
      return undefined;
    }

    const rootPath = root.fsPath;
    const targetPath = uri.fsPath;
    const relative = path.relative(rootPath, targetPath);

    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      return undefined;
    }

    const posixPath = relative.split(path.sep).join('/');
    if (SessionStorage.isIgnoredPath(posixPath)) {
      return undefined;
    }

    return posixPath;
  }

  /**
   * Resolves a stored session file path back to a `vscode.Uri`.
   */
  resolveFileUri(filePath: string): vscode.Uri {
    if (path.isAbsolute(filePath)) {
      return vscode.Uri.file(filePath);
    }
    const root = this.getWorkspaceRoot();
    if (!root) {
      return vscode.Uri.file(filePath);
    }
    const segments = filePath.split('/').filter((s) => s.length > 0);
    return vscode.Uri.joinPath(root, ...segments);
  }

  /**
   * Converts a directory URI into a workspace-relative POSIX path.
   * Returns `undefined` when the directory is the workspace root itself (so JSON stays concise).
   */
  toSessionDirectoryPath(uri: vscode.Uri): string | undefined {
    const root = this.getWorkspaceRoot();
    if (!root) {
      return uri.scheme === 'file' ? uri.fsPath : undefined;
    }

    const relative = path.relative(root.fsPath, uri.fsPath);
    if (!relative || relative === '.') {
      return undefined;
    }
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      return uri.fsPath;
    }
    return relative.split(path.sep).join('/');
  }

  /**
   * Resolves a stored command `cwd` back to an absolute filesystem path.
   */
  resolveDirectoryPath(cwd?: string): string {
    const root = this.getWorkspaceRoot();
    if (!cwd) {
      return root?.fsPath ?? process.cwd();
    }
    if (path.isAbsolute(cwd)) {
      return cwd;
    }
    if (!root) {
      return path.resolve(cwd);
    }
    return path.resolve(root.fsPath, cwd);
  }

  static isIgnoredPath(posixPath: string): boolean {
    return isIgnoredStepCastPath(posixPath);
  }

  /**
   * Scans the current workspace root in parallel and returns sorted workspace-relative
   * POSIX lists of all non-ignored files and directories for clean-room reset baselines.
   */
  async scanWorkspaceSnapshot(): Promise<{ files: string[]; dirs: string[] }> {
    const root = this.getWorkspaceRoot();
    if (!root) {
      return { files: [], dirs: [] };
    }

    const files: string[] = [];
    const dirs: string[] = [];

    const walk = async (dirUri: vscode.Uri, relPrefix: string): Promise<void> => {
      let entries: [string, vscode.FileType][];
      try {
        entries = await vscode.workspace.fs.readDirectory(dirUri);
      } catch {
        return;
      }

      const subTasks: Promise<void>[] = [];
      for (const [name, fileType] of entries) {
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        if (isIgnoredStepCastPath(relPath)) {
          continue;
        }
        if ((fileType & vscode.FileType.Directory) !== 0) {
          dirs.push(relPath);
          subTasks.push(walk(vscode.Uri.joinPath(dirUri, name), relPath));
        } else if ((fileType & vscode.FileType.File) !== 0) {
          files.push(relPath);
        }
      }
      if (subTasks.length > 0) {
        await Promise.all(subTasks);
      }
    };

    await walk(root, '');
    files.sort();
    dirs.sort();
    return { files, dirs };
  }

  async listSessions(): Promise<StepCastSession[]> {
    const dir = this.getSessionDirUri();
    if (!dir) {
      const stored = this.context.globalState.get<Record<string, unknown>>(GLOBAL_STATE_KEY, {});
      const sessions: StepCastSession[] = [];
      for (const value of Object.values(stored)) {
        const parsed = normalizeSession(value);
        if (parsed) {
          sessions.push(parsed);
        }
      }
      return sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    try {
      const entries = await vscode.workspace.fs.readDirectory(dir);
      const sessions: StepCastSession[] = [];
      for (const [fileName, fileType] of entries) {
        if ((fileType & vscode.FileType.File) === 0 || !fileName.endsWith('.json')) {
          continue;
        }
        try {
          const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, fileName));
          const parsed = normalizeSession(JSON.parse(decoder.decode(bytes)));
          if (parsed) {
            sessions.push(parsed);
          }
        } catch {
          // Skip malformed session files gracefully.
        }
      }
      return sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } catch {
      return [];
    }
  }

  async loadSession(name: string): Promise<StepCastSession | undefined> {
    const fileUri = this.getSessionFileUri(name);
    if (!fileUri) {
      const stored = this.context.globalState.get<Record<string, unknown>>(GLOBAL_STATE_KEY, {});
      const safeName = sanitizeSessionName(name);
      return normalizeSession(stored[safeName] ?? stored[name]) ?? undefined;
    }

    try {
      const bytes = await vscode.workspace.fs.readFile(fileUri);
      return normalizeSession(JSON.parse(decoder.decode(bytes))) ?? undefined;
    } catch {
      return undefined;
    }
  }

  async saveSession(session: StepCastSession): Promise<void> {
    const safeName = sanitizeSessionName(session.name);
    if (!safeName) {
      throw new Error('Invalid session name.');
    }
    session.name = safeName;

    const dir = this.getSessionDirUri();
    if (!dir) {
      const stored = {
        ...this.context.globalState.get<Record<string, StepCastSession>>(GLOBAL_STATE_KEY, {}),
      };
      stored[safeName] = session;
      await this.context.globalState.update(GLOBAL_STATE_KEY, stored);
      return;
    }

    await vscode.workspace.fs.createDirectory(dir);
    const fileUri = vscode.Uri.joinPath(dir, `${safeName}.json`);
    const formatted = `${JSON.stringify(session, null, 2)}\n`;
    await vscode.workspace.fs.writeFile(fileUri, encoder.encode(formatted));
  }

  async deleteSession(name: string): Promise<void> {
    const safeName = sanitizeSessionName(name);
    const fileUri = this.getSessionFileUri(safeName);
    if (!fileUri) {
      const stored = {
        ...this.context.globalState.get<Record<string, StepCastSession>>(GLOBAL_STATE_KEY, {}),
      };
      delete stored[safeName];
      delete stored[name];
      await this.context.globalState.update(GLOBAL_STATE_KEY, stored);
      return;
    }

    try {
      await vscode.workspace.fs.delete(fileUri, { useTrash: false });
    } catch {
      // Ignore missing file errors.
    }
  }

  getLastSessionName(): string | undefined {
    const state = this.getWorkspaceRoot() ? this.context.workspaceState : this.context.globalState;
    return state.get<string>(LAST_SESSION_KEY);
  }

  async setLastSessionName(name: string | undefined): Promise<void> {
    const state = this.getWorkspaceRoot() ? this.context.workspaceState : this.context.globalState;
    await state.update(LAST_SESSION_KEY, name);
  }
}
