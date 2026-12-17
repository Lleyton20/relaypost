/**
 * Distributed worker tests: several worker processes share one SQLite
 * store (WAL mode). Deliveries are claimed with an atomic, time-limited
 * lease, so two workers can never take the same job, a dead worker's
 * jobs are reclaimed when its lease expires, and a job that exhausts
 * its attempts lands in the dead-letter state.
 *
 * Two Store instances over one database *file* stand in for two
 * processes: each has its own connection, exactly like the real
 * API + worker topology. (:memory: cannot be shared across
 * connections, which is why these tests use a temp file.)
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, type Config } from "../src/config.js";
import { openDb } from "../src/db.js";
import { Deliverer } from "../src/deliverer.js";
import { Store } from "../src/store.js";

function tempDbPath(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "relaypost-worker-"));
  return {
    path: join(dir, "relaypost.db"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function workerConfig(dbPath: string, overrides: Partial<Config> = {}): Config {
  return loadConfig({
    apiKey: "test-api-key",
    dbPath,
    maxAttempts: 3,
    backoffBaseMs: 10,
    backoffCapMs: 100,
    pollIntervalMs: 5,
    allowPrivateEndpoints: true,
    ...overrides,
  });
}

test("two workers cannot claim the same job", () => {
  const { path, cleanup } = tempDbPath();
  try {
    const config = workerConfig(path);
    const storeA = new Store(openDb(path));
    const storeB = new Store(openDb(path));
    storeA.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
    const { deliveries } = storeA.publishEvent("order.created", {}, null);
    const deliveryId = deliveries[0]!.id;

    const now = Date.now();
    const claimedByA = storeA.claimNextDelivery("worker-a", now, 30_000);
    assert.ok(claimedByA);
    assert.equal(claimedByA.id, deliveryId);
    assert.equal(claimedByA.claimedBy, "worker-a");
    assert.equal(claimedByA.leaseExpiresAt, now + 30_000);

    // The second worker, on its own connection, finds nothing to take.
    assert.equal(storeB.claimNextDelivery("worker-b", now, 30_000), null);
    // And the job stays A's for the whole lease window.
    assert.equal(storeB.claimNextDelivery("worker-b", now + 29_999, 30_000), null);
    assert.equal(config.dbPath, path); // config sanity: both stores share the file
  } finally {
    cleanup();
  }
});

test("an expired lease is reclaimable by another worker", () => {
  const { path, cleanup } = tempDbPath();
  try {
    const storeA = new Store(openDb(path));
    const storeB = new Store(openDb(path));
    storeA.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
    const { deliveries } = storeA.publishEvent("order.created", {}, null);

    const t0 = Date.now();
    const first = storeA.claimNextDelivery("worker-a", t0, 1_000);
    assert.ok(first);
    assert.equal(first.id, deliveries[0]!.id);

    // Worker A dies (no heartbeat, no completion). Before the lease
    // lapses B still cannot take the job; after it lapses, B can.
    assert.equal(storeB.claimNextDelivery("worker-b", t0 + 999, 1_000), null);
    const reclaimed = storeB.claimNextDelivery("worker-b", t0 + 1_001, 1_000);
    assert.ok(reclaimed);
    assert.equal(reclaimed.id, deliveries[0]!.id);
    assert.equal(reclaimed.claimedBy, "worker-b");
    assert.equal(reclaimed.leaseExpiresAt, t0 + 1_001 + 1_000);
  } finally {
    cleanup();
  }
});

test("heartbeats renew the lease and keep other workers out", () => {
  const { path, cleanup } = tempDbPath();
  try {
    const storeA = new Store(openDb(path));
    const storeB = new Store(openDb(path));
    storeA.createEndpoint("http://127.0.0.1:9/hook", ["*"]);
    const { deliveries } = storeA.publishEvent("order.created", {}, null);
    const deliveryId = deliveries[0]!.id;

    const t0 = Date.now();
    assert.ok(storeA.claimNextDelivery("worker-a", t0, 1_000));
    // A renews just before expiry: the lease now runs to t0 + 1999.
    assert.equal(storeA.renewLease(deliveryId, "worker-a", t0 + 999, 1_000), true);
    assert.equal(storeB.claimNextDelivery("worker-b", t0 + 1_500, 1_000), null);
    // A worker that does not hold the lease cannot renew it.
    assert.equal(storeB.renewLease(deliveryId, "worker-b", t0 + 1_500, 1_000), false);
    // Once A stops renewing and the lease lapses, B takes over.
    assert.ok(storeB.claimNextDelivery("worker-b", t0 + 2_001, 1_000));
  } finally {
    cleanup();
  }
});

test("concurrent distributed workers split jobs with no overlap", async () => {
  const { path, cleanup } = tempDbPath();
  try {
    const config = workerConfig(path);
    const storeA = new Store(openDb(path));
    const storeB = new Store(openDb(path));
    storeA.createEndpoint("http://receiver.invalid/hook", ["*"]);
    const published = [
      storeA.publishEvent("order.created", { n: 1 }, null),
      storeA.publishEvent("order.created", { n: 2 }, null),
      storeA.publishEvent("order.created", { n: 3 }, null),
      storeA.publishEvent("order.created", { n: 4 }, null),
    ];
    const deliveryIds = published.map((p) => p.deliveries[0]!.id);

    // Both workers deliver through a stub receiver; the small delay
    // keeps both workers in flight at the same time.
    const attempted: string[] = [];
    const fetchFn = async (
      _url: unknown,
      init?: { headers?: Record<string, string> },
    ): Promise<Response> => {
      attempted.push(init?.headers?.["x-relaypost-delivery-id"] ?? "missing");
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response("ok", { status: 200 });
    };
    const workerA = new Deliverer(storeA, config, {
      distributed: true,
      workerId: "worker-a",
      fetchFn: fetchFn as never,
    });
    const workerB = new Deliverer(storeB, config, {
      distributed: true,
      workerId: "worker-b",
      fetchFn: fetchFn as never,
    });

    const [aCount, bCount] = await Promise.all([workerA.processDue(), workerB.processDue()]);

    assert.equal(aCount + bCount, 4);
    assert.ok(aCount > 0 && bCount > 0, "both workers did some of the work");
    // Every delivery attempted exactly once — no job was taken twice.
    assert.deepEqual([...attempted].sort(), [...deliveryIds].sort());
    for (const id of deliveryIds) {
      const delivery = storeA.getDelivery(id)!;
      assert.equal(delivery.status, "succeeded");
      assert.equal(delivery.claimedBy, null); // lease released on completion
    }
  } finally {
    cleanup();
  }
});

async function startReceiver(
  handler: () => number,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((_req, res) => {
    res.writeHead(handler());
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  return {
    url: `http://127.0.0.1:${address.port}/hook`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("distributed worker dead-letters after max attempts; replay still works", async () => {
  let healthy = false;
  const receiver = await startReceiver(() => (healthy ? 200 : 503));
  const { path, cleanup } = tempDbPath();
  try {
    const config = workerConfig(path, { maxAttempts: 3 });
    const store = new Store(openDb(path));
    store.createEndpoint(receiver.url, ["*"]);
    const { deliveries } = store.publishEvent("order.created", {}, null);
    const deliveryId = deliveries[0]!.id;
    const worker = new Deliverer(store, config, { distributed: true, workerId: "worker-a" });

    // Drain: fast-forward each scheduled retry, then let the worker claim.
    for (let round = 0; round < 10; round++) {
      const delivery = store.getDelivery(deliveryId)!;
      if (delivery.status === "dead") break;
      store.updateDelivery(deliveryId, {
        status: "pending",
        attempts: delivery.attempts,
        nextAttemptAt: 0,
      });
      await worker.processDue();
    }

    const dead = store.getDelivery(deliveryId)!;
    assert.equal(dead.status, "dead");
    assert.equal(dead.attempts, 3);
    assert.equal(dead.claimedBy, null);
    assert.equal(store.attemptsForDelivery(deliveryId).length, 3);

    // Operator replay returns the job to the pool; the worker delivers it.
    healthy = true;
    assert.ok(store.replayDelivery(deliveryId));
    await worker.processDue();
    assert.equal(store.getDelivery(deliveryId)!.status, "succeeded");
  } finally {
    cleanup();
    await receiver.close();
  }
});
