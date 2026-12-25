import { execFile } from 'child_process';
import * as path from 'path';
import { promisify } from 'util';
import type { StepCastSession, StepCastStep } from './types';
import { isIgnoredStepCastPath } from './workspaceCleaner.ts';

const execFileAsync = promisify(execFile);

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  subject: string;
  date: string;
}

export interface GitDiffEntry {
  status: 'A' | 'M' | 'D' | 'R';
  filePath: string;
  oldFilePath?: string;
}

/**
 * Pure parser for newline-separated `git diff-tree --name-status` output.
 */
export function parseGitNameStatus(output: string): GitDiffEntry[] {
  const entries: GitDiffEntry[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const parts = line.split('\t');
    if (parts.length < 2) {
      continue;
    }
    const code = parts[0];
    if (code.startsWith('R') && parts.length >= 3) {
      entries.push({
        status: 'R',
        oldFilePath: parts[1].replace(/\\/g, '/'),
        filePath: parts[2].replace(/\\/g, '/'),
      });
    } else if (code === 'A' || code === 'M' || code === 'D') {
      entries.push({ status: code, filePath: parts[1].replace(/\\/g, '/') });
    } else if (code.startsWith('C') && parts.length >= 3) {
      entries.push({ status: 'A', filePath: parts[2].replace(/\\/g, '/') });
    }
  }
  return entries;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 25 * 1024 * 1024,
  });
  return stdout;
}

async function runGitOrNull(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await runGit(cwd, args);
  } catch {
    return null;
  }
}

export async function listRecentGitCommits(
  cwd: string,
  limit = 40
): Promise<GitCommitSummary[]> {
  const raw = await runGit(cwd, [
    'log',
    '-n',
    String(limit),
    '--format=%H%x1f%h%x1f%s%x1f%cs',
  ]);
  const commits: GitCommitSummary[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const [hash, shortHash, subject = '', date = ''] = line.split('\x1f');
    if (hash && shortHash) {
      commits.push({ hash, shortHash, subject, date });
    }
  }
  return commits;
}

function looksBinary(text: string): boolean {
  return text.includes('\u0000');
}

export interface GitImportOptions {
  cwd: string;
  sessionName: string;
  fromCommit: string;
  toCommit: string;
  markCommitsAsChapters: boolean;
}

/**
 * Imports a chronological range of Git commits into a ready-to-replay StepCastSession.
 * Captures the parent tree of `fromCommit` as `initialStates` + `baselineFiles`.
 */
