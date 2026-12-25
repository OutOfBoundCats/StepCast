import * as path from 'path';

export const ANSI_RESET = '\x1b[0m';
export const ANSI_PROMPT_ARROW = '\x1b[1;32m➜\x1b[0m';
export const ANSI_PROMPT_DIR = '\x1b[1;36m';
export const ANSI_CMD_HIGHLIGHT = '\x1b[1;30;103m';
export const ANSI_ERROR_BADGE = '\x1b[1;31m';
export const ANSI_WARN = '\x1b[33m';

export const DEFAULT_PROMPT_TEMPLATE = '➜ {dir} ';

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
 * Builds the styled prompt prefix using a clean customizable template
 * (supports `{dir}` for folder basename and `{cwd}` for workspace-relative path,
 * never exposing OS usernames or absolute home paths by default) and returns both
 * the ANSI string and its visible character width.
 */
export function buildPrompt(
  cwd: string,
  template: string = DEFAULT_PROMPT_TEMPLATE,
  relativeCwd?: string
): { ansi: string; visibleLength: number } {
  const normalized = cwd.replace(/[\\/]+$/, '');
  const dirName = path.basename(normalized) || normalized || '~';
  const relDisplay = relativeCwd?.trim() ? relativeCwd.trim() : dirName;

  const effectiveTemplate = template.length > 0 ? template : DEFAULT_PROMPT_TEMPLATE;

  // Compute exact visible string (without ANSI codes) for cursor wrap calculations.
  const visibleText = effectiveTemplate
    .replace(/\{dir\}/g, dirName)
    .replace(/\{cwd\}/g, relDisplay);

  // Style leading `➜` and `{dir}`/`{cwd}` tokens nicely while preserving custom static prompts.
  let ansi = effectiveTemplate
    .replace(/\{dir\}/g, `${ANSI_PROMPT_DIR}${dirName}${ANSI_RESET}`)
    .replace(/\{cwd\}/g, `${ANSI_PROMPT_DIR}${relDisplay}${ANSI_RESET}`);

  if (ansi.startsWith('➜')) {
    ansi = `${ANSI_PROMPT_ARROW}${ansi.slice(1)}`;
  }

  return { ansi, visibleLength: visibleText.length };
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
