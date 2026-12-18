/**
 * Load test: boots RelayPost + an always-accepting receiver in one
 * process, publishes N events at a bounded concurrency, waits until
 * every delivery succeeds, and prints the measured numbers.
 *
 *   npm run loadtest -- --events 200 --concurrency 20
 *
 * Everything printed is measured in this run on this machine — publish
 * latency per request, publish throughput, and end-to-end throughput
 * (publish until the last delivery lands). Local loopback only: this
 * measures RelayPost + SQLite on one host, not a network or a
 * production deployment.
 */
import { createServer } from "node:http";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { Deliverer } from "../src/deliverer.js";
import { runConcurrent, summarizeLoadRun } from "../src/loadtest.js";
import { Store } from "../src/store.js";

function arg(name: string, fallback: number): number {
  const idx = process.argv.indexOf(`--${name}`);
  const value = idx >= 0 ? Number(process.argv[idx + 1]) : fallback;
  if (!Number.isInteger(value) || value <= 0) throw new Error(`--${name} must be a positive integer`);
  return value;
}
const events = arg("events", 200);
const concurrency = arg("concurrency", 20);

const config = loadConfig({
  port: 0,
  apiKey: "loadtest-key",
  dbPath: ":memory:",
  allowPrivateEndpoints: true, // loopback receiver in this same process
  pollIntervalMs: 10,
});
const store = new Store(openDb(":memory:"));
const app = buildApp(store, config);
const deliverer = new Deliverer(store, config);

let received = 0;
const receiver = createServer((_req, res) => {
  received += 1;
  res.writeHead(200).end("ok");
});
await new Promise<void>((r) => receiver.listen(0, r));
const ra = receiver.address();
if (ra === null || typeof ra === "string") throw new Error("no receiver address");
await app.listen({ port: 0, host: "127.0.0.1" });
const aa = app.server.address();
if (aa === null || typeof aa === "string") throw new Error("no app address");
const base = `http://127.0.0.1:${aa.port}`;
const headers = { "content-type": "application/json", "x-api-key": "loadtest-key" };

const ep = await (await fetch(`${base}/endpoints`, {
  method: "POST", headers,
  body: JSON.stringify({ url: `http://127.0.0.1:${ra.port}/hook`, eventTypes: ["load.test"] }),
})).json() as { id: string };
console.log(`[loadtest] endpoint ${ep.id} events=${events} concurrency=${concurrency}`);

deliverer.start();
const started = performance.now();
const latencies: number[] = [];
let failed = 0;
await runConcurrent(Array.from({ length: events }, (_, i) => i), concurrency, async (i) => {
  const t0 = performance.now();
  const res = await fetch(`${base}/events`, {
    method: "POST", headers: { ...headers, "idempotency-key": `load-${i}` },
    body: JSON.stringify({ type: "load.test", payload: { n: i } }),
  });
  await res.arrayBuffer();
  if (res.status === 202) latencies.push(performance.now() - t0);
  else failed += 1;
});
const publishMs = performance.now() - started;

// Drain: wait until every delivery has succeeded (or 60s elapse).
let delivered = 0;
while (performance.now() - started < 60_000) {
  const m = store.metrics(Date.now());
  delivered = m.deliveries.succeeded;
  if (delivered + m.deliveries.dead >= events) break;
  await new Promise((r) => setTimeout(r, 25));
}
const totalMs = performance.now() - started;
const s = summarizeLoadRun({ requested: events, publishLatenciesMs: latencies, publishFailed: failed, delivered, publishMs, totalMs });
console.log(`[loadtest] published ok=${s.publishedOk} failed=${s.publishFailed} in ${s.publishSeconds}s (${s.publishPerSecond}/s)`);
console.log(`[loadtest] publish latency p50=${s.publishLatency.p50Ms}ms p95=${s.publishLatency.p95Ms}ms p99=${s.publishLatency.p99Ms}ms max=${s.publishLatency.maxMs}ms`);
console.log(`[loadtest] delivered=${s.delivered}/${events} receiverHits=${received} end-to-end ${s.totalSeconds}s (${s.endToEndPerSecond}/s)`);

deliverer.stop();
await app.close();
receiver.close();
if (s.delivered !== events) { console.error("[loadtest] NOT all deliveries succeeded"); process.exit(1); }
