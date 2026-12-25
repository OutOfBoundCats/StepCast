import { diffChars, diffLines } from 'diff';

export interface TextDeletion {
  /** Inclusive start offset in the original document text */
  start: number;
  /** Exclusive end offset in the original document text */
  end: number;
}

export interface TextInsertion {
  /** Offset in the intermediate text (after all deletions have been applied, before insertions) */
  offset: number;
  /** Text to insert */
  text: string;
}

export interface DiffPlan {
  deletions: TextDeletion[];
  insertions: TextInsertion[];
  hasChanges: boolean;
}

const MAX_CHAR_DIFF_SIZE = 4000;

export function normalizeLineEndings(text: string, eol: '\n' | '\r\n'): string {
  const lf = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
}

/**
 * Computes an ordered plan of deletions (in `oldText` coordinates) followed by
 * insertions (in post-deletion coordinates) that transforms `oldText` into `newText`.
 *
 * Uses `diffLines` first for speed, then refines paired removed+added hunks with
 * `diffChars` so inline edits only retype the exact changed characters.
 */
export function computeDiffPlan(oldText: string, newText: string): DiffPlan {
  if (oldText === newText) {
    return { deletions: [], insertions: [], hasChanges: false };
  }

  const lineChanges = diffLines(oldText, newText);
  const deletions: TextDeletion[] = [];
  const insertions: TextInsertion[] = [];

  let oldOffset = 0;
  let postDeleteOffset = 0;

  let i = 0;
  while (i < lineChanges.length) {
    const part = lineChanges[i];
    const next = i + 1 < lineChanges.length ? lineChanges[i + 1] : undefined;

    if (part.removed && next?.added) {
      const combinedLength = part.value.length + next.value.length;
      if (combinedLength <= MAX_CHAR_DIFF_SIZE) {
        const charChanges = diffChars(part.value, next.value);
        for (const cPart of charChanges) {
          if (cPart.removed) {
            deletions.push({ start: oldOffset, end: oldOffset + cPart.value.length });
            oldOffset += cPart.value.length;
          } else if (cPart.added) {
            insertions.push({ offset: postDeleteOffset, text: cPart.value });
          } else {
            oldOffset += cPart.value.length;
            postDeleteOffset += cPart.value.length;
          }
        }
      } else {
        deletions.push({ start: oldOffset, end: oldOffset + part.value.length });
        oldOffset += part.value.length;
        insertions.push({ offset: postDeleteOffset, text: next.value });
      }
      i += 2;
      continue;
    }

    if (part.removed) {
      deletions.push({ start: oldOffset, end: oldOffset + part.value.length });
      oldOffset += part.value.length;
    } else if (part.added) {
      insertions.push({ offset: postDeleteOffset, text: part.value });
    } else {
      oldOffset += part.value.length;
      postDeleteOffset += part.value.length;
    }
    i += 1;
  }

  return {
    deletions,
    insertions,
    hasChanges: deletions.length > 0 || insertions.length > 0,
  };
}

/**
 * Pure helper that applies a `DiffPlan` to `oldText` (useful for tests and verification).
 */
export function applyDiffPlan(oldText: string, plan: DiffPlan): string {
  let midText = '';
  let cursor = 0;
  for (const del of plan.deletions) {
    midText += oldText.slice(cursor, del.start);
    cursor = del.end;
  }
  midText += oldText.slice(cursor);

  let result = midText;
  let insertedSoFar = 0;
  for (const ins of plan.insertions) {
    const liveOffset = ins.offset + insertedSoFar;
    result = result.slice(0, liveOffset) + ins.text + result.slice(liveOffset);
    insertedSoFar += ins.text.length;
  }
  return result;
}

/**
 * Computes the 0-based line indices in `newText` that were added or modified
 * compared to `oldText`, used by `FocusDecorator` to dim unchanged lines.
 */
