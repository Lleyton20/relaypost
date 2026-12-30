import assert from "node:assert/strict";
import { test } from "node:test";
import type { AlertFetchFn } from "../src/alerts.js";
import { makeTestRig } from "./helpers.js";

const ALERT_URL = "https://ops.example.com/relaypost-alerts";

function sampleAlert(endpointId = "ep_test") {
  return {
    type: "endpoint.auto_disabled" as const,
    endpointId,
    endpointUrl: "https://receiver.example.com/hook",
    consecutiveFailures: 3,
    failureThreshold: 3,
    disabledAt: "2026-12-29T12:00:00.000Z",
  };
}

interface CapturedCall {
  url: string;
  init: RequestInit;
}

/** A fetch stand-in that answers with each status in turn (last repeats). */
function sequenceFetch(statuses: number[]): { fetchFn: AlertFetchFn; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  let i = 0;
  const fetchFn = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const status = statuses[Math.min(i++, statuses.length - 1)] ?? 200;
    return status === 204 ? new Response(null, { status }) : new Response("", { status });
  }) as AlertFetchFn;
  return { fetchFn, calls };
}

const noSleep = async () => {};

test("outbox: enqueue persists the alert payload and starts pending, due immediately", () => {
  const rig = makeTestRig();
  const now = 1_766_000_000_000;
  const record = rig.store.enqueueAlert(sampleAlert(), now);
  assert.equal(record.status, "pending");
  assert.equal(record.attempts, 0);
  assert.equal(record.nextAttemptAt, now);
  assert.deepEqual(record.alert, sampleAlert());

  const reloaded = rig.store.getAlert(record.id);
  assert.deepEqual(reloaded, record, "the row round-trips through the database unchanged");
  assert.deepEqual(
    rig.store.dueAlerts(now).map((r) => r.id),
    [record.id],
  );
  assert.deepEqual(rig.store.dueAlerts(now - 1), [], "not due before its scheduled time");
});

test("outbox: a breaker trip writes the row before sending and marks it sent", async () => {
  const { fetchFn, calls } = sequenceFetch([200]);
  const rig = makeTestRig(
    { maxAttempts: 1, endpointFailureThreshold: 1, alertWebhookUrl: ALERT_URL },
    { alertFetchFn: fetchFn, alertSleep: noSleep },
  );
  const ep = rig.store.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
  rig.store.publishEvent("order.created", { n: 1 }, null);
  await rig.deliverer.processDue();

  assert.equal(calls.length, 1);
  const rows = rig.store.listAlerts();
  assert.equal(rows.length, 1, "exactly one outbox row for the one trip");
  assert.equal(rows[0]?.status, "sent");
  assert.equal(rows[0]?.attempts, 1);
  assert.equal(rows[0]?.endpointId, ep.id);
  assert.equal(rows[0]?.alert.endpointUrl, ep.url);
  assert.equal(rows[0]?.lastStatusCode, 200);
  assert.equal(rows[0]?.lastError, null);
  assert.deepEqual(rig.store.listAlerts("pending"), [], "nothing left to resume");
});

test("outbox: an actively rejected alert (400) is dead after one POST, budget unspent", async () => {
  const { fetchFn, calls } = sequenceFetch([400, 200]);
  const rig = makeTestRig(
    {
      maxAttempts: 1,
      endpointFailureThreshold: 1,
      alertWebhookUrl: ALERT_URL,
      alertMaxAttempts: 3,
    },
    { alertFetchFn: fetchFn, alertSleep: noSleep },
  );
  const ep = rig.store.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
  rig.store.publishEvent("order.created", { n: 1 }, null);
  await rig.deliverer.processDue();

  assert.equal(calls.length, 1, "a 400 is never re-sent, even from the outbox");
  const rows = rig.store.listAlerts("dead");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.attempts, 1);
  assert.equal(rows[0]?.lastStatusCode, 400);
});

test("outbox: exhausted transient failures end dead with the cumulative attempt count", async () => {
  const { fetchFn, calls } = sequenceFetch([500]);
  const rig = makeTestRig(
    {
      maxAttempts: 1,
      endpointFailureThreshold: 1,
      alertWebhookUrl: ALERT_URL,
      alertMaxAttempts: 2,
      alertBackoffBaseMs: 10,
      alertBackoffCapMs: 100,
    },
    { alertFetchFn: fetchFn, alertSleep: noSleep },
  );
  rig.store.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
  rig.store.publishEvent("order.created", { n: 1 }, null);
  await rig.deliverer.processDue();

  assert.equal(calls.length, 2, "the persisted budget is 2 total POSTs");
  const rows = rig.store.listAlerts("dead");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.attempts, 2);
  assert.equal(rows[0]?.lastStatusCode, 500);
  assert.equal(rig.store.listDeliveries("dead").length, 1, "delivery outcome unchanged");
});

