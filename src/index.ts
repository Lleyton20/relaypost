import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { Deliverer } from "./deliverer.js";
import { createLogger } from "./logger.js";
import { Store } from "./store.js";

const config = loadConfig();
const store = new Store(openDb(config.dbPath));
const log = createLogger();
const deliverer = new Deliverer(store, config, { log });
const app = buildApp(store, config, log);

deliverer.start();
await app.listen({ port: config.port, host: "0.0.0.0" });
log("info", "listening", { port: config.port, dbPath: config.dbPath });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    deliverer.stop();
    await app.close();
    process.exit(0);
  });
}
