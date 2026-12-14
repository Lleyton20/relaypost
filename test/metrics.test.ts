import assert from "node:assert/strict";
import { test } from "node:test";
import { createLogger } from "../src/logger.js";
import { percentile, summarizeLatencies, toPrometheus } from "../src/metrics.js";
import { authHeaders, makeTestRig } from "./helpers.js";

test("percentiles use nearest-rank and handle empty input", () => {
  assert.equal(percentile([], 50), null);
  const sorted = [10, 20, 30, 40, 100];
  assert.equal(percentile(sorted, 50), 30);
  assert.equal(percentile(sorted, 95), 100);
  assert.equal(percentile(sorted, 99), 100);
  assert.equal(percentile([7], 50), 7);
});

test("latency summary is nulls, not zeros, when there is no data", () => {
  assert.deepEqual(summarizeLatencies([]), {
    count: 0,
    meanMs: null,
    p50Ms: null,
    p95Ms: null,
    p99Ms: null,
    maxMs: null,
  });
  const s = summarizeLatencies([100, 10, 30, 20, 40]);
  assert.equal(s.count, 5);
  assert.equal(s.meanMs, 40);
  assert.equal(s.p50Ms, 30);
  assert.equal(s.maxMs, 100);
});

test("empty service reports null rates instead of fake zeros", async () => {
  const { app } = makeTestRig();
  const res = await app.inject({ method: "GET", url: "/metrics", headers: authHeaders });
  assert.equal(res.statusCode, 200);
  const m = res.json();
  assert.equal(m.endpoints, 0);
  assert.equal(m.deliverySuccessRate, null);
  assert.equal(m.attempts.total, 0);
  assert.equal(m.attempts.successRate, null);
  assert.equal(m.latency.p95Ms, null);
  await app.close();
});

test("metrics counts, rates, status classes, and per-endpoint health", async () => {
  const { app, store } = makeTestRig();
  const good = store.createEndpoint("https://good.example.com/hook", ["*"]);
  const bad = store.createEndpoint("https://bad.example.com/hook", ["order.created"]);
  const now = Date.now();

  const { deliveries } = store.publishEvent("order.created", { orderId: 1 }, null);
  const byEndpoint = new Map(deliveries.map((d) => [d.endpointId, d]));
  const goodDelivery = byEndpoint.get(good.id)!;
  const badDelivery = byEndpoint.get(bad.id)!;

  // good: 500 then 200 -> succeeded. bad: network error, 404, 503 -> dead.
  store.recordAttempt({ deliveryId: goodDelivery.id, attemptNumber: 1, statusCode: 500, latencyMs: 40, error: null, attemptedAt: now - 4000 });
  store.recordAttempt({ deliveryId: goodDelivery.id, attemptNumber: 2, statusCode: 200, latencyMs: 10, error: null, attemptedAt: now - 3000 });
  store.updateDelivery(goodDelivery.id, { status: "succeeded", attempts: 2, nextAttemptAt: now });
  store.recordAttempt({ deliveryId: badDelivery.id, attemptNumber: 1, statusCode: null, latencyMs: 100, error: "fetch failed", attemptedAt: now - 2000 });
  store.recordAttempt({ deliveryId: badDelivery.id, attemptNumber: 2, statusCode: 404, latencyMs: 20, error: null, attemptedAt: now - 1000 });
  store.recordAttempt({ deliveryId: badDelivery.id, attemptNumber: 3, statusCode: 503, latencyMs: 30, error: null, attemptedAt: now });
  store.updateDelivery(badDelivery.id, { status: "dead", attempts: 3, nextAttemptAt: now });

  const m = store.metrics(now);
  assert.equal(m.endpoints, 2);
  assert.equal(m.events, 1);
  assert.deepEqual(m.deliveries, { pending: 0, succeeded: 1, dead: 1, dueNow: 0 });
  assert.equal(m.deliverySuccessRate, 0.5);
  assert.equal(m.attempts.total, 5);
  assert.equal(m.attempts.succeeded, 1);
  assert.equal(m.attempts.failed, 4);
  assert.equal(m.attempts.successRate, 0.2);
  assert.deepEqual(m.attempts.byStatusClass, {
    "2xx": 1,
    "4xx": 1,
    "5xx": 2,
    networkError: 1,
    other: 0,
  });
  assert.equal(m.latency.p50Ms, 30);
  assert.equal(m.latency.maxMs, 100);

  const goodMetrics = m.perEndpoint.find((e) => e.endpointId === good.id)!;
  assert.equal(goodMetrics.attemptSuccessRate, 0.5);
  assert.equal(goodMetrics.deliveries.succeeded, 1);
  const badMetrics = m.perEndpoint.find((e) => e.endpointId === bad.id)!;
  assert.equal(badMetrics.attemptSuccessRate, 0);
  assert.equal(badMetrics.deliveries.dead, 1);
  assert.equal(badMetrics.lastAttemptAt, now);
  await app.close();
});

