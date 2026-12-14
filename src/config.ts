export interface Config {
  port: number;
  apiKey: string;
  dbPath: string;
  maxAttempts: number;
  backoffBaseMs: number;
  backoffCapMs: number;
  deliveryTimeoutMs: number;
  pollIntervalMs: number;
  /** Local-dev opt-out: allow endpoint URLs on private/loopback hosts.
   *  Off by default — production must leave it off (SSRF protection). */
  allowPrivateEndpoints: boolean;
}

function boolFromEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return raw === "1" || raw.toLowerCase() === "true";
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer, got "${raw}"`);
  }
  return parsed;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: intFromEnv("PORT", 3000),
    apiKey: process.env.RELAYPOST_API_KEY ?? "dev-api-key-change-me",
    dbPath: process.env.RELAYPOST_DB ?? "./relaypost.db",
    maxAttempts: intFromEnv("RELAYPOST_MAX_ATTEMPTS", 5),
    backoffBaseMs: intFromEnv("RELAYPOST_BACKOFF_BASE_MS", 1000),
    backoffCapMs: intFromEnv("RELAYPOST_BACKOFF_CAP_MS", 60_000),
    deliveryTimeoutMs: intFromEnv("RELAYPOST_DELIVERY_TIMEOUT_MS", 5000),
    pollIntervalMs: intFromEnv("RELAYPOST_POLL_INTERVAL_MS", 250),
    allowPrivateEndpoints: boolFromEnv("RELAYPOST_ALLOW_PRIVATE_ENDPOINTS", false),
    ...overrides,
  };
}
