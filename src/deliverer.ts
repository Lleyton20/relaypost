import type { Config } from "./config.js";
import { silentLogger, type Logger } from "./logger.js";
import { backoffDelayMs } from "./backoff.js";
import { signPayload } from "./signing.js";
import { validateEndpointUrl, type ResolveFn } from "./ssrf.js";
import type { Delivery, Store } from "./store.js";

export type FetchFn = typeof fetch;

export interface DelivererOptions {
  fetchFn?: FetchFn;
  random?: () => number;
  now?: () => number;
  log?: Logger;
  /** DNS resolver override (tests); defaults to real DNS lookups. */
  resolveFn?: ResolveFn;
}

/**
 * The delivery worker. Polls for due deliveries, POSTs the signed payload,
 * records every attempt, and either marks the delivery succeeded, schedules
 * the next retry with jittered exponential backoff, or moves it to the
 * dead-letter state once the attempt budget is exhausted.
 *
 * Delivery is at-least-once: if the process dies after the receiver handled
 * the request but before the result is recorded, the event is sent again.
 * Receivers should deduplicate on the x-relaypost-event-id header.
 */
export class Deliverer {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly fetchFn: FetchFn;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly resolveFn?: ResolveFn;

  constructor(
    private readonly store: Store,
    private readonly config: Config,
    options: DelivererOptions = {},
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? silentLogger;
    this.resolveFn = options.resolveFn;
  }

  start(): void {
    if (this.timer) return;
    const tick = async () => {
      await this.processDue().catch((err) =>
        this.log("error", "worker_error", { error: String(err) }),
      );
      this.timer = setTimeout(tick, this.config.pollIntervalMs);
    };
    this.timer = setTimeout(tick, 0);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Attempt every due delivery once. Returns how many were attempted. */
  async processDue(): Promise<number> {
    if (this.running) return 0; // never overlap ticks
    this.running = true;
    try {
      const due = this.store.dueDeliveries(this.now());
      for (const delivery of due) {
        await this.attempt(delivery);
      }
      return due.length;
    } finally {
      this.running = false;
    }
  }

  async attempt(delivery: Delivery): Promise<void> {
    const endpoint = this.store.getEndpoint(delivery.endpointId);
    const event = this.store.getEvent(delivery.eventId);
    if (!endpoint || !event) {
      // Endpoint deleted mid-flight: nothing sensible to retry.
      this.store.updateDelivery(delivery.id, {
        status: "dead",
        attempts: delivery.attempts,
        nextAttemptAt: delivery.nextAttemptAt,
      });
      return;
    }

    const body = JSON.stringify({
      id: event.id,
      type: event.type,
      createdAt: new Date(event.createdAt).toISOString(),
      data: event.payload,
    });
    const attemptNumber = this.store.attemptsForDelivery(delivery.id).length + 1;
    const startedAt = this.now();
    let statusCode: number | null = null;
    let error: string | null = null;

    // SSRF re-check on every attempt: DNS is re-resolved here, not only
    // at registration, so a hostname that has rebound to a private
    // address since the endpoint was created is blocked before any
    // request leaves the process. A blocked target is recorded as a
    // failed attempt (and eventually dead-letters like any other
    // undeliverable endpoint) — the request is never sent.
    const check = await validateEndpointUrl(endpoint.url, {
      allowPrivateEndpoints: this.config.allowPrivateEndpoints,
      resolveFn: this.resolveFn,
    });
    if (!check.ok) {
      error = `ssrf_blocked: ${check.error}`;
      this.log("warn", "delivery_blocked_ssrf", {
        eventId: event.id,
        deliveryId: delivery.id,
        endpointId: endpoint.id,
        reason: check.error,
      });
    }

    try {
      if (error !== null) throw new Error(error);
      const response = await this.fetchFn(endpoint.url, {
        method: "POST",
        // Never follow redirects: a public URL could redirect into the
        // private network. A 3xx is recorded as a failed attempt.
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "x-relaypost-event-id": event.id,
          "x-relaypost-delivery-id": delivery.id,
          "x-relaypost-attempt": String(attemptNumber),
          "x-relaypost-signature": signPayload(
            endpoint.secret,
            body,
            Math.floor(startedAt / 1000),
          ),
        },
        body,
        signal: AbortSignal.timeout(this.config.deliveryTimeoutMs),
      });
      statusCode = response.status;
      // Drain the body so the connection can be reused.
      await response.text().catch(() => "");
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    const latencyMs = this.now() - startedAt;
    this.store.recordAttempt({
      deliveryId: delivery.id,
      attemptNumber,
      statusCode,
      latencyMs,
      error,
      attemptedAt: startedAt,
    });

    const attemptsMade = delivery.attempts + 1;
    const succeeded = statusCode !== null && statusCode >= 200 && statusCode < 300;
    if (succeeded) {
      this.store.updateDelivery(delivery.id, {
        status: "succeeded",
        attempts: attemptsMade,
        nextAttemptAt: delivery.nextAttemptAt,
      });
      this.log("info", "delivery_succeeded", {
        eventId: event.id,
        deliveryId: delivery.id,
        endpointId: endpoint.id,
        attempt: attemptNumber,
        statusCode,
        latencyMs,
      });
    } else if (attemptsMade >= this.config.maxAttempts) {
      this.store.updateDelivery(delivery.id, {
        status: "dead",
        attempts: attemptsMade,
        nextAttemptAt: delivery.nextAttemptAt,
      });
      this.log("warn", "delivery_dead_lettered", {
        eventId: event.id,
        deliveryId: delivery.id,
        endpointId: endpoint.id,
        attempts: attemptsMade,
        statusCode,
        error,
      });
    } else {
      const delay = backoffDelayMs(
        attemptsMade,
        this.config.backoffBaseMs,
        this.config.backoffCapMs,
        this.random,
      );
      this.store.updateDelivery(delivery.id, {
        status: "pending",
        attempts: attemptsMade,
        nextAttemptAt: this.now() + delay,
      });
      this.log("info", "delivery_retry_scheduled", {
        eventId: event.id,
        deliveryId: delivery.id,
        endpointId: endpoint.id,
        nextAttempt: attemptsMade + 1,
        maxAttempts: this.config.maxAttempts,
        delayMs: delay,
        statusCode,
        error,
      });
    }
  }
}
