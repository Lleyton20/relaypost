import assert from "node:assert/strict";
import { test } from "node:test";
import { backoffDelayMs } from "../src/backoff.js";

test("delay ceiling doubles each attempt", () => {
  const noJitter = () => 0.999999; // just under the ceiling
  assert.ok(backoffDelayMs(1, 1000, 60_000, noJitter) <= 1000);
  assert.ok(backoffDelayMs(2, 1000, 60_000, noJitter) <= 2000);
  assert.ok(backoffDelayMs(3, 1000, 60_000, noJitter) <= 4000);
  assert.ok(backoffDelayMs(4, 1000, 60_000, noJitter) <= 8000);
});

test("delay is capped", () => {
  assert.ok(backoffDelayMs(20, 1000, 60_000, () => 0.999999) <= 60_000);
});

test("full jitter spreads delays across the window", () => {
  const samples = new Set(
    Array.from({ length: 200 }, () => backoffDelayMs(3, 1000, 60_000)),
  );
  // With a 4000ms window, 200 samples should land in many distinct buckets.
  assert.ok(samples.size > 50, `expected spread, got ${samples.size} distinct values`);
  for (const sample of samples) assert.ok(sample >= 0 && sample <= 4000);
});

test("attempt numbers below 1 are rejected", () => {
  assert.throws(() => backoffDelayMs(0, 1000, 60_000));
});
