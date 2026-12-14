import assert from "node:assert/strict";
import { test } from "node:test";
import { authHeaders, makeTestRig } from "./helpers.js";

test("health is public, everything else requires the API key", async () => {
  const { app } = makeTestRig();
  const health = await app.inject({ method: "GET", url: "/health" });
  assert.equal(health.statusCode, 200);

  for (const url of ["/endpoints", "/deliveries"]) {
    const noKey = await app.inject({ method: "GET", url });
    assert.equal(noKey.statusCode, 401, `${url} without key`);
    const wrongKey = await app.inject({
      method: "GET",
      url,
      headers: { "x-api-key": "wrong" },
    });
    assert.equal(wrongKey.statusCode, 401, `${url} with wrong key`);
    const ok = await app.inject({ method: "GET", url, headers: authHeaders });
    assert.equal(ok.statusCode, 200, `${url} with correct key`);
  }
  await app.close();
});

test("registering an endpoint returns a secret once; lists hide it", async () => {
  const { app } = makeTestRig();
  const created = await app.inject({
    method: "POST",
    url: "/endpoints",
    headers: authHeaders,
    payload: { url: "https://example.com/hooks", eventTypes: ["order.created"] },
  });
  assert.equal(created.statusCode, 201);
  const endpoint = created.json();
  assert.ok(endpoint.id.startsWith("ep_"));
  assert.ok(endpoint.secret.startsWith("whsec_"));

  const list = await app.inject({ method: "GET", url: "/endpoints", headers: authHeaders });
  assert.equal(list.json().length, 1);
  assert.equal(list.json()[0].secret, undefined);
  await app.close();
});

test("invalid endpoint registrations are rejected", async () => {
  const { app } = makeTestRig();
  for (const payload of [
    {},
    { url: "not-a-url" },
    { url: "ftp://example.com" },
    { url: "https://example.com", eventTypes: [] },
    { url: "https://example.com", eventTypes: [""] },
  ]) {
    const res = await app.inject({
      method: "POST",
      url: "/endpoints",
      headers: authHeaders,
      payload,
    });
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
  }
  await app.close();
});

test("publishing fans out only to subscribed endpoints", async () => {
  const { app, store } = makeTestRig();
  store.createEndpoint("https://a.example.com", ["order.created"]);
  store.createEndpoint("https://b.example.com", ["user.signup"]);
  store.createEndpoint("https://c.example.com", ["*"]);

  const res = await app.inject({
    method: "POST",
    url: "/events",
    headers: authHeaders,
    payload: { type: "order.created", payload: { orderId: 42 } },
  });
  assert.equal(res.statusCode, 202);
  assert.equal(res.json().deliveries.length, 2); // a + wildcard c, not b
  await app.close();
});

test("idempotency key deduplicates event publishes", async () => {
  const { app, store } = makeTestRig();
  store.createEndpoint("https://a.example.com", ["*"]);
  const publish = () =>
    app.inject({
      method: "POST",
      url: "/events",
      headers: { ...authHeaders, "idempotency-key": "order-42-created" },
      payload: { type: "order.created", payload: { orderId: 42 } },
    });

  const first = await publish();
  const second = await publish();
  assert.equal(first.statusCode, 202);
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().deduplicated, true);
  assert.equal(second.json().event.id, first.json().event.id);
  assert.equal(store.listDeliveries().length, 1); // no duplicate delivery
  await app.close();
});

test("publishing without type or payload is rejected", async () => {
  const { app } = makeTestRig();
  for (const payload of [{}, { type: "x" }, { payload: {} }]) {
    const res = await app.inject({
      method: "POST",
      url: "/events",
      headers: authHeaders,
      payload,
    });
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
  }
  await app.close();
});

test("replaying a non-dead delivery conflicts; unknown ids 404", async () => {
  const { app, store } = makeTestRig();
  store.createEndpoint("https://a.example.com", ["*"]);
  const { deliveries } = store.publishEvent("order.created", {}, null);

  const replayPending = await app.inject({
    method: "POST",
    url: `/deliveries/${deliveries[0]!.id}/replay`,
    headers: authHeaders,
  });
  assert.equal(replayPending.statusCode, 409);

  for (const url of ["/deliveries/nope", "/events/nope", "/endpoints/nope"]) {
    const res = await app.inject({ method: "GET", url, headers: authHeaders });
    assert.equal(res.statusCode, 404, url);
  }
  await app.close();
});
