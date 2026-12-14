/**
 * Exponential backoff with full jitter.
 *
 * After attempt N fails, wait somewhere in [0, min(cap, base * 2^(N-1))].
 * Jitter matters when many deliveries fail at once (e.g. a receiver deploys
 * a bad release): without it, every retry lands in the same instant and
 * hammers the receiver exactly when it is trying to recover.
 */
export function backoffDelayMs(
  failedAttempt: number,
  baseMs: number,
  capMs: number,
  random: () => number = Math.random,
): number {
  if (failedAttempt < 1) throw new Error("failedAttempt must be >= 1");
  const ceiling = Math.min(capMs, baseMs * 2 ** (failedAttempt - 1));
  return Math.floor(random() * ceiling);
}
