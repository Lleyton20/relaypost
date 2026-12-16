/**
 * Packaging tests: the Dockerfile and Compose stack are part of the
 * product surface (a recruiter or operator runs them first), so their
 * safety properties are asserted like any other behaviour — pinned
 * base image, non-root user, healthcheck on the unauthenticated
 * /health route, no baked-in secrets, persistent database volume,
 * and a .dockerignore that keeps secrets and local state out of the
 * build context. These tests read the shipped files; they do not
 * require a Docker daemon.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, root), "utf8");

const dockerfile = read("Dockerfile");
const compose = read("docker-compose.yml");
const dockerignore = read(".dockerignore");

test("Dockerfile pins the Node 22 base image the project requires", () => {
  assert.match(dockerfile, /^FROM node:22/m);
});

test("Dockerfile runs as the unprivileged node user, never root", () => {
  assert.match(dockerfile, /^USER node$/m);
  assert.doesNotMatch(dockerfile, /^USER root$/m);
});

test("Dockerfile healthcheck polls the unauthenticated /health route", () => {
  assert.match(dockerfile, /HEALTHCHECK/);
  assert.match(dockerfile, /127\.0\.0\.1:3000\/health/);
});

test("Dockerfile bakes in no API key or endpoint secret", () => {
  assert.doesNotMatch(dockerfile, /RELAYPOST_API_KEY=\S+/);
  assert.doesNotMatch(dockerfile, /whsec_/);
});

test("Dockerfile persists SQLite on a volume outside the app directory", () => {
  assert.match(dockerfile, /VOLUME \["\/data"\]/);
  assert.match(dockerfile, /RELAYPOST_DB=\/data\/relaypost\.db/);
});

test("compose defines both the service and the demo receiver", () => {
  assert.match(compose, /^\s{2}relaypost:/m);
  assert.match(compose, /^\s{2}receiver:/m);
  assert.match(compose, /examples\/receiver\.ts/);
});

test("compose persists the database on a named volume", () => {
  assert.match(compose, /relaypost-data:\/data/);
  assert.match(compose, /^volumes:\n\s{2}relaypost-data:/m);
});

test("compose takes the API key from the environment with a dev default", () => {
  assert.match(compose, /RELAYPOST_API_KEY: \$\{RELAYPOST_API_KEY:-/);
});

test("compose scopes the SSRF private-endpoint opt-out to this stack", () => {
  // The receiver lives on the private container network, so the demo
  // stack opts out explicitly — the Dockerfile itself must not.
  assert.match(compose, /RELAYPOST_ALLOW_PRIVATE_ENDPOINTS: "1"/);
  assert.doesNotMatch(dockerfile, /ALLOW_PRIVATE_ENDPOINTS/);
});

test(".dockerignore keeps local state and secrets out of the build context", () => {
  for (const entry of ["node_modules", "*.db", ".env"]) {
    assert.ok(
      dockerignore.split("\n").some((line) => line.trim() === entry),
      `.dockerignore must list ${entry}`,
    );
  }
});
