import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { authHeaders, makeTestRig } from "./helpers.js";

/** Start a throwaway receiver that always answers with `status`. */
async function startReceiver(
  status: number,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(status);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  return {
    url: `http://127.0.0.1:${address.port}/hook`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Run the worker until no delivery is due, fast-forwarding retry times. */
async function drain(rig: ReturnType<typeof makeTestRig>, maxRounds = 30): Promise<void> {
  for (let round = 0; round < maxRounds; round++) {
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

test("outcome counter: dead-letters increment, success resets, threshold trips", () => {
  const rig = makeTestRig();
  const ep = rig.store.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
  const now = Date.now();

  assert.equal(rig.store.recordEndpointOutcome(ep.id, "dead", 3, now), false);
  assert.equal(rig.store.getEndpoint(ep.id)?.consecutiveFailures, 1);
  assert.equal(rig.store.recordEndpointOutcome(ep.id, "dead", 3, now), false);
  assert.equal(rig.store.getEndpoint(ep.id)?.disabled, false);

  // A success in between resets the run — the breaker counts *consecutive* failures.
  rig.store.recordEndpointOutcome(ep.id, "succeeded", 3, now);
  assert.equal(rig.store.getEndpoint(ep.id)?.consecutiveFailures, 0);

  rig.store.recordEndpointOutcome(ep.id, "dead", 3, now);
  rig.store.recordEndpointOutcome(ep.id, "dead", 3, now);
  assert.equal(rig.store.recordEndpointOutcome(ep.id, "dead", 3, now), true);
  const disabled = rig.store.getEndpoint(ep.id);
  assert.equal(disabled?.disabled, true);
  assert.equal(disabled?.disabledAt, now);
  assert.equal(disabled?.consecutiveFailures, 3);

  // Further dead-letters do not re-trip (already disabled).
  assert.equal(rig.store.recordEndpointOutcome(ep.id, "dead", 3, now), false);
});

test("threshold 0 never auto-disables", () => {
  const rig = makeTestRig();
  const ep = rig.store.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
  for (let i = 0; i < 5; i++) {
    assert.equal(rig.store.recordEndpointOutcome(ep.id, "dead", 0, Date.now()), false);
  }
  assert.equal(rig.store.getEndpoint(ep.id)?.disabled, false);
  assert.equal(rig.store.getEndpoint(ep.id)?.consecutiveFailures, 5);
});

test("disabled endpoint gets no new deliveries and pending ones wait", () => {
  const rig = makeTestRig();
  const ep = rig.store.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
  const first = rig.store.publishEvent("order.created", { n: 1 }, null);
  assert.equal(first.deliveries.length, 1);

  rig.store.setEndpointDisabled(ep.id, true, Date.now());
  // Pending delivery to a disabled endpoint is neither due nor claimable.
  assert.equal(rig.store.dueDeliveries(Date.now() + 60_000).length, 0);
  assert.equal(rig.store.claimNextDelivery("w1", Date.now() + 60_000, 1000), null);
  // New publishes are stored but not fanned out to the disabled endpoint.
  const second = rig.store.publishEvent("order.created", { n: 2 }, null);
  assert.equal(second.deliveries.length, 0);

  // Re-enabling resets the failure counter and work flows again.
  rig.store.recordEndpointOutcome(ep.id, "dead", 99, Date.now());
  const enabled = rig.store.setEndpointDisabled(ep.id, false, Date.now());
  assert.equal(enabled?.disabled, false);
  assert.equal(enabled?.consecutiveFailures, 0);
  assert.equal(rig.store.dueDeliveries(Date.now() + 60_000).length, 1);
  const third = rig.store.publishEvent("order.created", { n: 3 }, null);
  assert.equal(third.deliveries.length, 1);
});

test("setEndpointDisabled on an unknown endpoint returns null", () => {
  const rig = makeTestRig();
  assert.equal(rig.store.setEndpointDisabled("ep_nope", true, Date.now()), null);
});

test("end to end: repeated dead-letters auto-disable the endpoint", async () => {
  const receiver = await startReceiver(500);
  try {
    const rig = makeTestRig({ maxAttempts: 1, endpointFailureThreshold: 2 });
    const ep = rig.store.createEndpoint(receiver.url, ["*"]);

    rig.store.publishEvent("order.created", { n: 1 }, null);
    await drain(rig);
    assert.equal(rig.store.getEndpoint(ep.id)?.consecutiveFailures, 1);
    assert.equal(rig.store.getEndpoint(ep.id)?.disabled, false);

    rig.store.publishEvent("order.created", { n: 2 }, null);
    await drain(rig);
    assert.equal(rig.store.getEndpoint(ep.id)?.disabled, true);

    // Third event: stored, but no delivery is created for the disabled endpoint.
    const third = rig.store.publishEvent("order.created", { n: 3 }, null);
    assert.equal(third.deliveries.length, 0);
    assert.equal(rig.store.listDeliveries("dead").length, 2);
  } finally {
    await receiver.close();
  }
});

test("API: disable/enable endpoints, 404s, and no secret leakage", async () => {
  const rig = makeTestRig();
  const created = await rig.app.inject({
    method: "POST",
    url: "/endpoints",
    headers: authHeaders,
    payload: { url: "https://example.com/hook", eventTypes: ["*"] },
  });
  assert.equal(created.statusCode, 201);
  const endpoint = created.json() as { id: string };
  assert.equal((endpoint as Record<string, unknown>).disabled, false);

  const disabled = await rig.app.inject({
    method: "POST",
    url: `/endpoints/${endpoint.id}/disable`,
    headers: authHeaders,
  });
  assert.equal(disabled.statusCode, 200);
  const disabledBody = disabled.json() as Record<string, unknown>;
  assert.equal(disabledBody.disabled, true);
  assert.equal(disabledBody.secret, undefined);

  const enabled = await rig.app.inject({
    method: "POST",
    url: `/endpoints/${endpoint.id}/enable`,
    headers: authHeaders,
  });
  assert.equal(enabled.statusCode, 200);
  assert.equal((enabled.json() as Record<string, unknown>).disabled, false);

  for (const action of ["disable", "enable"]) {
    const missing = await rig.app.inject({
      method: "POST",
      url: `/endpoints/ep_missing/${action}`,
      headers: authHeaders,
    });
    assert.equal(missing.statusCode, 404);
  }
});

test("metrics expose disabled state per endpoint and as a Prometheus gauge", async () => {
  const rig = makeTestRig();
  const ep = rig.store.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
  rig.store.setEndpointDisabled(ep.id, true, Date.now());

  const snapshot = rig.store.metrics(Date.now());
  assert.equal(snapshot.perEndpoint[0]?.disabled, true);

  const res = await rig.app.inject({
    method: "GET",
    url: "/metrics?format=prometheus",
    headers: authHeaders,
  });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /relaypost_endpoints_disabled 1/);
});
