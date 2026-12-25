import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyDiffPlan,
  chooseBurstSize,
  computeChangedLines,
  computeChunkDelayMs,
  computeDiffPlan,
  computeLineDelayMs,
  isWhitespaceOnlyPlan,
  normalizeLineEndings,
  recordTypedChunkLines,
  splitSmartTypingChunks,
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

test('isWhitespaceOnlyPlan detects pure-whitespace steps vs real code edits', () => {
  const oldBlank = 'public class Main {\n\n\n}\n';
  const newIndentedBlanks = 'public class Main {\n        \n        \n}\n';
  const planBlank = computeDiffPlan(oldBlank, newIndentedBlanks);
  assert.equal(isWhitespaceOnlyPlan(oldBlank, planBlank), true);

  const newWithCode = 'public class Main {\n    int x = 1;\n}\n';
  const planCode = computeDiffPlan(oldBlank, newWithCode);
  assert.equal(isWhitespaceOnlyPlan(oldBlank, planCode), false);
});

test('splitSmartTypingChunks makes blank lines and leading indentation instant while keeping exact text', () => {
  const sample = '        for (int i = 0; i < 3; i++) {\n\n            print(i);\n        }\n';
  const chunks = splitSmartTypingChunks(sample, 1);
  assert.equal(chunks.map((c) => c.text).join(''), sample);

  // Leading indentation is applied in one instant chunk.
  assert.deepEqual(chunks[0], { text: '        ', instant: true });
  // Pure blank line newline is instant; newline + indentation before code is grouped.
  const blankNewline = chunks.find((c) => c.text === '\n' && c.instant);
  assert.ok(blankNewline);
  const autoIndentJump = chunks.find((c) => c.text === '\n            ' && !c.instant);
  assert.ok(autoIndentJump);

  // Pure whitespace insertion becomes a single instant chunk.
  assert.deepEqual(splitSmartTypingChunks('        ', 1), [{ text: '        ', instant: true }]);
});

test('computeChunkDelayMs scales naturally for newlines, punctuation, and imports', () => {
  assert.equal(computeChunkDelayMs('a', 20, false), 20);
  // Deterministic midpoint random (0.5 -> jitter = 1.0)
  const mid = () => 0.5;
  assert.equal(computeChunkDelayMs('a', 20, true, 'const x = 1;', mid), 20);
  assert.equal(computeChunkDelayMs('\n  ', 20, true, '', mid), 44);
  assert.equal(computeChunkDelayMs(';', 20, true, 'const x = 1;', mid), 33);
  assert.equal(computeChunkDelayMs('x', 20, true, 'import fs from "fs";', mid), 11);
});

test('computeLineDelayMs honors configured lineDelayMs and falls back when 0', () => {
  const mid = () => 0.5;
  const low = () => 0;
  const high = () => 1;

  // Exact delay when naturalCadence is disabled
  assert.equal(computeLineDelayMs(250, 12, false, low), 250);
  // Natural cadence applies ±25% organic variance around lineDelayMs
  assert.equal(computeLineDelayMs(200, 12, true, mid), 200);
  assert.equal(computeLineDelayMs(200, 12, true, low), 150);
  assert.equal(computeLineDelayMs(200, 12, true, high), 250);
  // 0ms falls back to default newline delay derived from baseSpeedMs
  assert.equal(computeLineDelayMs(0, 20, false, mid), 20);
  assert.equal(computeLineDelayMs(0, 20, true, mid), 44);
});

function positionAtOffset(text: string, offset: number): { line: number; character: number } {
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < offset; i++) {
    if (text[i] === '\n') {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, character: offset - lineStart };
}

function simulateStepHighlightSnapshots(
  oldText: string,
  newText: string
): { snapshots: number[][]; finalWritten: number[]; expectedChanged: number[] } {
  const plan = computeDiffPlan(oldText, newText);
  let doc = '';
  let cursor = 0;
  for (const del of plan.deletions) {
    doc += oldText.slice(cursor, del.start);
    cursor = del.end;
  }
  doc += oldText.slice(cursor);

  const writtenLines = new Set<number>();
  const snapshots: number[][] = [];
  let insertedSoFar = 0;
  let lastSize = 0;

  for (const ins of plan.insertions) {
    const chunks = splitSmartTypingChunks(ins.text, 1);
    let liveOffset = ins.offset + insertedSoFar;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const insertPos = positionAtOffset(doc, liveOffset);
      doc = doc.slice(0, liveOffset) + chunk.text + doc.slice(liveOffset);
      liveOffset += chunk.text.length;
      insertedSoFar += chunk.text.length;
      const caretPos = positionAtOffset(doc, liveOffset);

      recordTypedChunkLines(
        writtenLines,
        insertPos.line,
        insertPos.character,
        caretPos.line,
        chunk,
        i === chunks.length - 1
      );

      if (!chunk.instant && writtenLines.size !== lastSize) {
        lastSize = writtenLines.size;
        snapshots.push([...writtenLines].sort((a, b) => a - b));
      }
    }
  }

  assert.equal(doc, newText);
  return {
    snapshots,
    finalWritten: [...writtenLines].sort((a, b) => a - b),
    expectedChanged: [...computeChangedLines(oldText, newText)].sort((a, b) => a - b),
  };
}

test('recordTypedChunkLines cumulatively highlights lines written so far in a multi-line section', () => {
  const oldText = [
    'public class Task {',
    '    private String title;',
    '}',
    '',
  ].join('\n');

  const newText = [
    'public class Task {',
    '    private String title;',
    '    public Task(String title) {',
    '        this.title = title;',
    '    }',
    '}',
    '',
  ].join('\n');

  const { snapshots, finalWritten, expectedChanged } = simulateStepHighlightSnapshots(
    oldText,
    newText
  );

  // Each newly typed line expands the highlight to cover all lines written so far in this step.
  assert.deepEqual(snapshots, [[2], [2, 3], [2, 3, 4]]);
  assert.deepEqual(finalWritten, expectedChanged);
});

test('recordTypedChunkLines handles blank lines inside a section, leading blanks, and multiple hunks', () => {
  const cases: Array<[string, string]> = [
    // Brand-new file with 4 lines
    ['', 'line0\nline1\nline2\nline3\n'],
    // Section with an interior blank line inserted before closing brace
    [
      'class A {\n}\n',
      'class A {\n    int x = 1;\n\n    int y = 2;\n}\n',
    ],
    // Leading blank line + multi-line section before closing brace
    [
      'class A {\n    int a = 0;\n}\n',
      'class A {\n    int a = 0;\n\n    void run() {\n        print(a);\n    }\n}\n',
    ],
    // Multiple sections edited in a single step (import at top + method at bottom)
    [
      'class A {\n    int a = 0;\n}\n',
      'import java.util.*;\n\nclass A {\n    int a = 0;\n    void run() {\n        System.out.println(a);\n    }\n}\n',
    ],
    // Trailing blank line inside inserted block
    [
      'class A {\n}\n',
      'class A {\n    int x = 1;\n\n}\n',
    ],
  ];

  for (const [oldText, newText] of cases) {
    const { finalWritten, expectedChanged } = simulateStepHighlightSnapshots(oldText, newText);
    assert.deepEqual(finalWritten, expectedChanged);
  }
});
