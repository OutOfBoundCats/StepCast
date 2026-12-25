import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { importSessionFromGit, parseGitNameStatus } from '../src/gitImporter.ts';

test('parseGitNameStatus parses added, modified, renamed, copied, and deleted files', () => {
  const sample = [
    'A\tsrc/api.ts',
    'M\tsrc/index.ts',
    'R100\tsrc/old.ts\tsrc/new.ts',
    'D\tsrc/obsolete.ts',
    'C095\tsrc/a.ts\tsrc/a-copy.ts',
  ].join('\n');

  assert.deepEqual(parseGitNameStatus(sample), [
    { status: 'A', filePath: 'src/api.ts' },
    { status: 'M', filePath: 'src/index.ts' },
    { status: 'R', oldFilePath: 'src/old.ts', filePath: 'src/new.ts' },
    { status: 'D', filePath: 'src/obsolete.ts' },
    { status: 'A', filePath: 'src/a-copy.ts' },
  ]);
});

test('importSessionFromGit builds initialStates, baselineFiles, and replayable steps from a Git repo', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'stepcast-git-test-'));
  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
      encoding: 'utf-8',
    }).trim();

  try {
    git(['init']);
    writeFileSync(path.join(dir, 'index.js'), 'console.log("starter");\n');
    git(['add', '.']);
    git(['commit', '-m', 'Initial starter']);

    // Commit 1: add helper.js
    writeFileSync(path.join(dir, 'helper.js'), 'export const greet = () => "hi";\n');
    git(['add', '.']);
    git(['commit', '-m', 'Add helper module']);
    const c1 = git(['rev-parse', 'HEAD']);

    // Commit 2: update index.js
    writeFileSync(
      path.join(dir, 'index.js'),
      'import { greet } from "./helper.js";\nconsole.log(greet());\n'
    );
    git(['add', '.']);
    git(['commit', '-m', 'Wire helper in index']);
    const c2 = git(['rev-parse', 'HEAD']);

    const session = await importSessionFromGit({
      cwd: dir,
      sessionName: 'git-demo',
      fromCommit: c1,
      toCommit: c2,
      markCommitsAsChapters: true,
    });

    assert.equal(session.name, 'git-demo');
    assert.deepEqual(session.baselineFiles, ['index.js']);
    assert.equal(session.initialStates['index.js'], 'console.log("starter");\n');
    assert.equal(session.initialStates['helper.js'], null);

    // Expect: createFile helper.js (chapter 1), edit helper.js, edit index.js (chapter 2)
    assert.equal(session.steps.length, 3);
    assert.equal(session.steps[0].action, 'createFile');
    assert.equal(session.steps[0].filePath, 'helper.js');
    assert.equal(session.steps[0].chapterTitle, 'Add helper module');

    assert.equal(session.steps[1].action, 'edit');
    assert.equal(session.steps[1].filePath, 'helper.js');
    assert.equal(session.steps[1].content, 'export const greet = () => "hi";\n');

    assert.equal(session.steps[2].action, 'edit');
    assert.equal(session.steps[2].filePath, 'index.js');
    assert.equal(session.steps[2].chapterTitle, 'Wire helper in index');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
