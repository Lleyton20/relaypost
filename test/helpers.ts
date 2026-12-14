import { buildApp, type AppOptions } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { openDb } from "../src/db.js";
import { Deliverer, type DelivererOptions } from "../src/deliverer.js";
import { Store } from "../src/store.js";

export const API_KEY = "test-api-key";

export function makeTestRig(
  configOverrides: Partial<Config> = {},
  delivererOptions: DelivererOptions = {},
  appOptions: AppOptions = {},
) {
  const config = loadConfig({
    apiKey: API_KEY,
    dbPath: ":memory:",
    maxAttempts: 3,
    backoffBaseMs: 10,
    backoffCapMs: 100,
    pollIntervalMs: 5,
    // Most suites deliver to real local receivers on 127.0.0.1; the SSRF
    // suite opts out of this explicitly to test the production default.
    allowPrivateEndpoints: true,
    ...configOverrides,
  });
  const store = new Store(openDb(":memory:"));
  const app = buildApp(store, config, undefined, appOptions);
  const deliverer = new Deliverer(store, config, delivererOptions);
  return { config, store, app, deliverer };
}

export const authHeaders = { "x-api-key": API_KEY };
