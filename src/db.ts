import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

/**
 * Open (or create) the SQLite database and apply the schema.
 * node:sqlite ships with Node 22+, so RelayPost has no native dependencies.
 */
export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  // Multiple processes (API + workers) share this file. WAL allows one
  // writer alongside readers; busy_timeout makes a process that finds the
  // write lock held wait briefly instead of failing with SQLITE_BUSY.
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS endpoints (
      id          TEXT PRIMARY KEY,
      url         TEXT NOT NULL,
      event_types TEXT NOT NULL,          -- JSON array, ["*"] means all events
      secret      TEXT NOT NULL,
      created_at  INTEGER NOT NULL,       -- epoch ms
      disabled_at INTEGER,                -- epoch ms when auto/manual disabled; NULL = enabled
      consecutive_failures INTEGER NOT NULL DEFAULT 0  -- consecutive dead-lettered deliveries
    );

    CREATE TABLE IF NOT EXISTS events (
      id              TEXT PRIMARY KEY,
      type            TEXT NOT NULL,
      payload         TEXT NOT NULL,      -- JSON
      idempotency_key TEXT UNIQUE,        -- NULL when the publisher sent none
      created_at      INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deliveries (
      id              TEXT PRIMARY KEY,
      event_id        TEXT NOT NULL REFERENCES events(id),
      endpoint_id     TEXT NOT NULL REFERENCES endpoints(id),
      status          TEXT NOT NULL CHECK (status IN ('pending','succeeded','dead')),
      attempts        INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,   -- epoch ms; the worker polls on this
      claimed_by      TEXT,               -- worker id holding the lease; NULL = unclaimed
      lease_expires_at INTEGER,           -- epoch ms; claim is stealable after this
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_deliveries_due
      ON deliveries (status, next_attempt_at);

    CREATE TABLE IF NOT EXISTS delivery_attempts (
      id             TEXT PRIMARY KEY,
      delivery_id    TEXT NOT NULL REFERENCES deliveries(id),
      attempt_number INTEGER NOT NULL,
      status_code    INTEGER,             -- NULL when no response arrived
      latency_ms     INTEGER NOT NULL,
      error          TEXT,                -- NULL on an HTTP response
      attempted_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_attempts_delivery
      ON delivery_attempts (delivery_id, attempt_number);

    CREATE TABLE IF NOT EXISTS alert_outbox (
      id              TEXT PRIMARY KEY,
      endpoint_id     TEXT NOT NULL,
      payload         TEXT NOT NULL,      -- JSON EndpointDisabledAlert
      status          TEXT NOT NULL CHECK (status IN ('pending','sent','dead')),
      attempts        INTEGER NOT NULL DEFAULT 0,  -- POSTs made, across all processes
      next_attempt_at INTEGER NOT NULL,   -- epoch ms; a worker drains rows due by now
      last_status_code INTEGER,           -- NULL when the last POST got no response
      last_error      TEXT,               -- NULL after a successful POST
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_alert_outbox_due
      ON alert_outbox (status, next_attempt_at);
  `);
  // Migration for databases created before worker leases existed:
  // CREATE TABLE IF NOT EXISTS leaves an old table untouched, so add
  // the lease columns explicitly when they are missing.
  const columns = db
    .prepare("PRAGMA table_info(deliveries)")
    .all() as unknown as { name: string }[];
  const names = new Set(columns.map((c) => c.name));
  if (!names.has("claimed_by")) {
    db.exec("ALTER TABLE deliveries ADD COLUMN claimed_by TEXT");
  }
  if (!names.has("lease_expires_at")) {
    db.exec("ALTER TABLE deliveries ADD COLUMN lease_expires_at INTEGER");
  }
  // Migration for databases created before endpoint auto-disable existed.
  const endpointColumns = db
    .prepare("PRAGMA table_info(endpoints)")
    .all() as unknown as { name: string }[];
  const endpointNames = new Set(endpointColumns.map((c) => c.name));
  if (!endpointNames.has("disabled_at")) {
    db.exec("ALTER TABLE endpoints ADD COLUMN disabled_at INTEGER");
  }
  if (!endpointNames.has("consecutive_failures")) {
    db.exec(
      "ALTER TABLE endpoints ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0",
    );
  }
  return db;
}
