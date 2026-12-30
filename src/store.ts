import { randomUUID } from "node:crypto";
import type { EndpointDisabledAlert } from "./alerts.js";
import type { Db } from "./db.js";
import { summarizeLatencies, type EndpointMetrics, type MetricsSnapshot } from "./metrics.js";
import { generateSecret } from "./signing.js";

export interface Endpoint {
  id: string;
  url: string;
  eventTypes: string[];
  secret: string;
  createdAt: number;
  /** True once the endpoint has been disabled (auto or manual). */
  disabled: boolean;
  /** Epoch ms when the endpoint was disabled; null while enabled. */
  disabledAt: number | null;
  /** Dead-lettered deliveries in a row; reset by any success. */
  consecutiveFailures: number;
}

export interface EventRecord {
  id: string;
  type: string;
  payload: unknown;
  idempotencyKey: string | null;
  createdAt: number;
}

export type DeliveryStatus = "pending" | "succeeded" | "dead";

export interface Delivery {
  id: string;
  eventId: string;
  endpointId: string;
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: number;
  /** Worker id holding the delivery lease, or null when unclaimed. */
  claimedBy: string | null;
  /** Epoch ms when the current lease expires and the job can be reclaimed. */
  leaseExpiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DeliveryAttempt {
  id: string;
  deliveryId: string;
  attemptNumber: number;
  statusCode: number | null;
  latencyMs: number;
  error: string | null;
  attemptedAt: number;
}

export type AlertOutboxStatus = "pending" | "sent" | "dead";

export interface AlertOutboxRecord {
  id: string;
  endpointId: string;
  alert: EndpointDisabledAlert;
  status: AlertOutboxStatus;
  /** POSTs made so far, cumulative across every process that tried. */
  attempts: number;
  nextAttemptAt: number;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

type Row = Record<string, unknown>;

function toAlertOutbox(row: Row): AlertOutboxRecord {
  return {
    id: String(row.id),
    endpointId: String(row.endpoint_id),
    alert: JSON.parse(String(row.payload)) as EndpointDisabledAlert,
    status: String(row.status) as AlertOutboxStatus,
    attempts: Number(row.attempts),
    nextAttemptAt: Number(row.next_attempt_at),
    lastStatusCode: row.last_status_code === null ? null : Number(row.last_status_code),
    lastError: row.last_error === null ? null : String(row.last_error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function toEndpoint(row: Row): Endpoint {
  return {
    id: String(row.id),
    url: String(row.url),
    eventTypes: JSON.parse(String(row.event_types)) as string[],
    secret: String(row.secret),
    createdAt: Number(row.created_at),
    disabled: row.disabled_at !== null && row.disabled_at !== undefined,
    disabledAt:
      row.disabled_at === null || row.disabled_at === undefined
        ? null
        : Number(row.disabled_at),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
  };
}

function toEvent(row: Row): EventRecord {
  return {
    id: String(row.id),
    type: String(row.type),
    payload: JSON.parse(String(row.payload)) as unknown,
    idempotencyKey: row.idempotency_key === null ? null : String(row.idempotency_key),
    createdAt: Number(row.created_at),
  };
}

function toDelivery(row: Row): Delivery {
  return {
    id: String(row.id),
    eventId: String(row.event_id),
    endpointId: String(row.endpoint_id),
    status: String(row.status) as DeliveryStatus,
    attempts: Number(row.attempts),
    nextAttemptAt: Number(row.next_attempt_at),
    claimedBy: row.claimed_by === null || row.claimed_by === undefined ? null : String(row.claimed_by),
    leaseExpiresAt:
      row.lease_expires_at === null || row.lease_expires_at === undefined
        ? null
        : Number(row.lease_expires_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function toAttempt(row: Row): DeliveryAttempt {
  return {
    id: String(row.id),
    deliveryId: String(row.delivery_id),
    attemptNumber: Number(row.attempt_number),
    statusCode: row.status_code === null ? null : Number(row.status_code),
    latencyMs: Number(row.latency_ms),
    error: row.error === null ? null : String(row.error),
    attemptedAt: Number(row.attempted_at),
  };
}

export class Store {
  constructor(private readonly db: Db) {}

  // --- endpoints -----------------------------------------------------------
  createEndpoint(url: string, eventTypes: string[]): Endpoint {
    const endpoint: Endpoint = {
      id: `ep_${randomUUID()}`,
      url,
      eventTypes,
      secret: generateSecret(),
      createdAt: Date.now(),
      disabled: false,
      disabledAt: null,
      consecutiveFailures: 0,
    };
    this.db
      .prepare(
        "INSERT INTO endpoints (id, url, event_types, secret, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(endpoint.id, endpoint.url, JSON.stringify(eventTypes), endpoint.secret, endpoint.createdAt);
    return endpoint;
  }

  listEndpoints(): Endpoint[] {
    return (this.db.prepare("SELECT * FROM endpoints ORDER BY created_at").all() as Row[]).map(toEndpoint);
  }

  getEndpoint(id: string): Endpoint | null {
    const row = this.db.prepare("SELECT * FROM endpoints WHERE id = ?").get(id) as Row | undefined;
    return row ? toEndpoint(row) : null;
  }

  deleteEndpoint(id: string): boolean {
    // Deliveries referencing the endpoint block deletion via the FK; remove
    // them (and their attempts) first so deleting an endpoint is one call.
    const tx = this.db.prepare("BEGIN");
    tx.run();
    try {
      this.db
        .prepare(
          "DELETE FROM delivery_attempts WHERE delivery_id IN (SELECT id FROM deliveries WHERE endpoint_id = ?)",
        )
        .run(id);
      this.db.prepare("DELETE FROM deliveries WHERE endpoint_id = ?").run(id);
      const result = this.db.prepare("DELETE FROM endpoints WHERE id = ?").run(id);
      this.db.prepare("COMMIT").run();
      return Number(result.changes) > 0;
    } catch (err) {
      this.db.prepare("ROLLBACK").run();
      throw err;
    }
  }

  endpointsForEventType(type: string): Endpoint[] {
    // A disabled endpoint receives no new deliveries until re-enabled;
    // events published meanwhile are stored, just not fanned out to it.
    return this.listEndpoints().filter(
      (ep) =>
        !ep.disabled &&
        (ep.eventTypes.includes("*") || ep.eventTypes.includes(type)),
    );
  }

  /**
   * Record a finished delivery against its endpoint's health counter.
   * A success resets the consecutive-failure count; a dead-letter
   * increments it, and when the count reaches `failureThreshold`
   * (when > 0) the endpoint is auto-disabled. Returns true only when
   * this outcome is the one that disabled the endpoint.
   */
  recordEndpointOutcome(
    endpointId: string,
    outcome: "succeeded" | "dead",
    failureThreshold: number,
    now: number,
  ): boolean {
    const endpoint = this.getEndpoint(endpointId);
    if (!endpoint) return false;
    if (outcome === "succeeded") {
      if (endpoint.consecutiveFailures !== 0) {
        this.db
          .prepare("UPDATE endpoints SET consecutive_failures = 0 WHERE id = ?")
          .run(endpointId);
      }
      return false;
    }
    const failures = endpoint.consecutiveFailures + 1;
    const trips =
      failureThreshold > 0 && failures >= failureThreshold && !endpoint.disabled;
    this.db
      .prepare(
        "UPDATE endpoints SET consecutive_failures = ?, disabled_at = ? WHERE id = ?",
      )
      .run(failures, trips ? now : endpoint.disabledAt, endpointId);
    return trips;
  }

  /**
   * Manually disable or re-enable an endpoint. Re-enabling also resets
   * the consecutive-failure counter, so the endpoint gets a fresh
   * budget before the breaker can trip again. Returns the updated
   * endpoint, or null when it does not exist.
   */
  setEndpointDisabled(id: string, disabled: boolean, now: number): Endpoint | null {
    const endpoint = this.getEndpoint(id);
    if (!endpoint) return null;
    if (disabled) {
      this.db
        .prepare("UPDATE endpoints SET disabled_at = ? WHERE id = ?")
        .run(now, id);
    } else {
      this.db
        .prepare(
          "UPDATE endpoints SET disabled_at = NULL, consecutive_failures = 0 WHERE id = ?",
        )
        .run(id);
    }
    return this.getEndpoint(id);
  }

  // --- events --------------------------------------------------------------
  /**
   * Insert an event and one pending delivery per subscribed endpoint, in a
   * single transaction: an event is never stored without its deliveries.
   * If the idempotency key was seen before, returns the original event with
   * `deduplicated: true` and creates nothing new.
   */
  publishEvent(
    type: string,
    payload: unknown,
    idempotencyKey: string | null,
  ): { event: EventRecord; deliveries: Delivery[]; deduplicated: boolean } {
    if (idempotencyKey !== null) {
      const existing = this.db
        .prepare("SELECT * FROM events WHERE idempotency_key = ?")
        .get(idempotencyKey) as Row | undefined;
      if (existing) {
        const event = toEvent(existing);
        return { event, deliveries: this.deliveriesForEvent(event.id), deduplicated: true };
      }
    }

    const now = Date.now();
    const event: EventRecord = {
      id: `evt_${randomUUID()}`,
      type,
      payload,
      idempotencyKey,
      createdAt: now,
    };
    const deliveries: Delivery[] = this.endpointsForEventType(type).map((ep) => ({
      id: `dlv_${randomUUID()}`,
      eventId: event.id,
      endpointId: ep.id,
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
      claimedBy: null,
      leaseExpiresAt: null,
      createdAt: now,
      updatedAt: now,
    }));

    this.db.prepare("BEGIN").run();
    try {
      this.db
        .prepare("INSERT INTO events (id, type, payload, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(event.id, event.type, JSON.stringify(payload), idempotencyKey, now);
      const insertDelivery = this.db.prepare(
        `INSERT INTO deliveries (id, event_id, endpoint_id, status, attempts, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)`,
      );
      for (const d of deliveries) {
        insertDelivery.run(d.id, d.eventId, d.endpointId, now, now, now);
      }
      this.db.prepare("COMMIT").run();
    } catch (err) {
      this.db.prepare("ROLLBACK").run();
      throw err;
    }
    return { event, deliveries, deduplicated: false };
  }

  getEvent(id: string): EventRecord | null {
    const row = this.db.prepare("SELECT * FROM events WHERE id = ?").get(id) as Row | undefined;
    return row ? toEvent(row) : null;
  }

  // --- deliveries ----------------------------------------------------------
  deliveriesForEvent(eventId: string): Delivery[] {
    return (
      this.db
        .prepare("SELECT * FROM deliveries WHERE event_id = ? ORDER BY created_at")
        .all(eventId) as Row[]
    ).map(toDelivery);
  }

  listDeliveries(status?: DeliveryStatus): Delivery[] {
    const rows = (
      status
        ? this.db.prepare("SELECT * FROM deliveries WHERE status = ? ORDER BY created_at DESC").all(status)
        : this.db.prepare("SELECT * FROM deliveries ORDER BY created_at DESC").all()
    ) as Row[];
    return rows.map(toDelivery);
  }

  getDelivery(id: string): Delivery | null {
    const row = this.db.prepare("SELECT * FROM deliveries WHERE id = ?").get(id) as Row | undefined;
    return row ? toDelivery(row) : null;
  }

  /**
   * Deliveries whose next attempt is due and not currently leased to a
   * worker. The in-process worker polls this; standalone workers use
   * claimNextDelivery instead so two processes never take the same job.
   */
  dueDeliveries(now: number, limit = 50): Delivery[] {
    return (
      this.db
        .prepare(
          `SELECT d.* FROM deliveries d
           JOIN endpoints e ON e.id = d.endpoint_id
           WHERE d.status = 'pending' AND d.next_attempt_at <= ?
             AND e.disabled_at IS NULL
             AND (d.claimed_by IS NULL OR d.lease_expires_at IS NULL OR d.lease_expires_at <= ?)
           ORDER BY d.next_attempt_at LIMIT ?`,
        )
        .all(now, now, limit) as Row[]
    ).map(toDelivery);
  }

  /**
   * Atomically claim the oldest due delivery for `workerId`.
   *
   * The claim is a single conditional UPDATE: it only lands when the row
   * is still pending and either unclaimed or its previous lease has
   * expired. SQLite runs each statement atomically, so when two workers
   * race for the same row exactly one UPDATE matches and the other
   * affects zero rows — the loser moves on to the next candidate. The
   * lease is time-limited: if the claiming worker dies, the lease
   * expires and another worker can claim the job (at-least-once).
   *
   * Returns the claimed delivery, or null when nothing is claimable.
   */
  claimNextDelivery(workerId: string, now: number, leaseMs: number): Delivery | null {
    const candidates = this.db
      .prepare(
        `SELECT d.id FROM deliveries d
         JOIN endpoints e ON e.id = d.endpoint_id
         WHERE d.status = 'pending' AND d.next_attempt_at <= ?
           AND e.disabled_at IS NULL
           AND (d.claimed_by IS NULL OR d.lease_expires_at IS NULL OR d.lease_expires_at <= ?)
         ORDER BY d.next_attempt_at LIMIT 20`,
      )
      .all(now, now) as Row[];
    const claim = this.db.prepare(
      `UPDATE deliveries
       SET claimed_by = ?, lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'
         AND EXISTS (SELECT 1 FROM endpoints e
                     WHERE e.id = deliveries.endpoint_id AND e.disabled_at IS NULL)
         AND (claimed_by IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`,
    );
    for (const candidate of candidates) {
      const id = String(candidate.id);
      const result = claim.run(workerId, now + leaseMs, now, id, now);
      if (Number(result.changes) === 1) {
        return this.getDelivery(id);
      }
      // Lost the race for this row; try the next candidate.
    }
    return null;
  }

  /**
   * Extend the lease on a delivery this worker already holds (heartbeat
   * while a slow delivery is in flight). Returns false when the lease
   * was lost — expired and reclaimed, or the delivery finished.
   */
  renewLease(deliveryId: string, workerId: string, now: number, leaseMs: number): boolean {
    const result = this.db
      .prepare(
        `UPDATE deliveries SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND claimed_by = ? AND status = 'pending'`,
      )
      .run(now + leaseMs, now, deliveryId, workerId);
    return Number(result.changes) === 1;
  }

  recordAttempt(attempt: Omit<DeliveryAttempt, "id">): DeliveryAttempt {
    const record: DeliveryAttempt = { id: `att_${randomUUID()}`, ...attempt };
    this.db
      .prepare(
        `INSERT INTO delivery_attempts (id, delivery_id, attempt_number, status_code, latency_ms, error, attempted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.deliveryId,
        record.attemptNumber,
        record.statusCode,
        record.latencyMs,
        record.error,
        record.attemptedAt,
      );
    return record;
  }

  attemptsForDelivery(deliveryId: string): DeliveryAttempt[] {
    return (
      this.db
        .prepare("SELECT * FROM delivery_attempts WHERE delivery_id = ? ORDER BY attempt_number")
        .all(deliveryId) as Row[]
    ).map(toAttempt);
  }

  updateDelivery(
    id: string,
    patch: { status: DeliveryStatus; attempts: number; nextAttemptAt: number },
  ): void {
    // Recording an attempt outcome releases the worker lease: the job is
    // either finished (succeeded/dead) or back in the pool for its next
    // scheduled attempt, claimable by any worker when it comes due.
    this.db
      .prepare(
        `UPDATE deliveries
         SET status = ?, attempts = ?, next_attempt_at = ?,
             claimed_by = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(patch.status, patch.attempts, patch.nextAttemptAt, Date.now(), id);
  }

  /**
   * Operator metrics snapshot. Delivery/endpoint/event counts are
   * all-time; attempt counts, rates, and latency honor the optional
   * window (minutes) so a dashboard can show "last hour" health.
   * Rates are null (not 0) when there is nothing to divide by yet.
   */
  metrics(now: number, windowMinutes: number | null = null): MetricsSnapshot {
    const count = (sql: string, ...args: unknown[]): number => {
      const row = this.db.prepare(sql).get(...(args as never[])) as Row;
      return Number(row.n);
    };
    const since = windowMinutes === null ? 0 : now - windowMinutes * 60_000;

    const deliveries = {
      pending: count("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'pending'"),
      succeeded: count("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'succeeded'"),
      dead: count("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'dead'"),
      dueNow: count(
        "SELECT COUNT(*) AS n FROM deliveries WHERE status = 'pending' AND next_attempt_at <= ?",
        now,
      ),
    };
    const finished = deliveries.succeeded + deliveries.dead;

    const attemptRows = this.db
      .prepare(
        "SELECT status_code, latency_ms FROM delivery_attempts WHERE attempted_at >= ?",
      )
      .all(since) as Row[];
    const byStatusClass = { "2xx": 0, "4xx": 0, "5xx": 0, networkError: 0, other: 0 };
    const latencies: number[] = [];
    for (const row of attemptRows) {
      latencies.push(Number(row.latency_ms));
      if (row.status_code === null) byStatusClass.networkError += 1;
      else if (Number(row.status_code) >= 200 && Number(row.status_code) < 300) byStatusClass["2xx"] += 1;
      else if (Number(row.status_code) >= 400 && Number(row.status_code) < 500) byStatusClass["4xx"] += 1;
      else if (Number(row.status_code) >= 500) byStatusClass["5xx"] += 1;
      else byStatusClass.other += 1;
    }
    const attemptsTotal = attemptRows.length;

    const perEndpoint: EndpointMetrics[] = this.listEndpoints().map((ep) => {
      const byStatus = (status: DeliveryStatus) =>
        count(
          "SELECT COUNT(*) AS n FROM deliveries WHERE endpoint_id = ? AND status = ?",
          ep.id,
          status,
        );
      const epAttempts = this.db
        .prepare(
          `SELECT a.status_code AS status_code, a.attempted_at AS attempted_at
           FROM delivery_attempts a JOIN deliveries d ON d.id = a.delivery_id
           WHERE d.endpoint_id = ? AND a.attempted_at >= ?`,
        )
        .all(ep.id, since) as Row[];
      const epSucceeded = epAttempts.filter(
        (r) => r.status_code !== null && Number(r.status_code) >= 200 && Number(r.status_code) < 300,
      ).length;
      return {
        endpointId: ep.id,
        url: ep.url,
        disabled: ep.disabled,
        consecutiveFailures: ep.consecutiveFailures,
        deliveries: {
          pending: byStatus("pending"),
          succeeded: byStatus("succeeded"),
          dead: byStatus("dead"),
        },
        attempts: epAttempts.length,
        attemptSuccessRate: epAttempts.length === 0 ? null : epSucceeded / epAttempts.length,
        lastAttemptAt:
          epAttempts.length === 0
            ? null
            : Math.max(...epAttempts.map((r) => Number(r.attempted_at))),
      };
    });

    return {
      generatedAt: now,
      windowMinutes,
      endpoints: count("SELECT COUNT(*) AS n FROM endpoints"),
      events: count("SELECT COUNT(*) AS n FROM events"),
      deliveries,
      deliverySuccessRate: finished === 0 ? null : deliveries.succeeded / finished,
      attempts: {
        total: attemptsTotal,
        succeeded: byStatusClass["2xx"],
        failed: attemptsTotal - byStatusClass["2xx"],
        successRate: attemptsTotal === 0 ? null : byStatusClass["2xx"] / attemptsTotal,
        byStatusClass,
      },
      latency: summarizeLatencies(latencies),
      perEndpoint,
    };
  }

  // --- alert outbox --------------------------------------------------------
  /**
   * Persist a circuit-breaker alert BEFORE any POST is attempted, so a
   * worker that exits after the breaker trips — mid-send or mid-backoff —
   * does not lose the alert: the row stays `pending` and any worker's
   * next tick drains it (see Deliverer.processDueAlerts). The attempt
   * budget (`attempts`) is cumulative across processes, so a resumed
   * alert spends only the POSTs it has left.
   */
  enqueueAlert(alert: EndpointDisabledAlert, now: number): AlertOutboxRecord {
    const record: AlertOutboxRecord = {
      id: `alrt_${randomUUID()}`,
      endpointId: alert.endpointId,
      alert,
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
      lastStatusCode: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO alert_outbox (id, endpoint_id, payload, status, attempts, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)`,
      )
      .run(record.id, record.endpointId, JSON.stringify(alert), now, now, now);
    return record;
  }

  getAlert(id: string): AlertOutboxRecord | null {
    const row = this.db.prepare("SELECT * FROM alert_outbox WHERE id = ?").get(id) as
      | Row
      | undefined;
    return row ? toAlertOutbox(row) : null;
  }

  listAlerts(status?: AlertOutboxStatus): AlertOutboxRecord[] {
    const rows = (
      status
        ? this.db
            .prepare("SELECT * FROM alert_outbox WHERE status = ? ORDER BY created_at")
            .all(status)
        : this.db.prepare("SELECT * FROM alert_outbox ORDER BY created_at").all()
    ) as Row[];
    return rows.map(toAlertOutbox);
  }

  /** Pending alerts whose next attempt is due — the resume queue. */
  dueAlerts(now: number, limit = 50): AlertOutboxRecord[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM alert_outbox
           WHERE status = 'pending' AND next_attempt_at <= ?
           ORDER BY next_attempt_at LIMIT ?`,
        )
        .all(now, limit) as Row[]
    ).map(toAlertOutbox);
  }

  /** Record the outcome of one (or a counted batch of) alert POST(s). */
  recordAlertOutcome(
    id: string,
    patch: {
      status: AlertOutboxStatus;
      attempts: number;
      nextAttemptAt: number;
      lastStatusCode: number | null;
      lastError: string | null;
    },
    now: number,
  ): AlertOutboxRecord | null {
    this.db
      .prepare(
        `UPDATE alert_outbox
         SET status = ?, attempts = ?, next_attempt_at = ?,
             last_status_code = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.attempts,
        patch.nextAttemptAt,
        patch.lastStatusCode,
        patch.lastError,
        now,
        id,
      );
    return this.getAlert(id);
  }

  /** Reset a dead delivery so the worker picks it up again immediately. */
  replayDelivery(id: string): Delivery | null {
    const delivery = this.getDelivery(id);
    if (!delivery || delivery.status !== "dead") return null;
    const now = Date.now();
    // Attempt history is kept; the counter restarts so the replay gets a
    // full retry budget. New attempts continue the numbering via MAX+1 in
    // the worker (it numbers by history length, not by this counter).
    this.updateDelivery(id, { status: "pending", attempts: 0, nextAttemptAt: now });
    return this.getDelivery(id);
  }
}
