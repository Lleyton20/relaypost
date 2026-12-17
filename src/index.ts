import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { Deliverer } from "./deliverer.js";
import { createLogger } from "./logger.js";
import { Store } from "./store.js";

const config = loadConfig();
const store = new Store(openDb(config.dbPath));
const log = createLogger();
const app = buildApp(store, config, log);

// The API tier only enqueues: publishing an event writes pending
// deliveries to the shared store, and standalone worker processes
// (`npm run worker`) claim and execute them. Single-process local runs
// can opt back into an embedded worker with RELAYPOST_INPROCESS_WORKER=1.
const deliverer = config.inProcessWorker
  ? new Deliverer(store, config, { log })
  : null;
deliverer?.start();

await app.listen({ port: config.port, host: "0.0.0.0" });
log("info", "listening", {
  port: config.port,
  dbPath: config.dbPath,
  inProcessWorker: config.inProcessWorker,
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    deliverer?.stop();
    await app.close();
    process.exit(0);
  });
}
