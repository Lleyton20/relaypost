import assert from "node:assert/strict";
import { test } from "node:test";
import { isPublicIp, validateEndpointUrl } from "../src/ssrf.js";
import { authHeaders, makeTestRig } from "./helpers.js";

const PUBLIC = "93.184.216.34"; // example.com's well-known public address

test("isPublicIp classifies IPv4 ranges", () => {
  for (const ip of ["8.8.8.8", PUBLIC, "1.1.1.1", "172.32.0.1", "100.128.0.1"]) {
    assert.equal(isPublicIp(ip), true, ip);
  }
  for (const ip of [
    "127.0.0.1", // loopback
    "10.0.0.5", // private
    "172.16.0.5", // private
    "172.31.255.255", // private (top of /12)
    "192.168.1.1", // private
    "169.254.169.254", // link-local / cloud metadata
    "100.64.0.1", // CGNAT
    "0.0.0.0", // unspecified
    "224.0.0.1", // multicast
    "192.0.2.1", // TEST-NET-1 documentation
    "198.51.100.1", // TEST-NET-2 documentation
    "203.0.113.1", // TEST-NET-3 documentation
    "255.255.255.255", // broadcast
  ]) {
    assert.equal(isPublicIp(ip), false, ip);
  }
});

test("isPublicIp classifies IPv6 ranges, including IPv4-mapped", () => {
  assert.equal(isPublicIp("2001:4860:4860::8888"), true);
  assert.equal(isPublicIp("2606:4700:4700::1111"), true);
  for (const ip of [
    "::1", // loopback
    "::", // unspecified
    "fe80::1", // link-local
    "fd00::1", // unique local
    "fc00::1", // unique local
    "ff02::1", // multicast
    "2001:db8::1", // documentation
    "::ffff:127.0.0.1", // IPv4-mapped loopback
    "::ffff:10.0.0.1", // IPv4-mapped private
  ]) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  assert.equal(isPublicIp("::ffff:8.8.8.8"), true); // mapped public stays public
  assert.equal(isPublicIp("not-an-ip"), false); // fail closed
});

test("validateEndpointUrl blocks literal private IPs and local names", async () => {
  const noDns = async () => {
    throw new Error("resolver must not be called for IP literals");
  };
  for (const url of [
    "http://169.254.169.254/latest/meta-data",
    "http://127.0.0.1:3000/admin",
    "http://[::1]/admin",
    "http://localhost:4000/hook",
    "http://printer.local/hook",
    "https://user:pass@example.com/hook", // credentials
    "ftp://example.com/hook", // wrong scheme
  ]) {
    const check = await validateEndpointUrl(url, { resolveFn: noDns });
    assert.equal(check.ok, false, url);
  }
  const ok = await validateEndpointUrl(`http://${PUBLIC}/hook`, { resolveFn: noDns });
  assert.equal(ok.ok, true);
});

test("validateEndpointUrl rejects hostnames resolving to any private address", async () => {
  const mixed = async () => [PUBLIC, "10.0.0.5"];
  const check = await validateEndpointUrl("https://hooks.example.com/", { resolveFn: mixed });
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.error, /non-public/);

  const publicOnly = async () => [PUBLIC];
  const ok = await validateEndpointUrl("https://hooks.example.com/", { resolveFn: publicOnly });
  assert.equal(ok.ok, true);

  const failing = async () => {
    throw new Error("ENOTFOUND");
  };
  const dnsFail = await validateEndpointUrl("https://nope.example.com/", { resolveFn: failing });
  assert.equal(dnsFail.ok, false); // fail closed on DNS errors
});

test("allowPrivateEndpoints opts out of IP checks but not scheme/credential rules", async () => {
  const local = await validateEndpointUrl("http://127.0.0.1:4000/hook", {
    allowPrivateEndpoints: true,
  });
  assert.equal(local.ok, true);
  const creds = await validateEndpointUrl("https://user:pass@example.com/hook", {
    allowPrivateEndpoints: true,
  });
  assert.equal(creds.ok, false);
});

test("POST /endpoints enforces SSRF rules under the production default", async () => {
  const resolveFn = async (host: string) =>
    host === "hooks.example.com" ? [PUBLIC] : ["192.168.0.10"];
  const { app } = makeTestRig({ allowPrivateEndpoints: false }, {}, { resolveFn });

  const blockedLiteral = await app.inject({
    method: "POST",
    url: "/endpoints",
    headers: authHeaders,
    payload: { url: "http://169.254.169.254/latest/meta-data" },
  });
  assert.equal(blockedLiteral.statusCode, 400);

  const blockedDns = await app.inject({
    method: "POST",
    url: "/endpoints",
    headers: authHeaders,
    payload: { url: "https://internal.example.com/hook" },
  });
  assert.equal(blockedDns.statusCode, 400);
  assert.match(blockedDns.json().error, /non-public/);

  const allowed = await app.inject({
    method: "POST",
    url: "/endpoints",
    headers: authHeaders,
    payload: { url: "https://hooks.example.com/hook" },
  });
  assert.equal(allowed.statusCode, 201);
  await app.close();
});

test("delivery is blocked when DNS rebinds to a private address after registration", async () => {
  let fetchCalls = 0;
  const fetchFn = async () => {
    fetchCalls += 1;
    return new Response("ok", { status: 200 });
  };
  // The store row is created directly (as a pre-SSRF endpoint would have
  // been); the deliverer's per-attempt re-check is what stops the call.
  const { store, deliverer } = makeTestRig(
    { allowPrivateEndpoints: false },
    { fetchFn, resolveFn: async () => ["169.254.169.254"] },
  );
  const endpoint = store.createEndpoint("https://hooks.example.com/hook", ["*"]);
  const { deliveries } = store.publishEvent("order.created", { orderId: 1 }, null);
  assert.equal(deliveries[0]!.endpointId, endpoint.id);

  await deliverer.processDue();
  assert.equal(fetchCalls, 0); // the request never left the process
  const attempts = store.attemptsForDelivery(deliveries[0]!.id);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]!.statusCode, null);
  assert.match(attempts[0]!.error ?? "", /ssrf_blocked/);
});

test("deliverer does not follow redirects (3xx recorded as a failed attempt)", async () => {
  let seenInit: RequestInit | undefined;
  const fetchFn = async (_url: unknown, init?: RequestInit) => {
    seenInit = init;
    return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
  };
  const { store, deliverer } = makeTestRig(
    { allowPrivateEndpoints: false },
    { fetchFn, resolveFn: async () => [PUBLIC] },
  );
  store.createEndpoint("https://hooks.example.com/hook", ["*"]);
  const { deliveries } = store.publishEvent("order.created", { orderId: 2 }, null);

  await deliverer.processDue();
  assert.equal(seenInit?.redirect, "manual");
  const attempts = store.attemptsForDelivery(deliveries[0]!.id);
  assert.equal(attempts[0]!.statusCode, 302);
  assert.equal(store.getDelivery(deliveries[0]!.id)?.status, "pending"); // retry scheduled
});
