/**
 * Pure utilities for active workspace session duration tracking and formatting.
 */

export const MAX_TICK_DELTA_SECONDS = 5;

/**
 * Formats an elapsed duration in whole seconds as a fixed-width HH:MM:SS string.
 */
export function formatSessionDuration(totalSeconds: number): string {
  const safeSeconds =
    Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0;

  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;

  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');

  return `${hh}:${mm}:${ss}`;
}

/**
 * Computes active elapsed milliseconds since the previous tick.
 * Returns 0 when the workspace tab is hidden or if system clocks skew backward,
 * and clamps large resume gaps to prevent counting background sleep time.
 */
export function computeActiveElapsedMs(
  lastTickMs: number,
  nowMs: number,
  isDocumentVisible: boolean,
  maxDeltaMs: number = MAX_TICK_DELTA_SECONDS * 1000
): number {
  if (!isDocumentVisible) return 0;
  if (!Number.isFinite(lastTickMs) || !Number.isFinite(nowMs)) return 0;

  const delta = nowMs - lastTickMs;
  if (delta <= 0) return 0;

  return Math.min(delta, maxDeltaMs);
}