test("outbox: an alert left pending by a dead process is resumed by a new worker", async () => {
  // Process 1 enqueues the alert (the breaker tripped) and dies before
  // any POST — the row is all that survives, exactly like a real crash
  // between the trip and the send.
  const rig = makeTestRig({ alertWebhookUrl: ALERT_URL }, { alertSleep: noSleep });
  const record = rig.store.enqueueAlert(sampleAlert(), Date.now());
  assert.equal(rig.store.listAlerts("pending").length, 1);

  // Process 2: a fresh Deliverer over the same store drains the outbox.
  const { fetchFn, calls } = sequenceFetch([200]);
  const { Deliverer } = await import("../src/deliverer.js");
  const resumed = new Deliverer(rig.store, rig.config, { alertFetchFn: fetchFn });
  const attempted = await resumed.processDueAlerts();
  assert.equal(attempted, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), sampleAlert());
  assert.equal(rig.store.getAlert(record.id)?.status, "sent");

  // And it is not sent twice: a later drain finds nothing pending.
  assert.equal(await resumed.processDueAlerts(), 0);
  assert.equal(calls.length, 1);
});

test("outbox: a resumed transient failure reschedules in the row and spends its remaining budget later", async () => {
  let fakeNow = 1_766_000_000_000;
  const { fetchFn, calls } = sequenceFetch([500, 200]);
  const rig = makeTestRig(
    {
      alertWebhookUrl: ALERT_URL,
      alertMaxAttempts: 3,
      alertBackoffBaseMs: 1000,
      alertBackoffCapMs: 30_000,
    },
    { alertFetchFn: fetchFn, now: () => fakeNow, random: () => 0.5 },
  );
  const record = rig.store.enqueueAlert(sampleAlert(), fakeNow);

  // First drain: one POST, a 500, and the row — not a timer — holds the
  // retry schedule: attempts 1, due again after backoffDelayMs(1) = 500.
  assert.equal(await rig.deliverer.processDueAlerts(), 1);
  const afterFirst = rig.store.getAlert(record.id);
  assert.equal(afterFirst?.status, "pending");
  assert.equal(afterFirst?.attempts, 1);
  assert.equal(afterFirst?.nextAttemptAt, fakeNow + 500);
  assert.equal(afterFirst?.lastStatusCode, 500);

  // Not due yet: a tick before the scheduled time sends nothing.
  assert.equal(await rig.deliverer.processDueAlerts(), 0);
  assert.equal(calls.length, 1);

  // Once due, the next tick spends the second POST and the alert lands.
  fakeNow += 500;
  assert.equal(await rig.deliverer.processDueAlerts(), 1);
  assert.equal(calls.length, 2);
  const done = rig.store.getAlert(record.id);
  assert.equal(done?.status, "sent");
  assert.equal(done?.attempts, 2, "attempts are cumulative across drains");
});

test("outbox: processDue also resumes pending alerts, and sends nothing when unconfigured", async () => {
  const { fetchFn, calls } = sequenceFetch([200]);
  const rig = makeTestRig(
    { alertWebhookUrl: ALERT_URL },
    { alertFetchFn: fetchFn, alertSleep: noSleep },
  );
  rig.store.enqueueAlert(sampleAlert(), Date.now());
  await rig.deliverer.processDue();
  assert.equal(calls.length, 1, "a normal worker tick drains the outbox too");
  assert.equal(rig.store.listAlerts("pending").length, 0);

  const unconfigured = makeTestRig({}, { alertFetchFn: fetchFn });
  unconfigured.store.enqueueAlert(sampleAlert(), Date.now());
  assert.equal(await unconfigured.deliverer.processDueAlerts(), 0);
  assert.equal(calls.length, 1, "no POST is attempted without an alert URL");
  assert.equal(
    unconfigured.store.listAlerts("pending").length,
    1,
    "the row stays pending for a process that is configured",
  );
});