export function computeChangedLines(oldText: string, newText: string): Set<number> {
  const changed = new Set<number>();
  if (oldText === newText || newText.length === 0) {
    return changed;
  }

  const oldLf = normalizeLineEndings(oldText, '\n');
  const newLf = normalizeLineEndings(newText, '\n');

  const newLineCount = newLf.split('\n').length;

  // Ensure both strings end with '\n' when non-empty so appending lines to a file
  // without a trailing newline does not spuriously mark the previous last line as changed.
  const oldPadded = oldLf.length > 0 && !oldLf.endsWith('\n') ? `${oldLf}\n` : oldLf;
  const newPadded = newLf.length > 0 && !newLf.endsWith('\n') ? `${newLf}\n` : newLf;

  const parts = diffLines(oldPadded, newPadded);
  let lineIndex = 0;

  for (const part of parts) {
    const count = part.count ?? countLines(part.value);
    if (part.added) {
      for (let k = 0; k < count; k++) {
        const idx = lineIndex + k;
        if (idx < newLineCount) {
          changed.add(idx);
        }
      }
      lineIndex += count;
    } else if (!part.removed) {
      lineIndex += count;
    }
  }

  return changed;
}

function countLines(value: string): number {
  if (!value) {
    return 0;
  }
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '\n') {
      count++;
    }
  }
  if (!value.endsWith('\n')) {
    count++;
  }
  return count;
}

/**
 * Chooses a natural typing burst size based on total inserted characters.
 */
export function chooseBurstSize(totalInsertChars: number): number {
  if (totalInsertChars <= 120) {
    return 1;
  }
  if (totalInsertChars <= 400) {
    return 2;
  }
  return 3;
}

/**
 * Splits `text` into typing chunks of up to `burstSize` characters without ever
 * splitting CRLF pairs (`\r\n`) or UTF-16 surrogate pairs.
 */
export function splitTypingChunks(text: string, burstSize: number): string[] {
  const safeBurst = Math.max(1, Math.floor(burstSize));
  const units: string[] = [];

  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i);
    if (code === 0x0d && i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) {
      units.push('\r\n');
      i += 2;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        units.push(text.slice(i, i + 2));
        i += 2;
        continue;
      }
    }
    units.push(text[i]);
    i += 1;
  }

  if (safeBurst === 1) {
    return units;
  }

  const chunks: string[] = [];
  for (let i = 0; i < units.length; i += safeBurst) {
    chunks.push(units.slice(i, i + safeBurst).join(''));
  }
  return chunks;
}

export interface TypingChunk {
  text: string;
  /** When true, insert immediately without typing delay or spotlight jump (e.g. pure indentation). */
  instant: boolean;
}

/**
 * Returns true when every deletion and insertion in `plan` consists exclusively
 * of whitespace (such as trailing spaces on empty lines).
 */
export function isWhitespaceOnlyPlan(oldText: string, plan: DiffPlan): boolean {
  const allDeletesWhitespace = plan.deletions.every(
    (del) => oldText.slice(del.start, del.end).trim().length === 0
  );
  const allInsertsWhitespace = plan.insertions.every((ins) => ins.text.trim().length === 0);
  return allDeletesWhitespace && allInsertsWhitespace;
}

/**
 * Splits inserted text into natural typing chunks:
 * - Leading indentation and runs of blank lines are applied instantly (like editor auto-indent).
 * - A newline followed by indentation before visible code is grouped into a single step.
 * - Visible code characters are grouped by `burstSize` without splitting surrogate pairs.
 */
export function splitSmartTypingChunks(text: string, burstSize: number): TypingChunk[] {
  if (!text) {
    return [];
  }
  if (text.trim().length === 0) {
    return [{ text, instant: true }];
  }

  const safeBurst = Math.max(1, Math.floor(burstSize));
  const result: TypingChunk[] = [];
  let i = 0;

  while (i < text.length) {
    // 1. Handle newlines + following indentation as atomic auto-indent jumps.
    if (text[i] === '\r' || text[i] === '\n') {
      const start = i;
      if (text[i] === '\r' && text[i + 1] === '\n') {
        i += 2;
      } else {
        i += 1;
      }
      while (i < text.length && (text[i] === ' ' || text[i] === '\t')) {
        i += 1;
      }
      // If another newline follows immediately (blank line) or we're at the end,
      // apply instantly so we never visibly "enter, enter, enter" across blank space.
      const nextChar = text[i];
      const isBlankOrTrailing =
        nextChar === undefined || nextChar === '\r' || nextChar === '\n';
      result.push({ text: text.slice(start, i), instant: isBlankOrTrailing });
      continue;
    }

    // 2. Leading horizontal whitespace at the very start of the insertion applies instantly.
    if (i === 0 && (text[i] === ' ' || text[i] === '\t')) {
      const start = i;
      while (i < text.length && (text[i] === ' ' || text[i] === '\t')) {
        i += 1;
      }
      result.push({ text: text.slice(start, i), instant: true });
      continue;
    }

    // 3. Collect visible text run up to the next newline.
    const runStart = i;
    while (i < text.length && text[i] !== '\r' && text[i] !== '\n') {
      i += 1;
    }
    const run = text.slice(runStart, i);

    // Trim trailing spaces at the end of a line into an instant chunk.
    let visibleEnd = run.length;
    while (visibleEnd > 0 && (run[visibleEnd - 1] === ' ' || run[visibleEnd - 1] === '\t')) {
      visibleEnd -= 1;
    }

    if (visibleEnd > 0) {
      const visibleParts = splitTypingChunks(run.slice(0, visibleEnd), safeBurst);
      for (const part of visibleParts) {
        result.push({ text: part, instant: false });
      }
    }
    if (visibleEnd < run.length) {
      result.push({ text: run.slice(visibleEnd), instant: true });
    }
  }

  return result;
}

