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
  /**
   * Run the delivery worker inside the API process. Off by default: the
   * standalone API only enqueues, and separate worker processes
   * (`npm run worker`) execute deliveries. Set to 1 for single-process
   * local runs (and the demo) where no separate worker is started.
   */
  inProcessWorker: boolean;
  /** How long a worker's claim on a delivery lasts before another
   *  worker may reclaim the job. Workers heartbeat to renew it. */
  workerLeaseMs: number;
  /** Identity stamped on this process's claims. Null = generate one. */
  workerId: string | null;
  /**
   * Circuit breaker: an endpoint is auto-disabled after this many
   * consecutive dead-lettered deliveries, so a receiver that is down
   * for good stops consuming publish/delivery work until an operator
   * re-enables it. 0 disables the breaker (never auto-disable).
   */
  endpointFailureThreshold: number;
  /**
   * Operator alert webhook: when the circuit breaker auto-disables an
   * endpoint, one signed POST is sent here (e.g. a chat/ops webhook or
   * an incident tool). Null = no alerting, log + metrics only. This URL
   * is operator configuration, never a user-registered endpoint, so it
   * is not SSRF-checked — the operator chooses where their own alerts
   * go, including an internal system.
   */
  alertWebhookUrl: string | null;
  /** Optional secret used to HMAC-sign alerts (same scheme as deliveries). */
  alertWebhookSecret: string | null;
  /**
   * Alert retry budget: total POST attempts for one alert (default 3).
   * Only transient failures retry (network error, 429, 5xx); a receiver
   * that actively rejects the alert (other 4xx) is not re-sent to.
   */
  alertMaxAttempts: number;
  /** Backoff base/cap for alert retries, same jittered scheme as deliveries. */
  alertBackoffBaseMs: number;
  alertBackoffCapMs: number;
}

function urlFromEnv(name: string): string | null {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Environment variable ${name} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Environment variable ${name} must be a valid http(s) URL`);
  }
  return raw;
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

function nonNegativeIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    throw new Error(
      `Environment variable ${name} must be a non-negative integer, got "${raw}"`,
    );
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
    inProcessWorker: boolFromEnv("RELAYPOST_INPROCESS_WORKER", false),
    workerLeaseMs: intFromEnv("RELAYPOST_WORKER_LEASE_MS", 30_000),
    workerId: process.env.RELAYPOST_WORKER_ID || null,
    endpointFailureThreshold: nonNegativeIntFromEnv(
      "RELAYPOST_ENDPOINT_FAILURE_THRESHOLD",
      3,
    ),
    alertWebhookUrl: urlFromEnv("RELAYPOST_ALERT_WEBHOOK_URL"),
    alertWebhookSecret: process.env.RELAYPOST_ALERT_WEBHOOK_SECRET || null,
    alertMaxAttempts: intFromEnv("RELAYPOST_ALERT_MAX_ATTEMPTS", 3),
    alertBackoffBaseMs: intFromEnv("RELAYPOST_ALERT_BACKOFF_BASE_MS", 1000),
    alertBackoffCapMs: intFromEnv("RELAYPOST_ALERT_BACKOFF_CAP_MS", 30_000),
    ...overrides,
  };
}
