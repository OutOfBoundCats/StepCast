import assert from 'node:assert/strict';
import test from 'node:test';
import type { StepCastSession, StepCastStep } from '../src/types.ts';
import {
  computeCleanRoomPlan,
  isAlwaysProtectedPath,
  matchesAnyGlob,
  reconstructWorkspaceAtStep,
  shouldOpenCreatedFile,
} from '../src/workspaceCleaner.ts';

function makeStep(overrides: Partial<StepCastStep>): StepCastStep {
  return {
    id: 'step-1',
    action: 'edit',
    label: 'Step',
    filePath: 'src/app.ts',
    content: '',
    cursor: { line: 0, character: 0 },
    scrollLine: 0,
    ...overrides,
  };
}

test('isAlwaysProtectedPath protects .git, node_modules, and .vscode/stepcast', () => {
  assert.equal(isAlwaysProtectedPath('.git/config'), true);
  assert.equal(isAlwaysProtectedPath('node_modules/diff/index.js'), true);
  assert.equal(isAlwaysProtectedPath('.vscode/stepcast/demo.json'), true);
  assert.equal(isAlwaysProtectedPath('.vscode'), true);
  assert.equal(isAlwaysProtectedPath('src/index.ts'), false);
});

test('matchesAnyGlob matches filename and path globs accurately', () => {
  assert.equal(matchesAnyGlob('.env', ['.env', '.env.*', '*.vsix']), true);
  assert.equal(matchesAnyGlob('.env.local', ['.env', '.env.*', '*.vsix']), true);
  assert.equal(matchesAnyGlob('build/stepcast-0.2.0.vsix', ['*.vsix']), true);
  assert.equal(matchesAnyGlob('dist/bundle.js', ['dist/**']), true);
  assert.equal(matchesAnyGlob('src/app.ts', ['.env', '*.vsix']), false);
});

test('computeCleanRoomPlan removes created files, untracked files, and empty new folders while keeping baseline & excluded files', () => {
  const session: StepCastSession = {
    name: 'demo',
    createdAt: '2026-01-01T00:00:00Z',
    initialStates: {
      'src/index.ts': 'console.log("init");\n',
      'src/services/auth.ts': null,
    },
    baselineFiles: ['package.json', 'src/index.ts'],
    baselineDirs: ['src'],
    steps: [
      makeStep({ id: 'step-1', action: 'createFolder', filePath: 'src/empty-dir' }),
      makeStep({ id: 'step-2', action: 'createFile', filePath: 'src/services/auth.ts' }),
    ],
  };

  const plan = computeCleanRoomPlan({
    session,
    currentFiles: [
      'package.json',
      'src/index.ts',
      'src/services/auth.ts',
      'dist/output.js',
      '.env',
      'Main.class',
    ],
    currentDirs: ['src', 'src/services', 'src/empty-dir', 'dist'],
    cleanUntracked: true,
    excludeGlobs: ['.env'],
  });

  // Deletes session-created file + untracked build outputs, keeps baseline and .env
  assert.deepEqual(plan.filesToDelete, ['Main.class', 'dist/output.js', 'src/services/auth.ts']);
  // Prunes newly created dirs deepest-first, never pruning baseline `src`
  assert.deepEqual(plan.dirsToPrune, ['src/empty-dir', 'src/services', 'dist']);
});

test('computeCleanRoomPlan keeps untracked files when cleanUntracked is false', () => {
  const session: StepCastSession = {
    name: 'demo',
    createdAt: '2026-01-01T00:00:00Z',
    initialStates: {
      'src/new.ts': null,
    },
    baselineFiles: ['src/keep.ts'],
    baselineDirs: ['src'],
    steps: [],
  };

  const plan = computeCleanRoomPlan({
    session,
    currentFiles: ['src/keep.ts', 'src/new.ts', 'scratch.txt'],
    currentDirs: ['src'],
    cleanUntracked: false,
    excludeGlobs: [],
  });

  assert.deepEqual(plan.filesToDelete, ['src/new.ts']);
});

test('shouldOpenCreatedFile implements smart lookahead, always, and never policies', () => {
  const steps: StepCastStep[] = [
    makeStep({ id: 's1', action: 'createFile', filePath: 'src/a.ts', content: '' }),
    makeStep({ id: 's2', action: 'createFile', filePath: 'src/b.ts', content: '' }),
    makeStep({ id: 's3', action: 'edit', filePath: 'src/b.ts', content: 'export const b = 1;' }),
    makeStep({ id: 's4', action: 'createFile', filePath: 'src/c.ts', content: 'export const c = 2;' }),
    makeStep({ id: 's5', action: 'createFile', filePath: 'src/d.ts', content: '' }),
    makeStep({ id: 's6', action: 'spotlight', filePath: 'src/d.ts', highlightRange: { startLine: 0, endLine: 0 } }),
  ];

  // s1 is followed by creating s2 (different file) -> smart does NOT open s1
  assert.equal(shouldOpenCreatedFile(steps, 0, 'smart'), false);
  assert.equal(shouldOpenCreatedFile(steps, 0, 'always'), true);
  assert.equal(shouldOpenCreatedFile(steps, 0, 'never'), false);

  // s2 is followed by editing s2 -> smart DOES open s2
  assert.equal(shouldOpenCreatedFile(steps, 1, 'smart'), true);
  assert.equal(shouldOpenCreatedFile(steps, 1, 'never'), false);

  // s4 carries non-empty content -> always opens even under smart or never
  assert.equal(shouldOpenCreatedFile(steps, 3, 'smart'), true);
  assert.equal(shouldOpenCreatedFile(steps, 3, 'never'), true);

  // s5 is followed by spotlight on s5 -> smart DOES open s5
  assert.equal(shouldOpenCreatedFile(steps, 4, 'smart'), true);
});

test('reconstructWorkspaceAtStep accurately replays create, edit, rename, and delete', () => {
  const session: StepCastSession = {
    name: 'lifecycle',
    createdAt: '2026-01-01T00:00:00Z',
    initialStates: {
      'a.ts': 'v0',
      'b.ts': null,
      'c.ts': null,
    },
    steps: [
      makeStep({ id: 's1', action: 'createFile', filePath: 'b.ts', content: '' }),
      makeStep({ id: 's2', action: 'edit', filePath: 'b.ts', content: 'hello' }),
      makeStep({ id: 's3', action: 'renameFile', oldFilePath: 'b.ts', filePath: 'c.ts', content: 'hello' }),
      makeStep({ id: 's4', action: 'deleteFile', filePath: 'a.ts' }),
    ],
  };

  const atStart = reconstructWorkspaceAtStep(session, -1);
  assert.deepEqual([...atStart.files.keys()], ['a.ts']);
  assert.equal(atStart.files.get('a.ts')?.content, 'v0');

  const atRename = reconstructWorkspaceAtStep(session, 2);
  assert.equal(atRename.files.has('b.ts'), false);
  assert.equal(atRename.files.get('c.ts')?.content, 'hello');
  assert.equal(atRename.files.get('a.ts')?.content, 'v0');

  const atDelete = reconstructWorkspaceAtStep(session, 3);
  assert.equal(atDelete.files.has('a.ts'), false);
  assert.equal(atDelete.files.get('c.ts')?.content, 'hello');
});
