import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildEndpointDisabledAlert,
  sendEndpointDisabledAlert,
  type AlertFetchFn,
} from "../src/alerts.js";
import { loadConfig } from "../src/config.js";
import { verifySignature } from "../src/signing.js";
import { makeTestRig } from "./helpers.js";

const ALERT_URL = "https://ops.example.com/relaypost-alerts";

function sampleAlert() {
  return {
    type: "endpoint.auto_disabled" as const,
    endpointId: "ep_test",
    endpointUrl: "https://receiver.example.com/hook",
    consecutiveFailures: 3,
    failureThreshold: 3,
    disabledAt: "2026-12-20T12:00:00.000Z",
  };
}

interface CapturedCall {
  url: string;
  init: RequestInit;
}

/** A fetch stand-in that records its call and answers with `status`. */
function capturingFetch(status = 200): { fetchFn: AlertFetchFn; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fetchFn = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    // A 204 response must carry a null body or undici refuses to build it.
    return status === 204 ? new Response(null, { status }) : new Response("", { status });
  }) as AlertFetchFn;
  return { fetchFn, calls };
}

test("alert payload carries operator facts only — no payload, no secret", () => {
  const rig = makeTestRig();
  const ep = rig.store.createEndpoint("https://receiver.example.com/hook", ["*"]);
  rig.store.recordEndpointOutcome(ep.id, "dead", 3, Date.now());
  rig.store.recordEndpointOutcome(ep.id, "dead", 3, Date.now());
  const now = Date.now();
  rig.store.recordEndpointOutcome(ep.id, "dead", 3, now);
  const disabled = rig.store.getEndpoint(ep.id);
  assert.ok(disabled);

  const alert = buildEndpointDisabledAlert(disabled, 3, now);
  assert.equal(alert.type, "endpoint.auto_disabled");
  assert.equal(alert.endpointId, ep.id);
  assert.equal(alert.endpointUrl, ep.url);
  assert.equal(alert.consecutiveFailures, 3);
  assert.equal(alert.failureThreshold, 3);
  assert.equal(alert.disabledAt, new Date(now).toISOString());
  const serialized = JSON.stringify(alert);
  assert.ok(!serialized.includes(ep.secret), "alert must never carry the signing secret");
  assert.ok(!("payload" in alert) && !("data" in alert), "alert carries no event payload");
});

test("send posts JSON to the configured URL and reports 2xx as delivered", async () => {
  const { fetchFn, calls } = capturingFetch(204);
  const result = await sendEndpointDisabledAlert(sampleAlert(), {
    url: ALERT_URL,
    fetchFn,
    now: () => 1_766_000_000_000,
  });
  assert.equal(result.delivered, true);
  assert.equal(result.statusCode, 204);
  assert.equal(result.error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, ALERT_URL);
  assert.equal(calls[0]?.init.method, "POST");
  assert.equal(calls[0]?.init.redirect, "manual");
  const headers = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers["x-relaypost-alert-type"], "endpoint.auto_disabled");
  assert.equal(headers["x-relaypost-signature"], undefined, "unsigned when no secret is set");
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), sampleAlert());
});

test("send signs the alert when a secret is configured, verifiable by receivers", async () => {
  const { fetchFn, calls } = capturingFetch();
  const secret = "alert-test-secret";
  const nowMs = 1_766_000_000_000;
  const result = await sendEndpointDisabledAlert(sampleAlert(), {
    url: ALERT_URL,
    secret,
    fetchFn,
    now: () => nowMs,
  });
  assert.equal(result.delivered, true);
  const headers = calls[0]?.init.headers as Record<string, string>;
  const signature = headers["x-relaypost-signature"];
  assert.ok(signature);
  assert.equal(
    verifySignature(secret, String(calls[0]?.init.body), signature, 300, Math.floor(nowMs / 1000)),
    true,
  );
  assert.equal(
    verifySignature("wrong-secret", String(calls[0]?.init.body), signature, 300, Math.floor(nowMs / 1000)),
    false,
  );
});

