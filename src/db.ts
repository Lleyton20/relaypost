import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

/**
 * Open (or create) the SQLite database and apply the schema.
 * node:sqlite ships with Node 22+, so RelayPost has no native dependencies.
 */
export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS endpoints (
      id          TEXT PRIMARY KEY,
      url         TEXT NOT NULL,
      event_types TEXT NOT NULL,          -- JSON array, ["*"] means all events
      secret      TEXT NOT NULL,
      created_at  INTEGER NOT NULL        -- epoch ms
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
  `);
  return db;
}
