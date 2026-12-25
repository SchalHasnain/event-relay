const MAX_DELAY_MS = 3_600_000;

/** Exponential backoff with "equal jitter": half the delay is fixed, half random, so failures don't retry in one burst. */
export function backoffMs(attempt: number, baseMs: number, random: () => number = Math.random): number {
  const ceiling = Math.min(MAX_DELAY_MS, baseMs * 2 ** (attempt - 1));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}