const BOILERPLATE_LINE_RE = /^\s*(import\s|export\s+\*?\s*from\s|package\s|using\s|#include\s|from\s+\S+\s+import\s)/;

/**
 * Updates `writtenLines` with the 0-based line indices written or inserted by a
 * single typing chunk so live focus highlighting cumulatively covers every line
 * typed so far in the current step.
 */
export function recordTypedChunkLines(
  writtenLines: Set<number>,
  insertLine: number,
  insertChar: number,
  caretLine: number,
  chunk: TypingChunk,
  isLastChunkOfInsertion: boolean
): void {
  const startsWithNewline = chunk.text.startsWith('\n') || chunk.text.startsWith('\r');

  if (startsWithNewline) {
    const firstInsertedLine = insertChar === 0 ? insertLine : insertLine + 1;
    for (let line = firstInsertedLine; line < caretLine; line++) {
      writtenLines.add(line);
    }
    if (!chunk.instant || !isLastChunkOfInsertion) {
      writtenLines.add(caretLine);
    }
    return;
  }

  if (!chunk.instant) {
    writtenLines.add(caretLine);
  }
}

function applyOrganicJitter(ms: number, randomFn: () => number): number {
  // ±25% organic jitter around the target delay.
  const jitter = 0.75 + Math.min(1, Math.max(0, randomFn())) * 0.5;
  return Math.max(1, Math.round(ms * jitter));
}

/**
 * Computes a natural per-chunk typing delay in milliseconds.
 * When `naturalCadence` is enabled:
 * - Boilerplate lines (imports/package headers) type faster (~55% base speed).
 * - Line breaks and block/statement terminators (`;`, `{`, `}`) pause slightly longer.
 * - Regular characters get gentle ±25% organic variance so typing feels smooth rather than robotic.
 */
export function computeChunkDelayMs(
  chunkText: string,
  baseSpeedMs: number,
  naturalCadence: boolean,
  lineText = '',
  randomFn: () => number = Math.random
): number {
  const safeBase = Math.max(1, baseSpeedMs);
  if (!naturalCadence) {
    return safeBase;
  }

  let multiplier = 1;
  if (chunkText.includes('\n') || chunkText.includes('\r')) {
    multiplier = 2.2;
  } else if (/[;{}]$/.test(chunkText)) {
    multiplier = 1.65;
  } else if (/[,:=()]$/.test(chunkText)) {
    multiplier = 1.25;
  } else if (BOILERPLATE_LINE_RE.test(lineText)) {
    multiplier = 0.55;
  }

  return applyOrganicJitter(safeBase * multiplier, randomFn);
}

/**
 * Computes the wait time in milliseconds between two lines during typing playback.
 * - When `lineDelayMs > 0`, pauses for `lineDelayMs` (with ±25% organic variance when `naturalCadence` is enabled).
 * - When `lineDelayMs <= 0`, falls back to the default newline beat derived from `baseSpeedMs`.
 */
export function computeLineDelayMs(
  lineDelayMs: number,
  baseSpeedMs: number,
  naturalCadence: boolean,
  randomFn: () => number = Math.random
): number {
  if (lineDelayMs > 0) {
    return naturalCadence
      ? applyOrganicJitter(lineDelayMs, randomFn)
      : Math.round(lineDelayMs);
  }
  return computeChunkDelayMs('\n', baseSpeedMs, naturalCadence, '', randomFn);
}
