/**
 * Load-test helpers: bounded-concurrency execution and honest summary
 * math. Pure and unit-tested; the runnable harness lives in
 * examples/load-test.ts and only reports what these functions compute
 * from real timings measured during that run.
 */
import { summarizeLatencies, type LatencySummary } from "./metrics.js";

/** Run `fn` over items with at most `concurrency` calls in flight. */
export async function runConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("concurrency must be a positive integer");
  }
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!, index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  );
  return results;
}

export interface LoadRunSummary {
  requested: number;
  publishedOk: number;
  publishFailed: number;
  delivered: number;
  /** Wall-clock seconds for the publish phase. */
  publishSeconds: number;
  /** Wall-clock seconds from first publish until all deliveries finished (publish + drain). */
  totalSeconds: number;
  publishPerSecond: number | null;
  endToEndPerSecond: number | null;
  publishLatency: LatencySummary;
}

function perSecond(count: number, ms: number): number | null {
  if (count === 0 || ms <= 0) return null;
  return Math.round((count / (ms / 1000)) * 10) / 10;
}

export function summarizeLoadRun(input: {
  requested: number;
  publishLatenciesMs: number[];
  publishFailed: number;
  delivered: number;
  publishMs: number;
  totalMs: number;
}): LoadRunSummary {
  const publishedOk = input.publishLatenciesMs.length;
  return {
    requested: input.requested,
    publishedOk,
    publishFailed: input.publishFailed,
    delivered: input.delivered,
    publishSeconds: Math.round(input.publishMs) / 1000,
    totalSeconds: Math.round(input.totalMs) / 1000,
    publishPerSecond: perSecond(publishedOk, input.publishMs),
    endToEndPerSecond: perSecond(input.delivered, input.totalMs),
    publishLatency: summarizeLatencies(
      input.publishLatenciesMs.map((ms) => Math.round(ms * 10) / 10),
    ),
  };
}
