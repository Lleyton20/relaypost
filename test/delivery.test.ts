import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { verifySignature } from "../src/signing.js";
import { authHeaders, makeTestRig } from "./helpers.js";

interface ReceivedRequest {
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Start a throwaway receiver whose behaviour the test controls per-request. */
async function startReceiver(
  handler: (req: ReceivedRequest, count: number) => number,
): Promise<{ url: string; received: ReceivedRequest[]; close: () => Promise<void> }> {
  const received: ReceivedRequest[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const record = { headers: req.headers, body };
      received.push(record);
      res.writeHead(handler(record, received.length));
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  return {
    url: `http://127.0.0.1:${address.port}/hook`,
    received,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Run the worker until no delivery is due, fast-forwarding retry times. */
async function drain(
  rig: ReturnType<typeof makeTestRig>,
  maxRounds = 20,
): Promise<void> {
  for (let round = 0; round < maxRounds; round++) {
    // Fast-forward: pretend every scheduled retry is already due.
    for (const d of rig.store.listDeliveries("pending")) {
      rig.store.updateDelivery(d.id, {
        status: "pending",
        attempts: d.attempts,
        nextAttemptAt: 0,
      });
    }
    const attempted = await rig.deliverer.processDue();
    if (attempted === 0) return;
  }
  throw new Error("drain did not settle");
}

test("successful delivery is signed and recorded", async () => {
  const receiver = await startReceiver(() => 200);
  const rig = makeTestRig();
  const endpoint = rig.store.createEndpoint(receiver.url, ["order.created"]);
  const { event, deliveries } = rig.store.publishEvent(
    "order.created",
    { orderId: 7 },
    null,
  );

  await drain(rig);

  assert.equal(receiver.received.length, 1);
  const req = receiver.received[0]!;
  assert.equal(req.headers["x-relaypost-event-id"], event.id);
  assert.equal(
    verifySignature(endpoint.secret, req.body, String(req.headers["x-relaypost-signature"])),
    true,
  );
  assert.deepEqual(JSON.parse(req.body).data, { orderId: 7 });

  const delivery = rig.store.getDelivery(deliveries[0]!.id)!;
  assert.equal(delivery.status, "succeeded");
  assert.equal(delivery.attempts, 1);
  const attempts = rig.store.attemptsForDelivery(delivery.id);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]!.statusCode, 200);
  assert.equal(attempts[0]!.error, null);
  await receiver.close();
});

test("failures retry with backoff, then succeed", async () => {
  // Fail twice, succeed on the third attempt.
  const receiver = await startReceiver((_req, count) => (count < 3 ? 500 : 200));
  const rig = makeTestRig({ maxAttempts: 5 });
  rig.store.createEndpoint(receiver.url, ["*"]);
  const { deliveries } = rig.store.publishEvent("order.created", {}, null);

  await rig.deliverer.processDue();
  let delivery = rig.store.getDelivery(deliveries[0]!.id)!;
  assert.equal(delivery.status, "pending");
  assert.equal(delivery.attempts, 1);
  assert.ok(delivery.nextAttemptAt > Date.now() - 1000, "retry is scheduled");

  await drain(rig);
  delivery = rig.store.getDelivery(deliveries[0]!.id)!;
  assert.equal(delivery.status, "succeeded");
  assert.equal(delivery.attempts, 3);
  assert.deepEqual(
    rig.store.attemptsForDelivery(delivery.id).map((a) => a.statusCode),
    [500, 500, 200],
  );
  await receiver.close();
});

test("exhausting attempts dead-letters; replay revives with history kept", async () => {
  let healthy = false;
  const receiver = await startReceiver(() => (healthy ? 200 : 503));
  const rig = makeTestRig({ maxAttempts: 3 });
  rig.store.createEndpoint(receiver.url, ["*"]);
  const { deliveries } = rig.store.publishEvent("order.created", {}, null);
  const deliveryId = deliveries[0]!.id;

  await drain(rig);
  let delivery = rig.store.getDelivery(deliveryId)!;
  assert.equal(delivery.status, "dead");
  assert.equal(delivery.attempts, 3);
  assert.equal(receiver.received.length, 3);

  // Receiver recovers; operator replays from the API.
  healthy = true;
  const replay = await rig.app.inject({
    method: "POST",
    url: `/deliveries/${deliveryId}/replay`,
    headers: authHeaders,
  });
  assert.equal(replay.statusCode, 202);

  await drain(rig);
  delivery = rig.store.getDelivery(deliveryId)!;
  assert.equal(delivery.status, "succeeded");
  const attempts = rig.store.attemptsForDelivery(deliveryId);
  assert.equal(attempts.length, 4); // 3 failed + 1 replayed success
  assert.deepEqual(attempts.map((a) => a.attemptNumber), [1, 2, 3, 4]);
  assert.equal(attempts[3]!.statusCode, 200);
  await rig.app.close();
  await receiver.close();
});

test("network errors are recorded as attempts with no status code", async () => {
  // Port 1 on loopback refuses connections.
  const rig = makeTestRig({ maxAttempts: 2 });
  rig.store.createEndpoint("http://127.0.0.1:1/hook", ["*"]);
  const { deliveries } = rig.store.publishEvent("order.created", {}, null);

  await drain(rig);
  const delivery = rig.store.getDelivery(deliveries[0]!.id)!;
  assert.equal(delivery.status, "dead");
  const attempts = rig.store.attemptsForDelivery(delivery.id);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]!.statusCode, null);
  assert.ok(attempts[0]!.error !== null && attempts[0]!.error.length > 0);
});

test("attempt log is queryable through the API", async () => {
  const receiver = await startReceiver(() => 200);
  const rig = makeTestRig();
  rig.store.createEndpoint(receiver.url, ["*"]);
  const { deliveries } = rig.store.publishEvent("order.created", { n: 1 }, null);
  await drain(rig);

  const res = await rig.app.inject({
    method: "GET",
    url: `/deliveries/${deliveries[0]!.id}`,
    headers: authHeaders,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().delivery.status, "succeeded");
  assert.equal(res.json().attempts.length, 1);
  assert.equal(typeof res.json().attempts[0].latencyMs, "number");

  const dead = await rig.app.inject({
    method: "GET",
    url: "/deliveries?status=dead",
    headers: authHeaders,
  });
  assert.deepEqual(dead.json(), []);
  await rig.app.close();
  await receiver.close();
});
