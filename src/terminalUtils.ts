import * as path from 'path';

export const ANSI_RESET = '\x1b[0m';
export const ANSI_PROMPT_ARROW = '\x1b[1;32m➜\x1b[0m';
export const ANSI_PROMPT_DIR = '\x1b[1;36m';
export const ANSI_CMD_HIGHLIGHT = '\x1b[1;30;103m';
export const ANSI_ERROR_BADGE = '\x1b[1;31m';
export const ANSI_WARN = '\x1b[33m';

/**
 * Formats a concise step label for a recorded terminal command.
 */
export function formatCommandLabel(command: string, maxLength = 44): string {
  const singleLine = command.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLength) {
    return `Run: ${singleLine}`;
  }
  return `Run: ${singleLine.slice(0, Math.max(1, maxLength - 1))}…`;
}

/**
 * Normalizes line endings for xterm.js Pseudoterminal output, which requires CRLF
 * so each line starts cleanly at column 0.
 */
export function normalizeTerminalOutput(chunk: string): string {
  return chunk.replace(/\r?\n/g, '\r\n');
}

/**
 * Builds the styled prompt prefix and returns both the ANSI string and its
 * visible character width (used for wrapped-line cursor calculations).
 */
export function buildPrompt(cwd: string): { ansi: string; visibleLength: number } {
  const normalized = cwd.replace(/[\\/]+$/, '');
  const dirName = path.basename(normalized) || normalized || '~';
  const ansi = `${ANSI_PROMPT_ARROW} ${ANSI_PROMPT_DIR}${dirName}${ANSI_RESET} `;
  // Visible string: "➜ <dirName> "
  const visibleLength = 2 + dirName.length + 1;
  return { ansi, visibleLength };
}

/**
 * Computes the ANSI sequence that rewrites the just-typed command line in place
 * with a high-contrast highlighter background so viewers' eyes snap to it.
 */
export function buildHighlightRedrawSequence(
  promptAnsi: string,
  promptVisibleLength: number,
  command: string,
  terminalColumns: number
): string {
  const safeCols = Math.max(20, terminalColumns);
  const lines = command.split(/\r?\n/);

  let wrappedRowsAbove = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineLen = (i === 0 ? promptVisibleLength : 0) + lines[i].length;
    if (lineLen > 0) {
      wrappedRowsAbove += Math.floor((lineLen - 1) / safeCols);
    }
    if (i < lines.length - 1) {
      wrappedRowsAbove += 1;
    }
  }

  const moveUp = wrappedRowsAbove > 0 ? `\x1b[${wrappedRowsAbove}A` : '';
  const clearFromCursor = '\r\x1b[0J';
  const highlightedBody = lines
    .map((line) => `${ANSI_CMD_HIGHLIGHT} ${line} ${ANSI_RESET}`)
    .join('\r\n');

  return `${moveUp}${clearFromCursor}${promptAnsi}${highlightedBody}`;
}
