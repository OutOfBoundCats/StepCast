import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ChapterTracker,
  formatYouTubeTimestamp,
  generateYouTubeChaptersText,
} from '../src/chapters.ts';
import type { StepCastStep } from '../src/types.ts';

test('formatYouTubeTimestamp formats MM:SS and H:MM:SS cleanly', () => {
  assert.equal(formatYouTubeTimestamp(0), '00:00');
  assert.equal(formatYouTubeTimestamp(65_000), '01:05');
  assert.equal(formatYouTubeTimestamp(3_661_000), '1:01:01');
});

test('generateYouTubeChaptersText prepends 00:00 Intro when first chapter is later', () => {
  const out = generateYouTubeChaptersText([
    { stepId: 'step-2', title: 'Create API', elapsedMs: 84_000 },
    { stepId: 'step-5', title: 'Run Tests', elapsedMs: 190_000 },
  ]);
  assert.equal(out, '00:00 Intro\n01:24 Create API\n03:10 Run Tests');
});

test('generateYouTubeChaptersText does not duplicate Intro when first chapter is at 00:00', () => {
  const out = generateYouTubeChaptersText([
    { stepId: 'step-1', title: 'Project Overview', elapsedMs: 500 },
    { stepId: 'step-3', title: 'Auth Middleware', elapsedMs: 62_000 },
  ]);
  assert.equal(out, '00:00 Project Overview\n01:02 Auth Middleware');
});

test('ChapterTracker records live timestamps for chapter-marked steps', () => {
  const tracker = new ChapterTracker();
  tracker.startTake(1000);

  const step1: StepCastStep = {
    id: 'step-1',
    action: 'createFile',
    label: 'Create server.ts',
    filePath: 'server.ts',
    content: '',
    cursor: { line: 0, character: 0 },
    scrollLine: 0,
    chapterTitle: 'Create Server',
  };
  const step2: StepCastStep = {
    id: 'step-2',
    action: 'edit',
    label: 'Edit server.ts',
    filePath: 'server.ts',
    content: 'console.log(1);',
    cursor: { line: 0, character: 0 },
    scrollLine: 0,
  };
  const step3: StepCastStep = {
    id: 'step-3',
    action: 'runCommand',
    label: 'Run node',
    filePath: '',
    content: '',
    command: 'node server.ts',
    cursor: { line: 0, character: 0 },
    scrollLine: 0,
    chapterTitle: 'Run Demo',
  };

  tracker.recordStepReached(step1, 16_000);
  tracker.recordStepReached(step2, 40_000);
  tracker.recordStepReached(step3, 91_000);

  assert.equal(
    tracker.exportText(),
    '00:00 Intro\n00:15 Create Server\n01:30 Run Demo'
  );
});
