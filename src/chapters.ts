import type { StepCastSession, StepCastStep } from './types';

export interface ChapterTimestamp {
  stepId: string;
  title: string;
  elapsedMs: number;
}

/**
 * Formats an elapsed duration in milliseconds as a YouTube-compatible timestamp
 * (`MM:SS`, or `H:MM:SS` when >= 1 hour).
 */
export function formatYouTubeTimestamp(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    const mm = String(minutes).padStart(2, '0');
    return `${hours}:${mm}:${ss}`;
  }
  const mm = String(minutes).padStart(2, '0');
  return `${mm}:${ss}`;
}

/**
 * Generates a ready-to-paste YouTube chapters block.
 * Ensures a `00:00 Intro` chapter exists if the first recorded chapter starts after 00:00
 * (YouTube requires chapters to begin at 00:00).
 */
export function generateYouTubeChaptersText(
  entries: readonly ChapterTimestamp[],
  introTitle = 'Intro'
): string {
  if (entries.length === 0) {
    return '';
  }

  const sorted = [...entries].sort((a, b) => a.elapsedMs - b.elapsedMs);
  const lines: string[] = [];

  if (Math.floor(sorted[0].elapsedMs / 1000) > 0) {
    lines.push(`00:00 ${introTitle}`);
  }

  let lastTimestamp = '';
  for (const entry of sorted) {
    const ts = formatYouTubeTimestamp(entry.elapsedMs);
    // Avoid duplicate identical timestamps if user clicked quickly.
    if (ts === lastTimestamp && lines.length > 0) {
      lines[lines.length - 1] = `${ts} ${entry.title}`;
    } else {
      lines.push(`${ts} ${entry.title}`);
      lastTimestamp = ts;
    }
  }

  return lines.join('\n');
}

/**
 * Tracks live take elapsed time and records timestamps whenever playback reaches
 * a step marked with `chapterTitle`.
 */
export class ChapterTracker {
  private takeStartMs: number | undefined;
  private readonly recorded = new Map<string, ChapterTimestamp>();

  startTake(nowMs = Date.now()): void {
    this.takeStartMs = nowMs;
    this.recorded.clear();
  }

  isRunning(): boolean {
    return this.takeStartMs !== undefined;
  }

  clear(): void {
    this.takeStartMs = undefined;
    this.recorded.clear();
  }

  recordStepReached(step: StepCastStep, nowMs = Date.now()): ChapterTimestamp | undefined {
    if (this.takeStartMs === undefined) {
      this.takeStartMs = nowMs;
    }
    const title = step.chapterTitle?.trim();
    if (!title) {
      return undefined;
    }
    const elapsedMs = Math.max(0, nowMs - this.takeStartMs);
    const entry: ChapterTimestamp = {
      stepId: step.id,
      title,
      elapsedMs,
    };
    this.recorded.set(step.id, entry);
    return entry;
  }

  getRecordedChapters(): ChapterTimestamp[] {
    return Array.from(this.recorded.values()).sort((a, b) => a.elapsedMs - b.elapsedMs);
  }

  /**
   * Exports recorded live timestamps if any were captured during the current take,
   * or falls back to listing all chapter-marked steps in the session as a template.
   */
  exportText(session?: StepCastSession): string {
    const live = this.getRecordedChapters();
    if (live.length > 0) {
      return generateYouTubeChaptersText(live);
    }

    if (!session) {
      return '';
    }

    const marked = session.steps.filter((s) => s.chapterTitle && s.chapterTitle.trim().length > 0);
    if (marked.length === 0) {
      return '';
    }

    return marked
      .map((s, idx) => `${formatYouTubeTimestamp(idx * 30_000)} ${s.chapterTitle!.trim()}`)
      .join('\n');
  }
}
