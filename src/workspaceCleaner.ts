import type {
  CursorPosition,
  OpenCreatedFilePolicy,
  StepCastSession,
  StepCastStep,
} from './types';

const ALWAYS_IGNORED_SEGMENTS = new Set(['.git', 'node_modules']);

/**
 * Checks whether a workspace-relative POSIX path is ignored by StepCast
 * (`.git`, `node_modules`, `.vscode/stepcast`).
 */
export function isIgnoredStepCastPath(posixPath: string): boolean {
  const normalized = posixPath.replace(/^\/+|\/+$/g, '');
  if (!normalized) {
    return true;
  }
  if (
    normalized === '.vscode/stepcast' ||
    normalized.startsWith('.vscode/stepcast/')
  ) {
    return true;
  }
  for (const seg of normalized.split('/')) {
    if (ALWAYS_IGNORED_SEGMENTS.has(seg)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a path is always protected from clean-room deletion
 * (everything in `isIgnoredStepCastPath` plus the `.vscode` folder itself).
 */
export function isAlwaysProtectedPath(posixPath: string): boolean {
  const normalized = posixPath.replace(/^\/+|\/+$/g, '');
  return normalized === '.vscode' || isIgnoredStepCastPath(normalized);
}

interface CompiledGlob {
  re: RegExp;
  matchBasename: boolean;
}

/**
 * Converts a simple glob pattern (`*`, `**`, `?`) into a RegExp.
 * Patterns without `/` match either the full path or the basename (like `.gitignore`).
 */
export function globToRegExp(glob: string): RegExp {
  const trimmed = glob.trim().replace(/^\/+/, '');
  let regexStr = '';
  for (let i = 0; i < trimmed.length; ) {
    const ch = trimmed[i];
    if (ch === '*') {
      if (trimmed[i + 1] === '*') {
        if (trimmed[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regexStr += `\\${ch}`;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }
  return new RegExp(`^${regexStr}$`);
}

function compileGlobs(globs: readonly string[]): CompiledGlob[] {
  const compiled: CompiledGlob[] = [];
  for (const rawGlob of globs) {
    const glob = rawGlob.trim();
    if (glob) {
      compiled.push({ re: globToRegExp(glob), matchBasename: !glob.includes('/') });
    }
  }
  return compiled;
}

function matchesCompiledGlobs(posixPath: string, compiled: readonly CompiledGlob[]): boolean {
  if (compiled.length === 0) {
    return false;
  }
  const normalized = posixPath.replace(/^\/+|\/+$/g, '');
  const slashIdx = normalized.lastIndexOf('/');
  const baseName = slashIdx === -1 ? normalized : normalized.slice(slashIdx + 1);

  for (const { re, matchBasename } of compiled) {
    if (re.test(normalized) || (matchBasename && re.test(baseName))) {
      return true;
    }
  }
  return false;
}

export function matchesAnyGlob(posixPath: string, globs: readonly string[]): boolean {
  return matchesCompiledGlobs(posixPath, compileGlobs(globs));
}

function addAncestorDirs(posixPath: string, target: Set<string>, includeSelf = false): void {
  let idx = posixPath.indexOf('/');
  while (idx !== -1) {
    target.add(posixPath.slice(0, idx));
    idx = posixPath.indexOf('/', idx + 1);
  }
  if (includeSelf && posixPath) {
    target.add(posixPath);
  }
}

export interface CleanRoomPlan {
  /** Workspace-relative POSIX file paths that should be deleted on reset. */
  filesToDelete: string[];
  /**
   * Workspace-relative POSIX directory paths safe to delete when empty,
   * ordered deepest-first so nested newly created folders collapse cleanly.
   */
  dirsToPrune: string[];
}

export interface CleanRoomInput {
  session: StepCastSession;
  currentFiles: readonly string[];
  currentDirs: readonly string[];
  cleanUntracked: boolean;
  excludeGlobs: readonly string[];
}

/**
 * Computes which files and directories should be removed during a clean-room reset.
 */
export function computeCleanRoomPlan(input: CleanRoomInput): CleanRoomPlan {
  const { session, currentFiles, currentDirs, cleanUntracked, excludeGlobs } = input;
  const compiledGlobs = compileGlobs(excludeGlobs);

  const filesToDeleteSet = new Set<string>();
  const keptFiles = new Set<string>();

  const baselineFileSet = session.baselineFiles ? new Set(session.baselineFiles) : undefined;
  const baselineDirSet = session.baselineDirs ? new Set(session.baselineDirs) : undefined;

  for (const [filePath, initialContent] of Object.entries(session.initialStates)) {
    if (initialContent === null && !isAlwaysProtectedPath(filePath)) {
      filesToDeleteSet.add(filePath);
    } else if (typeof initialContent === 'string') {
      keptFiles.add(filePath);
    }
  }

  for (const filePath of currentFiles) {
    if (filesToDeleteSet.has(filePath)) {
      continue;
    }
    if (
      isAlwaysProtectedPath(filePath) ||
      typeof session.initialStates[filePath] === 'string'
    ) {
      keptFiles.add(filePath);
      continue;
    }

    if (
      cleanUntracked &&
      baselineFileSet !== undefined &&
      !baselineFileSet.has(filePath) &&
      !matchesCompiledGlobs(filePath, compiledGlobs)
    ) {
      filesToDeleteSet.add(filePath);
    } else {
      keptFiles.add(filePath);
    }
  }

  const ancestorOfKept = new Set<string>();
  for (const filePath of keptFiles) {
    addAncestorDirs(filePath, ancestorOfKept);
  }

  const candidateDirs = new Set<string>();
  for (const delFile of filesToDeleteSet) {
    addAncestorDirs(delFile, candidateDirs);
  }
  for (const step of session.steps) {
    if (step.action === 'createFolder' && step.filePath) {
      addAncestorDirs(step.filePath, candidateDirs, true);
    }
  }
  if (cleanUntracked && baselineDirSet !== undefined) {
    for (const dir of currentDirs) {
      if (!baselineDirSet.has(dir)) {
        candidateDirs.add(dir);
      }
    }
  }

  const dirsToPrune: string[] = [];
  for (const dir of candidateDirs) {
    if (
      !isAlwaysProtectedPath(dir) &&
      !baselineDirSet?.has(dir) &&
      !ancestorOfKept.has(dir) &&
      !matchesCompiledGlobs(dir, compiledGlobs)
    ) {
      dirsToPrune.push(dir);
    }
  }

  // Deepest directories first so children are removed before parents.
  dirsToPrune.sort((a, b) => {
    const depthDiff = b.split('/').length - a.split('/').length;
    return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
  });

  return {
    filesToDelete: Array.from(filesToDeleteSet).sort(),
    dirsToPrune,
  };
}

/**
 * Decides whether a `createFile` step should automatically open its editor tab
 * after revealing and highlighting it in Explorer.
 */
export function shouldOpenCreatedFile(
  steps: readonly StepCastStep[],
  currentIndex: number,
  policy: OpenCreatedFilePolicy
): boolean {
  const step = steps[currentIndex];
  if (!step || step.action !== 'createFile') {
    return false;
  }
  if (step.content.length > 0 || policy === 'always') {
    return true;
  }
  if (policy === 'never') {
    return false;
  }
  const nextStep = steps[currentIndex + 1];
  return (
    nextStep !== undefined &&
    nextStep.filePath === step.filePath &&
    (nextStep.action === 'edit' || nextStep.action === 'spotlight')
  );
}

export interface ReconstructedFileEntry {
  content: string;
  cursor: CursorPosition;
  scrollLine: number;
}

export interface ReconstructedWorkspace {
  files: Map<string, ReconstructedFileEntry>;
  folders: Set<string>;
}

/**
 * Reconstructs expected workspace state of all session-tracked files and folders
 * at `targetStepIndex` (`-1` means initial state before step 1).
 */
export function reconstructWorkspaceAtStep(
  session: StepCastSession,
  targetStepIndex: number
): ReconstructedWorkspace {
  const files = new Map<string, ReconstructedFileEntry>();
  const folders = new Set<string>();

  for (const [filePath, initialContent] of Object.entries(session.initialStates)) {
    if (typeof initialContent === 'string') {
      files.set(filePath, {
        content: initialContent,
        cursor: { line: 0, character: 0 },
        scrollLine: 0,
      });
    }
  }

  const maxIndex = Math.min(targetStepIndex, session.steps.length - 1);
  for (let i = 0; i <= maxIndex; i++) {
    const step = session.steps[i];
    switch (step.action) {
      case 'createFile':
      case 'edit':
        files.set(step.filePath, {
          content: step.content,
          cursor: step.cursor,
          scrollLine: step.scrollLine,
        });
        break;
      case 'createFolder':
        if (step.filePath) {
          folders.add(step.filePath);
        }
        break;
      case 'renameFile':
        if (step.oldFilePath) {
          const prev = files.get(step.oldFilePath);
          files.delete(step.oldFilePath);
          files.set(step.filePath, {
            content: step.content || prev?.content || '',
            cursor: step.cursor,
            scrollLine: step.scrollLine,
          });
        }
        break;
      case 'deleteFile':
        files.delete(step.filePath);
        break;
      case 'spotlight':
      case 'runCommand':
      case 'closeTab':
        break;
    }
  }

  return { files, folders };
}
