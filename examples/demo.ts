/**
 * End-to-end demo: boots RelayPost + a flaky receiver in one process,
 * registers an endpoint, publishes an event, and watches RelayPost retry
 * until the receiver accepts. Run with: npm run demo
 */
import { createServer } from "node:http";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { Deliverer } from "../src/deliverer.js";
import { createLogger } from "../src/logger.js";
import { Store } from "../src/store.js";
import { verifySignature } from "../src/signing.js";

const config = loadConfig({
  port: 0,
  apiKey: "demo-key",
  dbPath: ":memory:",
  // The demo receiver runs on 127.0.0.1 in this same process, so the demo
  // explicitly opts into private endpoints. Production leaves this off.
  allowPrivateEndpoints: true,
  maxAttempts: 5,
  backoffBaseMs: 300,
  backoffCapMs: 2000,
  pollIntervalMs: 50,
});
const store = new Store(openDb(":memory:"));
const app = buildApp(store, config);
const deliverer = new Deliverer(store, config, { log: createLogger() });

// Flaky receiver: fails the first two deliveries, then accepts.
let endpointSecret = "";
let received = 0;
const receiver = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    received += 1;
    const valid = verifySignature(
      endpointSecret,
      body,
      String(req.headers["x-relaypost-signature"] ?? ""),
    );
    console.log(
      `[receiver] attempt ${req.headers["x-relaypost-attempt"]}: signature ${valid ? "valid" : "INVALID"}`,
    );
    if (received < 3) {
      res.writeHead(500).end("not yet");
    } else {
      console.log(`[receiver] accepted: ${body}`);
      res.writeHead(200).end("ok");
    }
  });
});
await new Promise<void>((resolve) => receiver.listen(0, resolve));
const receiverAddress = receiver.address();
if (receiverAddress === null || typeof receiverAddress === "string") throw new Error("no address");

await app.listen({ port: 0, host: "127.0.0.1" });
const appAddress = app.server.address();
if (appAddress === null || typeof appAddress === "string") throw new Error("no address");
const base = `http://127.0.0.1:${appAddress.port}`;
const headers = { "content-type": "application/json", "x-api-key": "demo-key" };

const endpointRes = await fetch(`${base}/endpoints`, {
  method: "POST",
  headers,
  body: JSON.stringify({
    url: `http://127.0.0.1:${receiverAddress.port}/hook`,
    eventTypes: ["order.created"],
  }),
});
const endpoint = (await endpointRes.json()) as { id: string; secret: string };
endpointSecret = endpoint.secret;
console.log(`[demo] registered endpoint ${endpoint.id}`);

deliverer.start();
const publishRes = await fetch(`${base}/events`, {
  method: "POST",
  headers: { ...headers, "idempotency-key": "demo-order-1" },
  body: JSON.stringify({ type: "order.created", payload: { orderId: 1001, total: 59.99 } }),
});
const published = (await publishRes.json()) as {
  event: { id: string };
  deliveries: { id: string }[];
};
console.log(`[demo] published event ${published.event.id}`);

// Publishing again with the same idempotency key is a no-op.
const again = await fetch(`${base}/events`, {
  method: "POST",
  headers: { ...headers, "idempotency-key": "demo-order-1" },
  body: JSON.stringify({ type: "order.created", payload: { orderId: 1001, total: 59.99 } }),
});
console.log(`[demo] duplicate publish deduplicated: ${(await again.json()).deduplicated}`);

const deliveryId = published.deliveries[0]!.id;
for (let i = 0; i < 100; i++) {
  const res = await fetch(`${base}/deliveries/${deliveryId}`, { headers });
  const { delivery, attempts } = (await res.json()) as {
    delivery: { status: string };
    attempts: { attemptNumber: number; statusCode: number | null; latencyMs: number }[];
  };
  if (delivery.status === "succeeded") {
    console.log(
      `[demo] delivery succeeded after ${attempts.length} attempts: ` +
        attempts.map((a) => `#${a.attemptNumber} HTTP ${a.statusCode} (${a.latencyMs}ms)`).join(", "),
    );
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
}

// The operator view: one call for success rates and latency.
const metrics = (await (await fetch(`${base}/metrics`, { headers })).json()) as {
  deliverySuccessRate: number | null;
  attempts: { total: number; successRate: number | null };
  latency: { p50Ms: number | null; p95Ms: number | null };
};
console.log(
  `[demo] metrics: deliverySuccessRate=${metrics.deliverySuccessRate} ` +
    `attempts=${metrics.attempts.total} attemptSuccessRate=${metrics.attempts.successRate?.toFixed(2)} ` +
    `latency p50=${metrics.latency.p50Ms}ms p95=${metrics.latency.p95Ms}ms`,
);

deliverer.stop();
await app.close();
receiver.close();
