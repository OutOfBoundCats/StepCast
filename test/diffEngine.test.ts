import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyDiffPlan,
  chooseBurstSize,
  computeChangedLines,
  computeDiffPlan,
  normalizeLineEndings,
  splitTypingChunks,
} from '../src/diffEngine.ts';

test('computeDiffPlan + applyDiffPlan handles insertions, deletions, and inline edits', () => {
  const cases: Array<[string, string]> = [
    ['', 'const x = 1;\n'],
    ['const x = 1;\n', ''],
    [
      'function greet() {\n  console.log("hi");\n}\n',
      'function greet(name: string) {\n  console.log(`hi ${name}`);\n}\n',
    ],
    [
      'line1\nline2\nline3\n',
      'line1\ninserted\nline2\nline4\n',
    ],
    [
      'a\r\nb\r\n',
      'a\r\nmiddle\r\nb\r\n',
    ],
    [
      'const emoji = "a";',
      'const emoji = "🚀✨";',
    ],
  ];

  for (const [oldText, newText] of cases) {
    const plan = computeDiffPlan(oldText, newText);
    assert.equal(applyDiffPlan(oldText, plan), newText);
  }
});

test('computeDiffPlan returns hasChanges=false for identical content', () => {
  const plan = computeDiffPlan('hello\nworld', 'hello\nworld');
  assert.equal(plan.hasChanges, false);
  assert.equal(plan.deletions.length, 0);
  assert.equal(plan.insertions.length, 0);
});

test('computeChangedLines identifies only added/modified lines', () => {
  const oldText = 'const a = 1;\nconst b = 2;';
  const newText = 'const a = 1;\nconst b = 2;\nconst c = 3;';
  const changed = computeChangedLines(oldText, newText);
  assert.deepEqual([...changed], [2]);
});

test('computeChangedLines marks modified middle line accurately', () => {
  const oldText = 'a\nb\nc\nd\n';
  const newText = 'a\nb_updated\nc\nd\n';
  const changed = computeChangedLines(oldText, newText);
  assert.deepEqual([...changed], [1]);
});

test('splitTypingChunks preserves CRLF and surrogate pairs', () => {
  assert.deepEqual(splitTypingChunks('a\r\nb', 1), ['a', '\r\n', 'b']);
  assert.deepEqual(splitTypingChunks('hi🚀!', 1), ['h', 'i', '🚀', '!']);
  assert.deepEqual(splitTypingChunks('abcdef', 2), ['ab', 'cd', 'ef']);
  assert.deepEqual(splitTypingChunks('a\r\n🚀b', 2), ['a\r\n', '🚀b']);
});

test('chooseBurstSize scales with insertion size', () => {
  assert.equal(chooseBurstSize(50), 1);
  assert.equal(chooseBurstSize(200), 2);
  assert.equal(chooseBurstSize(600), 3);
});

test('normalizeLineEndings converts cleanly between LF and CRLF', () => {
  assert.equal(normalizeLineEndings('a\r\nb\rc\n', '\n'), 'a\nb\nc\n');
  assert.equal(normalizeLineEndings('a\nb\n', '\r\n'), 'a\r\nb\r\n');
});