export async function importSessionFromGit(
  options: GitImportOptions
): Promise<StepCastSession> {
  const { cwd, sessionName, fromCommit, toCommit, markCommitsAsChapters } = options;

  const parentHash = (await runGitOrNull(cwd, ['rev-parse', '--verify', `${fromCommit}^`]))?.trim();
  const revRange = parentHash ? `${parentHash}..${toCommit}` : toCommit;

  const [logRaw, treeFilesRaw] = await Promise.all([
    runGit(cwd, ['log', '--reverse', '--format=%H%x1f%s', revRange]),
    parentHash ? runGitOrNull(cwd, ['ls-tree', '-r', '--name-only', parentHash]) : Promise.resolve(null),
  ]);

  const commits: Array<{ hash: string; subject: string }> = [];
  for (const line of logRaw.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const [hash, subject = ''] = line.split('\x1f');
    if (hash) {
      commits.push({ hash, subject: subject.trim() });
    }
  }
  if (commits.length === 0) {
    throw new Error('No commits found in the selected range.');
  }

  const initialStates: Record<string, string | null> = {};
  const baselineFiles: string[] = [];
  const baselineDirSet = new Set<string>();

  if (treeFilesRaw) {
    for (const line of treeFilesRaw.split(/\r?\n/)) {
      const filePath = line.trim().replace(/\\/g, '/');
      if (!filePath || isIgnoredStepCastPath(filePath)) {
        continue;
      }
      baselineFiles.push(filePath);
      let idx = filePath.indexOf('/');
      while (idx !== -1) {
        baselineDirSet.add(filePath.slice(0, idx));
        idx = filePath.indexOf('/', idx + 1);
      }
    }
  }

  const initialPending = new Map<string, Promise<void>>();
  const ensureInitialState = (filePath: string): Promise<void> => {
    if (filePath in initialStates) {
      return Promise.resolve();
    }
    const existing = initialPending.get(filePath);
    if (existing) {
      return existing;
    }
    const task = (async () => {
      if (!parentHash) {
        initialStates[filePath] = null;
        return;
      }
      const content = await runGitOrNull(cwd, ['show', `${parentHash}:${filePath}`]);
      if (content === null) {
        initialStates[filePath] = null;
      } else if (!looksBinary(content)) {
        initialStates[filePath] = content;
      }
    })();
    initialPending.set(filePath, task);
    return task;
  };

  // Fetch diff-tree for every commit concurrently, preserving chronological order.
  const commitDiffs = await Promise.all(
    commits.map(async (commit) => {
      const diffRaw = await runGit(cwd, [
        'diff-tree',
        '--no-commit-id',
        '--name-status',
        '-r',
        '-M',
        '--root',
        commit.hash,
      ]);
      return {
        commit,
        entries: parseGitNameStatus(diffRaw).filter(
          (e) =>
            !isIgnoredStepCastPath(e.filePath) &&
            (!e.oldFilePath || !isIgnoredStepCastPath(e.oldFilePath))
        ),
      };
    })
  );

  const steps: StepCastStep[] = [];
  let stepCounter = 0;
  const nextId = () => `step-${++stepCounter}`;

  for (const { commit, entries } of commitDiffs) {
    // Load commit file blobs + initial states concurrently for all entries in this commit.
    const resolvedEntries = await Promise.all(
      entries.map(async (entry) => {
        const initTasks: Promise<void>[] = [ensureInitialState(entry.filePath)];
        if (entry.oldFilePath) {
          initTasks.push(ensureInitialState(entry.oldFilePath));
        }
        const contentPromise =
          entry.status === 'D'
            ? Promise.resolve<string | null>('')
            : runGitOrNull(cwd, ['show', `${commit.hash}:${entry.filePath}`]);
        const [content] = await Promise.all([contentPromise, ...initTasks]);
        return { entry, content };
      })
    );

    let chapterApplied = false;
    const consumeChapter = (): { chapterTitle?: string } => {
      if (markCommitsAsChapters && !chapterApplied && commit.subject) {
        chapterApplied = true;
        return { chapterTitle: commit.subject };
      }
      return {};
    };

    for (const { entry, content } of resolvedEntries) {
      if (content === null || looksBinary(content)) {
        continue;
      }
      const baseName = path.posix.basename(entry.filePath);

      if (entry.status === 'A') {
        steps.push({
          id: nextId(),
          action: 'createFile',
          label: `Create ${baseName}`,
          filePath: entry.filePath,
          content: '',
          cursor: { line: 0, character: 0 },
          scrollLine: 0,
          ...consumeChapter(),
        });
        if (content.length > 0) {
          steps.push({
            id: nextId(),
            action: 'edit',
            label: commit.subject ? `${baseName}: ${commit.subject}` : `Write ${baseName}`,
            filePath: entry.filePath,
            content,
            cursor: { line: 0, character: 0 },
            scrollLine: 0,
          });
        }
      } else if (entry.status === 'M') {
        steps.push({
          id: nextId(),
          action: 'edit',
          label: commit.subject ? `${baseName}: ${commit.subject}` : `Edit ${baseName}`,
          filePath: entry.filePath,
          content,
          cursor: { line: 0, character: 0 },
          scrollLine: 0,
          ...consumeChapter(),
        });
      } else if (entry.status === 'R' && entry.oldFilePath) {
        steps.push({
          id: nextId(),
          action: 'renameFile',
          label: `Rename ${path.posix.basename(entry.oldFilePath)} → ${baseName}`,
          oldFilePath: entry.oldFilePath,
          filePath: entry.filePath,
          content,
          cursor: { line: 0, character: 0 },
          scrollLine: 0,
          ...consumeChapter(),
        });
      } else if (entry.status === 'D') {
        steps.push({
          id: nextId(),
          action: 'deleteFile',
          label: `Delete ${baseName}`,
          filePath: entry.filePath,
          content: '',
          cursor: { line: 0, character: 0 },
          scrollLine: 0,
          ...consumeChapter(),
        });
      }
    }
  }

  return {
    name: sessionName,
    createdAt: new Date().toISOString(),
    initialStates,
    baselineFiles: Array.from(new Set(baselineFiles)).sort(),
    baselineDirs: Array.from(baselineDirSet).sort(),
    steps,
  };
}
