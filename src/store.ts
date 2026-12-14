import { randomUUID } from "node:crypto";
import type { Db } from "./db.js";
import { generateSecret } from "./signing.js";

export interface Endpoint {
  id: string;
  url: string;
  eventTypes: string[];
  secret: string;
  createdAt: number;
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

type Row = Record<string, unknown>;

function toEndpoint(row: Row): Endpoint {
  return {
    id: String(row.id),
    url: String(row.url),
    eventTypes: JSON.parse(String(row.event_types)) as string[],
    secret: String(row.secret),
    createdAt: Number(row.created_at),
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
    return this.listEndpoints().filter(
      (ep) => ep.eventTypes.includes("*") || ep.eventTypes.includes(type),
    );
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

  /** Deliveries whose next attempt is due. The worker polls this. */
  dueDeliveries(now: number, limit = 50): Delivery[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM deliveries
           WHERE status = 'pending' AND next_attempt_at <= ?
           ORDER BY next_attempt_at LIMIT ?`,
        )
        .all(now, limit) as Row[]
    ).map(toDelivery);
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
    this.db
      .prepare(
        "UPDATE deliveries SET status = ?, attempts = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(patch.status, patch.attempts, patch.nextAttemptAt, Date.now(), id);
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
