import { backoffDelayMs } from "./backoff.js";
import { signPayload } from "./signing.js";
import type { Endpoint } from "./store.js";

export type AlertFetchFn = typeof fetch;

/**
 * The alert RelayPost sends when its circuit breaker auto-disables an
 * endpoint. It carries only operator-facing facts — endpoint ID, the
 * receiver URL the operator themselves registered, the failure count,
 * and when it tripped. Never an event payload and never a signing
 * secret: an alert receiver needs to know *which* endpoint died, not
 * what was being delivered to it.
 */
export interface EndpointDisabledAlert {
  type: "endpoint.auto_disabled";
  endpointId: string;
  endpointUrl: string;
  consecutiveFailures: number;
  failureThreshold: number;
  disabledAt: string;
}

export interface AlertResult {
  delivered: boolean;
  statusCode: number | null;
  error: string | null;
  /** How many POSTs were made (1 for a single send, more with retries). */
  attempts: number;
}

export interface SendAlertOptions {
  url: string;
  /** Optional shared secret: when set, the alert is signed with the
   *  same Stripe-style HMAC scheme as deliveries, so the receiver can
   *  verify it with `verifySignature` from signing.ts. */
  secret?: string | null;
  fetchFn?: AlertFetchFn;
  now?: () => number;
  timeoutMs?: number;
}

export function buildEndpointDisabledAlert(
  endpoint: Endpoint,
  failureThreshold: number,
  disabledAtMs: number,
): EndpointDisabledAlert {
  return {
    type: "endpoint.auto_disabled",
    endpointId: endpoint.id,
    endpointUrl: endpoint.url,
    consecutiveFailures: endpoint.consecutiveFailures,
    failureThreshold,
    disabledAt: new Date(disabledAtMs).toISOString(),
  };
}

/**
 * POST one alert. Never throws: an unreachable alert receiver must not
 * fail the delivery that tripped the breaker, so every failure comes
 * back as `{ delivered: false, ... }` for the caller to log. Redirects
 * are not followed, matching delivery behaviour.
 */
export async function sendEndpointDisabledAlert(
  alert: EndpointDisabledAlert,
  options: SendAlertOptions,
): Promise<AlertResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  const body = JSON.stringify(alert);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-relaypost-alert-type": alert.type,
  };
  if (options.secret) {
    headers["x-relaypost-signature"] = signPayload(
      options.secret,
      body,
      Math.floor(now() / 1000),
    );
  }
  try {
    const response = await fetchFn(options.url, {
      method: "POST",
      redirect: "manual",
      headers,
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
    await response.text().catch(() => "");
    const delivered = response.status >= 200 && response.status < 300;
    return {
      delivered,
      statusCode: response.status,
      error: delivered ? null : `alert receiver answered HTTP ${response.status}`,
      attempts: 1,
    };
  } catch (err) {
    return {
      delivered: false,
      statusCode: null,
      error: err instanceof Error ? err.message : String(err),
      attempts: 1,
    };
  }
}

export interface SendAlertWithRetriesOptions extends SendAlertOptions {
  /** Total POST budget, including the first try (default 3; 1 = no retries). */
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Called before each retry wait, so the caller can log the schedule. */
  onRetry?: (info: {
    failedAttempt: number;
    nextAttempt: number;
    delayMs: number;
    statusCode: number | null;
    error: string | null;
  }) => void;
}

/**
 * A failure is worth retrying only when waiting could change the answer:
 * a network error (no status at all), a 429 (the receiver asked us to
 * slow down), or a 5xx (the receiver is struggling). Any other non-2xx
 * (400/401/404…) means the receiver actively rejected this alert —
 * re-sending the identical POST would just repeat the rejection.
 */
export function isRetryableAlertFailure(result: AlertResult): boolean {
  if (result.delivered) return false;
  return result.statusCode === null || result.statusCode === 429 || result.statusCode >= 500;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Send one alert with bounded retries on transient failures, using the
 * same jittered exponential backoff as deliveries. Still never throws:
 * the final result (with the real attempt count) comes back for the
 * caller to log, so a dead alert receiver can never change a delivery
 * outcome — it can only delay the alert by the bounded backoff budget.
 */
export async function sendEndpointDisabledAlertWithRetries(
  alert: EndpointDisabledAlert,
  options: SendAlertWithRetriesOptions,
): Promise<AlertResult> {
  const maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error("maxAttempts must be a positive integer");
  }
  const baseMs = options.backoffBaseMs ?? 1000;
  const capMs = options.backoffCapMs ?? 30_000;
  const sleep = options.sleep ?? realSleep;
  let result = await sendEndpointDisabledAlert(alert, options);
  for (let attempt = 1; attempt < maxAttempts; attempt++) {
    if (!isRetryableAlertFailure(result)) break;
    const delayMs = backoffDelayMs(attempt, baseMs, capMs, options.random ?? Math.random);
    options.onRetry?.({
      failedAttempt: attempt,
      nextAttempt: attempt + 1,
      delayMs,
      statusCode: result.statusCode,
      error: result.error,
    });
    await sleep(delayMs);
    const next = await sendEndpointDisabledAlert(alert, options);
    result = { ...next, attempts: attempt + 1 };
  }
  return result;
}
