/**
 * Standalone delivery worker: `npm run worker`.
 *
 * Run any number of these against the same database file as the API.
 * The API only enqueues deliveries; workers claim them with a
 * time-limited lease (see Store.claimNextDelivery), deliver, and record
 * the outcome. If a worker is killed mid-delivery its lease expires and
 * another worker reclaims the job — delivery is at-least-once, and
 * receivers dedupe on the x-relaypost-event-id header.
 *
 * Scale out by starting more worker processes; scale back by stopping
 * them. No worker ever needs to know the others exist.
 */
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { Deliverer } from "./deliverer.js";
import { createLogger } from "./logger.js";
import { Store } from "./store.js";

const config = loadConfig();
const store = new Store(openDb(config.dbPath));
const log = createLogger();
const deliverer = new Deliverer(store, config, { log, distributed: true });

deliverer.start();
log("info", "worker_started", {
  workerId: deliverer.workerId,
  dbPath: config.dbPath,
  leaseMs: config.workerLeaseMs,
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // Stopping the poll loop is enough: any delivery this worker still
    // holds keeps its lease until it expires, then another worker
    // reclaims it. Nothing is lost by exiting immediately.
    deliverer.stop();
    log("info", "worker_stopped", { workerId: deliverer.workerId });
    process.exit(0);
  });
}