test("windowMinutes filters attempts and latency, not all-time counts", async () => {
  const { app, store } = makeTestRig();
  const ep = store.createEndpoint("https://a.example.com", ["*"]);
  const now = Date.now();
  const { deliveries } = store.publishEvent("x", {}, null);
  const d = deliveries[0]!;
  assert.equal(d.endpointId, ep.id);
  store.recordAttempt({ deliveryId: d.id, attemptNumber: 1, statusCode: 500, latencyMs: 900, error: null, attemptedAt: now - 2 * 60 * 60 * 1000 });
  store.recordAttempt({ deliveryId: d.id, attemptNumber: 2, statusCode: 200, latencyMs: 10, error: null, attemptedAt: now - 60 * 1000 });

  const lastHour = store.metrics(now, 60);
  assert.equal(lastHour.attempts.total, 1);
  assert.equal(lastHour.attempts.successRate, 1);
  assert.equal(lastHour.latency.maxMs, 10);
  assert.equal(lastHour.events, 1); // all-time count unaffected

  for (const url of ["/metrics?windowMinutes=0", "/metrics?windowMinutes=abc", "/metrics?windowMinutes=99999", "/metrics?format=yaml"]) {
    const res = await app.inject({ method: "GET", url, headers: authHeaders });
    assert.equal(res.statusCode, 400, url);
  }
  await app.close();
});

test("/metrics requires auth and serves Prometheus text on request", async () => {
  const { app, store } = makeTestRig();
  store.createEndpoint("https://a.example.com", ["*"]);

  const noKey = await app.inject({ method: "GET", url: "/metrics" });
  assert.equal(noKey.statusCode, 401);

  const res = await app.inject({
    method: "GET",
    url: "/metrics?format=prometheus",
    headers: authHeaders,
  });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"] as string, /text\/plain/);
  assert.match(res.body, /relaypost_endpoints 1/);
  assert.match(res.body, /relaypost_deliveries_dead 0/);
  // No finished deliveries -> the rate gauge is absent, not a fake 0.
  assert.doesNotMatch(res.body, /^relaypost_delivery_success_rate \d/m);
  await app.close();
});

test("prometheus rendering omits null gauges", () => {
  const { store } = makeTestRig();
  const text = toPrometheus(store.metrics(Date.now()));
  assert.match(text, /# TYPE relaypost_attempts_total gauge\nrelaypost_attempts_total 0/);
  assert.doesNotMatch(text, /^relaypost_attempt_success_rate \d/m);
});

test("structured logger emits one JSON object per line", () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line), () => 1_700_000_000_000);
  log("info", "delivery_succeeded", { deliveryId: "dlv_1", statusCode: 200, latencyMs: 12 });
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]!);
  assert.equal(parsed.level, "info");
  assert.equal(parsed.service, "relaypost");
  assert.equal(parsed.event, "delivery_succeeded");
  assert.equal(parsed.deliveryId, "dlv_1");
  assert.equal(parsed.ts, new Date(1_700_000_000_000).toISOString());
});