test("send never throws: non-2xx and network errors come back as results", async () => {
  const { fetchFn } = capturingFetch(500);
  const httpResult = await sendEndpointDisabledAlert(sampleAlert(), { url: ALERT_URL, fetchFn });
  assert.equal(httpResult.delivered, false);
  assert.equal(httpResult.statusCode, 500);
  assert.match(httpResult.error ?? "", /500/);

  const failingFetch = (async () => {
    throw new Error("connection refused");
  }) as AlertFetchFn;
  const netResult = await sendEndpointDisabledAlert(sampleAlert(), {
    url: ALERT_URL,
    fetchFn: failingFetch,
  });
  assert.equal(netResult.delivered, false);
  assert.equal(netResult.statusCode, null);
  assert.match(netResult.error ?? "", /connection refused/);
});

test("config: alert URL must be http(s) when set, and defaults to null", () => {
  const savedUrl = process.env.RELAYPOST_ALERT_WEBHOOK_URL;
  try {
    delete process.env.RELAYPOST_ALERT_WEBHOOK_URL;
    assert.equal(loadConfig().alertWebhookUrl, null);
    process.env.RELAYPOST_ALERT_WEBHOOK_URL = "not a url";
    assert.throws(() => loadConfig(), /RELAYPOST_ALERT_WEBHOOK_URL/);
    process.env.RELAYPOST_ALERT_WEBHOOK_URL = "ftp://ops.example.com/alerts";
    assert.throws(() => loadConfig(), /RELAYPOST_ALERT_WEBHOOK_URL/);
    process.env.RELAYPOST_ALERT_WEBHOOK_URL = ALERT_URL;
    assert.equal(loadConfig().alertWebhookUrl, ALERT_URL);
  } finally {
    if (savedUrl === undefined) delete process.env.RELAYPOST_ALERT_WEBHOOK_URL;
    else process.env.RELAYPOST_ALERT_WEBHOOK_URL = savedUrl;
  }
});

test("deliverer alerts exactly once when the breaker trips, and the delivery still dead-letters", async () => {
  const { fetchFn, calls } = capturingFetch();
  const rig = makeTestRig(
    {
      maxAttempts: 1,
      endpointFailureThreshold: 1,
      alertWebhookUrl: ALERT_URL,
      alertWebhookSecret: "alert-test-secret",
    },
    { alertFetchFn: fetchFn },
  );
  const ep = rig.store.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
  rig.store.publishEvent("order.created", { n: 1 }, null);

  const attempted = await rig.deliverer.processDue();
  assert.equal(attempted, 1);
  assert.equal(rig.store.getEndpoint(ep.id)?.disabled, true);
  assert.equal(rig.store.listDeliveries("dead").length, 1);
  assert.equal(calls.length, 1, "one alert for the one trip");
  const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
  assert.equal(body.type, "endpoint.auto_disabled");
  assert.equal(body.endpointId, ep.id);
  assert.equal(body.consecutiveFailures, 1);

  // A second dead-letter while already disabled does not alert again.
  rig.store.recordEndpointOutcome(ep.id, "dead", 1, Date.now());
  assert.equal(calls.length, 1);
});

test("deliverer sends no alert when no alert webhook is configured", async () => {
  const { fetchFn, calls } = capturingFetch();
  const rig = makeTestRig(
    { maxAttempts: 1, endpointFailureThreshold: 1 },
    { alertFetchFn: fetchFn },
  );
  const ep = rig.store.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
  rig.store.publishEvent("order.created", { n: 1 }, null);
  await rig.deliverer.processDue();
  assert.equal(rig.store.getEndpoint(ep.id)?.disabled, true);
  assert.equal(calls.length, 0);
});

test("a failing alert receiver does not change the delivery outcome", async () => {
  const failingFetch = (async () => {
    throw new Error("alert receiver down");
  }) as AlertFetchFn;
  const rig = makeTestRig(
    { maxAttempts: 1, endpointFailureThreshold: 1, alertWebhookUrl: ALERT_URL },
    { alertFetchFn: failingFetch },
  );
  const ep = rig.store.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
  rig.store.publishEvent("order.created", { n: 1 }, null);
  const attempted = await rig.deliverer.processDue();
  assert.equal(attempted, 1);
  assert.equal(rig.store.getEndpoint(ep.id)?.disabled, true);
  assert.equal(rig.store.listDeliveries("dead").length, 1);
});
