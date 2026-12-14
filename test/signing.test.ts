import assert from "node:assert/strict";
import { test } from "node:test";
import { generateSecret, signPayload, verifySignature } from "../src/signing.js";

test("sign then verify round-trips", () => {
  const secret = generateSecret();
  const body = JSON.stringify({ hello: "world" });
  const now = 1_700_000_000;
  const header = signPayload(secret, body, now);
  assert.equal(verifySignature(secret, body, header, 300, now), true);
});

test("tampered body fails verification", () => {
  const secret = generateSecret();
  const now = 1_700_000_000;
  const header = signPayload(secret, '{"amount":10}', now);
  assert.equal(verifySignature(secret, '{"amount":10000}', header, 300, now), false);
});

test("wrong secret fails verification", () => {
  const now = 1_700_000_000;
  const header = signPayload(generateSecret(), "{}", now);
  assert.equal(verifySignature(generateSecret(), "{}", header, 300, now), false);
});

test("stale timestamp is rejected (replay protection)", () => {
  const secret = generateSecret();
  const signedAt = 1_700_000_000;
  const header = signPayload(secret, "{}", signedAt);
  assert.equal(verifySignature(secret, "{}", header, 300, signedAt + 301), false);
  assert.equal(verifySignature(secret, "{}", header, 300, signedAt + 299), true);
});

test("malformed headers are rejected, not thrown", () => {
  const secret = generateSecret();
  for (const header of ["", "garbage", "t=abc,v1=xyz", "v1=deadbeef"]) {
    assert.equal(verifySignature(secret, "{}", header), false);
  }
});

test("secrets are unique and prefixed", () => {
  const a = generateSecret();
  const b = generateSecret();
  assert.notEqual(a, b);
  assert.ok(a.startsWith("whsec_"));
});
