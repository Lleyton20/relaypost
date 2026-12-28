import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { Config } from "./config.js";
import { silentLogger, type Logger } from "./logger.js";
import { backoffDelayMs } from "./backoff.js";
import { signPayload } from "./signing.js";
import {
  buildEndpointDisabledAlert,
  sendEndpointDisabledAlertWithRetries,
  type AlertFetchFn,
} from "./alerts.js";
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
  /** Fetch override for alert webhooks only (tests); delivery fetches
   *  keep using `fetchFn`, so the two receivers stay distinguishable. */
  alertFetchFn?: AlertFetchFn;
  /** Sleep override for alert-retry backoff (tests); defaults to real timers. */
  alertSleep?: (ms: number) => Promise<void>;
  /**
   * Distributed mode: claim deliveries from the shared store with a
   * lease instead of scanning due rows, so any number of worker
   * processes can run against the same database without ever taking
   * the same job. Used by the standalone worker (`npm run worker`).
   */
  distributed?: boolean;
  /** Identity stamped on claims in distributed mode. */
  workerId?: string;
  /** Claim lease length in ms in distributed mode (heartbeat-renewed). */
  leaseMs?: number;
}

/**
 * The delivery worker. Polls for due deliveries, POSTs the signed payload,
 * records every attempt, and either marks the delivery succeeded, schedules
 * the next retry with jittered exponential backoff, or moves it to the
 * dead-letter state once the attempt budget is exhausted.
 *
 * It runs in two modes. In-process mode (the default here) scans for due
 * deliveries directly — right for a single process. Distributed mode
 * claims each delivery with a time-limited lease first, so any number of
 * standalone worker processes (`npm run worker`) can share one database
 * and scale out without duplicating work.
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
  private readonly alertFetchFn?: AlertFetchFn;
  private readonly alertSleep?: (ms: number) => Promise<void>;
  private readonly distributed: boolean;
  /** This worker's claim identity (distributed mode only). */
  readonly workerId: string;
  private readonly leaseMs: number;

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
    this.alertFetchFn = options.alertFetchFn;
    this.alertSleep = options.alertSleep;
    this.distributed = options.distributed ?? false;
    this.workerId =
      options.workerId ??
      config.workerId ??
      `worker_${hostname()}_${process.pid}_${randomUUID().slice(0, 8)}`;
    this.leaseMs = options.leaseMs ?? config.workerLeaseMs;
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
      if (this.distributed) return await this.processClaimed();
      const due = this.store.dueDeliveries(this.now());
      for (const delivery of due) {
        await this.attempt(delivery);
      }
      return due.length;
    } finally {
      this.running = false;
    }
  }

  /**
   * Distributed mode: claim jobs from the shared store one at a time
   * until none are claimable. Each claim is an atomic lease (see
   * Store.claimNextDelivery), so other worker processes running this
   * same loop can never take a job this worker holds.
   */
  private async processClaimed(): Promise<number> {
    let attempted = 0;
    for (;;) {
      const delivery = this.store.claimNextDelivery(this.workerId, this.now(), this.leaseMs);
      if (!delivery) return attempted;
      await this.attemptClaimed(delivery);
      attempted += 1;
    }
  }

  /**
   * Attempt a claimed delivery while heartbeating the lease: a slow
   * receiver must not let the lease lapse mid-flight, or another worker
   * would reclaim the job and deliver it twice at the same time. If the
   * heartbeat reports the lease was lost anyway, the attempt still
   * finishes and records its outcome — delivery stays at-least-once and
   * receivers dedupe on the event id, so a rare double-send is safe.
   */
  private async attemptClaimed(delivery: Delivery): Promise<void> {
    const heartbeat = setInterval(() => {
      const renewed = this.store.renewLease(
        delivery.id,
        this.workerId,
        this.now(),
        this.leaseMs,
      );
      if (!renewed) {
        this.log("warn", "worker_lease_lost", {
          workerId: this.workerId,
          deliveryId: delivery.id,
        });
      }
    }, Math.max(10, Math.floor(this.leaseMs / 3)));
    heartbeat.unref();
    try {
      await this.attempt(delivery);
    } finally {
      clearInterval(heartbeat);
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
      this.store.recordEndpointOutcome(
        endpoint.id,
        "succeeded",
        this.config.endpointFailureThreshold,
        this.now(),
      );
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
      const autoDisabled = this.store.recordEndpointOutcome(
        endpoint.id,
        "dead",
        this.config.endpointFailureThreshold,
        this.now(),
      );
      if (autoDisabled) {
        this.log("warn", "endpoint_auto_disabled", {
          endpointId: endpoint.id,
          failureThreshold: this.config.endpointFailureThreshold,
        });
        await this.notifyEndpointDisabled(endpoint.id);
      }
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

  /**
   * Tell the operator their endpoint was just auto-disabled, if an
   * alert webhook is configured. Runs only on the trip itself (the
   * store returns `autoDisabled` exactly once), so re-enabling and
   * tripping again alerts again, but continued failures while already
   * disabled do not spam. The alert itself retries transient failures
   * (network error, 429, 5xx) with jittered backoff up to
   * `alertMaxAttempts` total POSTs; a receiver that actively rejects it
   * (other 4xx) is not re-sent to. An alert that still fails is logged
   * and swallowed — alerting must never change a delivery outcome.
   */
  private async notifyEndpointDisabled(endpointId: string): Promise<void> {
    const url = this.config.alertWebhookUrl;
    if (!url) return;
    const endpoint = this.store.getEndpoint(endpointId);
    if (!endpoint) return;
    const result = await sendEndpointDisabledAlertWithRetries(
      buildEndpointDisabledAlert(
        endpoint,
        this.config.endpointFailureThreshold,
        endpoint.disabledAt ?? this.now(),
      ),
      {
        url,
        secret: this.config.alertWebhookSecret,
        fetchFn: this.alertFetchFn,
        now: this.now,
        timeoutMs: this.config.deliveryTimeoutMs,
        maxAttempts: this.config.alertMaxAttempts,
        backoffBaseMs: this.config.alertBackoffBaseMs,
        backoffCapMs: this.config.alertBackoffCapMs,
        random: this.random,
        sleep: this.alertSleep,
        onRetry: (info) =>
          this.log("info", "endpoint_alert_retry_scheduled", {
            endpointId,
            attempt: info.failedAttempt,
            nextAttempt: info.nextAttempt,
            delayMs: info.delayMs,
            statusCode: info.statusCode,
            error: info.error,
          }),
      },
    );
    if (result.delivered) {
      this.log("info", "endpoint_alert_sent", {
        endpointId,
        statusCode: result.statusCode,
        attempts: result.attempts,
      });
    } else {
      this.log("warn", "endpoint_alert_failed", {
        endpointId,
        statusCode: result.statusCode,
        error: result.error,
        attempts: result.attempts,
      });
    }
  }
}
