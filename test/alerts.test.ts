import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildEndpointDisabledAlert,
  isRetryableAlertFailure,
  sendEndpointDisabledAlert,
  sendEndpointDisabledAlertWithRetries,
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

function recordingSleep(): { sleep: (ms: number) => Promise<void>; delays: number[] } {
  const delays: number[] = [];
  return {
    delays,
    sleep: async (ms: number) => {
      delays.push(ms);
    },
  };
}

test("single send reports attempts: 1", async () => {
  const { fetchFn } = capturingFetch();
  const result = await sendEndpointDisabledAlert(sampleAlert(), { url: ALERT_URL, fetchFn });
  assert.equal(result.attempts, 1);
});

test("retry classification: network, 429 and 5xx retry; other 4xx and success do not", () => {
  const base = { delivered: false, error: "x", attempts: 1 };
  assert.equal(isRetryableAlertFailure({ ...base, statusCode: null }), true);
  assert.equal(isRetryableAlertFailure({ ...base, statusCode: 429 }), true);
  assert.equal(isRetryableAlertFailure({ ...base, statusCode: 500 }), true);
  assert.equal(isRetryableAlertFailure({ ...base, statusCode: 503 }), true);
  assert.equal(isRetryableAlertFailure({ ...base, statusCode: 400 }), false);
  assert.equal(isRetryableAlertFailure({ ...base, statusCode: 401 }), false);
  assert.equal(isRetryableAlertFailure({ ...base, statusCode: 404 }), false);
  assert.equal(
    isRetryableAlertFailure({ delivered: true, statusCode: 200, error: null, attempts: 1 }),
    false,
  );
});

test("retries: 500, 500, then 200 delivers on the third attempt with jittered backoff", async () => {
  const { fetchFn, calls } = sequenceFetch([500, 500, 200]);
  const { sleep, delays } = recordingSleep();
  const retries: number[] = [];
  const result = await sendEndpointDisabledAlertWithRetries(sampleAlert(), {
    url: ALERT_URL,
    fetchFn,
    sleep,
    maxAttempts: 3,
    backoffBaseMs: 100,
    backoffCapMs: 10_000,
    random: () => 0.5,
    onRetry: (info) => retries.push(info.nextAttempt),
  });
  assert.equal(result.delivered, true);
  assert.equal(result.statusCode, 200);
  assert.equal(result.attempts, 3);
  assert.equal(calls.length, 3);
  // backoffDelayMs: attempt 1 → floor(0.5 * 100) = 50; attempt 2 → floor(0.5 * 200) = 100.
  assert.deepEqual(delays, [50, 100]);
  assert.deepEqual(retries, [2, 3]);
});

test("retries: a 400 rejection is not re-sent", async () => {
  const { fetchFn, calls } = sequenceFetch([400, 200]);
  const { sleep, delays } = recordingSleep();
  const result = await sendEndpointDisabledAlertWithRetries(sampleAlert(), {
    url: ALERT_URL,
    fetchFn,
    sleep,
    maxAttempts: 3,
  });
  assert.equal(result.delivered, false);
  assert.equal(result.statusCode, 400);
  assert.equal(result.attempts, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(delays, []);
});

test("retries: exhausted budget returns the last failure with the real attempt count", async () => {
  const failingFetch = (async () => {
    throw new Error("alert receiver down");
  }) as AlertFetchFn;
  const { sleep, delays } = recordingSleep();
  const result = await sendEndpointDisabledAlertWithRetries(sampleAlert(), {
    url: ALERT_URL,
    fetchFn: failingFetch,
    sleep,
    maxAttempts: 3,
    backoffBaseMs: 10,
    backoffCapMs: 100,
    random: () => 0,
  });
  assert.equal(result.delivered, false);
  assert.equal(result.statusCode, null);
  assert.equal(result.attempts, 3);
  assert.deepEqual(delays, [0, 0]);
});

test("retries: maxAttempts 1 means a single POST, and an invalid budget is refused", async () => {
  const { fetchFn, calls } = sequenceFetch([500, 200]);
  const { sleep } = recordingSleep();
  const result = await sendEndpointDisabledAlertWithRetries(sampleAlert(), {
    url: ALERT_URL,
    fetchFn,
    sleep,
    maxAttempts: 1,
  });
  assert.equal(result.delivered, false);
  assert.equal(result.attempts, 1);
  assert.equal(calls.length, 1);
  await assert.rejects(
    sendEndpointDisabledAlertWithRetries(sampleAlert(), {
      url: ALERT_URL,
      fetchFn,
      sleep,
      maxAttempts: 0,
    }),
    /maxAttempts/,
  );
});

test("config: alert retry settings default to 3 attempts and parse env overrides", () => {
  const names = [
    "RELAYPOST_ALERT_MAX_ATTEMPTS",
    "RELAYPOST_ALERT_BACKOFF_BASE_MS",
    "RELAYPOST_ALERT_BACKOFF_CAP_MS",
  ] as const;
  const saved = names.map((n) => process.env[n]);
  try {
    for (const n of names) delete process.env[n];
    const defaults = loadConfig();
    assert.equal(defaults.alertMaxAttempts, 3);
    assert.equal(defaults.alertBackoffBaseMs, 1000);
    assert.equal(defaults.alertBackoffCapMs, 30_000);
    process.env.RELAYPOST_ALERT_MAX_ATTEMPTS = "5";
    assert.equal(loadConfig().alertMaxAttempts, 5);
    process.env.RELAYPOST_ALERT_MAX_ATTEMPTS = "0";
    assert.throws(() => loadConfig(), /RELAYPOST_ALERT_MAX_ATTEMPTS/);
  } finally {
    names.forEach((n, i) => {
      if (saved[i] === undefined) delete process.env[n];
      else process.env[n] = saved[i];
    });
  }
});

test("deliverer retries a transient alert failure and still dead-letters the delivery", async () => {
  const { fetchFn, calls } = sequenceFetch([500, 200]);
  const { sleep, delays } = recordingSleep();
  const rig = makeTestRig(
    {
      maxAttempts: 1,
      endpointFailureThreshold: 1,
      alertWebhookUrl: ALERT_URL,
      alertMaxAttempts: 3,
      alertBackoffBaseMs: 10,
      alertBackoffCapMs: 100,
    },
    { alertFetchFn: fetchFn, alertSleep: sleep },
  );
  const ep = rig.store.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
  rig.store.publishEvent("order.created", { n: 1 }, null);
  const attempted = await rig.deliverer.processDue();
  assert.equal(attempted, 1);
  assert.equal(rig.store.getEndpoint(ep.id)?.disabled, true);
  assert.equal(rig.store.listDeliveries("dead").length, 1);
  assert.equal(calls.length, 2, "one failed alert POST plus one successful retry");
  assert.equal(delays.length, 1);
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
