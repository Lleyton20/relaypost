import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { Deliverer } from "./deliverer.js";
import { Store } from "./store.js";

const config = loadConfig();
const store = new Store(openDb(config.dbPath));
const deliverer = new Deliverer(store, config, {
  log: (message) => console.log(`[relaypost] ${message}`),
});
const app = buildApp(store, config);

deliverer.start();
await app.listen({ port: config.port, host: "0.0.0.0" });
console.log(`[relaypost] listening on http://localhost:${config.port} (db: ${config.dbPath})`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    deliverer.stop();
    await app.close();
    process.exit(0);
  });
}
