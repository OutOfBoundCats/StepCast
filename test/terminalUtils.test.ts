import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ANSI_CMD_HIGHLIGHT,
  ANSI_RESET,
  buildHighlightRedrawSequence,
  buildPrompt,
  formatCommandLabel,
  normalizeTerminalOutput,
} from '../src/terminalUtils.ts';

test('formatCommandLabel formats short and long commands cleanly', () => {
  assert.equal(formatCommandLabel('javac Main.java && java Main'), 'Run: javac Main.java && java Main');
  assert.equal(formatCommandLabel('  echo   hello\nworld  '), 'Run: echo hello world');
  const long = formatCommandLabel('javac -Xlint:all Main.java && java -Xmx512m Main arg1 arg2', 20);
  assert.equal(long, 'Run: javac -Xlint:all Ma…');
});

test('normalizeTerminalOutput converts LF to CRLF without doubling existing CRLF', () => {
  assert.equal(normalizeTerminalOutput('line1\nline2\n'), 'line1\r\nline2\r\n');
  assert.equal(normalizeTerminalOutput('line1\r\nline2\n'), 'line1\r\nline2\r\n');
});

test('buildPrompt extracts basename and computes accurate visible width', () => {
  const prompt = buildPrompt('/home/raj/Projects/test/');
  assert.ok(prompt.ansi.includes('test'));
  assert.equal(prompt.visibleLength, '➜ test '.length);

  const custom = buildPrompt('/home/raj/Projects/test', 'project $ ');
  assert.equal(custom.ansi, 'project $ ');
  assert.equal(custom.visibleLength, 'project $ '.length);

  const withCwd = buildPrompt('/home/raj/Projects/test/api', '➜ {cwd} ', 'packages/api');
  assert.ok(withCwd.ansi.includes('packages/api'));
  assert.equal(withCwd.visibleLength, '➜ packages/api '.length);
});

test('buildHighlightRedrawSequence highlights single-line command in place', () => {
  const prompt = buildPrompt('/home/raj/Projects/test');
  const seq = buildHighlightRedrawSequence(
    prompt.ansi,
    prompt.visibleLength,
    'javac Main.java',
    80
  );
  assert.ok(seq.startsWith('\r\x1b[0J'));
  assert.ok(seq.includes(`${ANSI_CMD_HIGHLIGHT} javac Main.java ${ANSI_RESET}`));
});

test('buildHighlightRedrawSequence moves cursor up for wrapped commands', () => {
  const prompt = buildPrompt('/home/raj/Projects/test');
  const longCmd = 'a'.repeat(50);
  const seq = buildHighlightRedrawSequence(prompt.ansi, prompt.visibleLength, longCmd, 30);
  // visibleLength (7) + 50 = 57 chars on 30-col terminal => wraps 1 extra row
  assert.ok(seq.startsWith('\x1b[1A\r\x1b[0J'));
  assert.ok(seq.includes(`${ANSI_CMD_HIGHLIGHT} ${longCmd} ${ANSI_RESET}`));
});
