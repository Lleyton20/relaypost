import assert from "node:assert/strict";
import { test } from "node:test";
import { runConcurrent, summarizeLoadRun } from "../src/loadtest.js";

test("runConcurrent respects the concurrency bound and preserves order", async () => {
  let inFlight = 0; let maxInFlight = 0;
  const out = await runConcurrent([1, 2, 3, 4, 5, 6], 2, async (n) => {
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight -= 1; return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60]);
  assert.equal(maxInFlight, 2);
});

test("runConcurrent rejects a non-positive concurrency", async () => {
  await assert.rejects(() => runConcurrent([1], 0, async (n) => n), /positive integer/);
});

test("summarizeLoadRun computes throughputs and latency from real inputs", () => {
  const s = summarizeLoadRun({ requested: 4, publishLatenciesMs: [10, 20, 30, 40], publishFailed: 0, delivered: 4, publishMs: 2000, totalMs: 4000 });
  assert.equal(s.publishedOk, 4);
  assert.equal(s.publishPerSecond, 2);
  assert.equal(s.endToEndPerSecond, 1);
  assert.equal(s.publishLatency.p50Ms, 20);
  assert.equal(s.publishLatency.maxMs, 40);
});

test("summarizeLoadRun reports null rates, never fake zeros, when nothing ran", () => {
  const s = summarizeLoadRun({ requested: 0, publishLatenciesMs: [], publishFailed: 0, delivered: 0, publishMs: 0, totalMs: 0 });
  assert.equal(s.publishPerSecond, null);
  assert.equal(s.endToEndPerSecond, null);
  assert.equal(s.publishLatency.p50Ms, null);
});
