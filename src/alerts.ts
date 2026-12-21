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
    };
  } catch (err) {
    return {
      delivered: false,
      statusCode: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
