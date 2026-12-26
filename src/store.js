import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tenants (
    id      TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    site_id TEXT,
    url     TEXT
  );
  CREATE TABLE IF NOT EXISTS accounts (
    id        INTEGER PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(id),
    ref       TEXT NOT NULL,
    sealed    TEXT NOT NULL,
    UNIQUE (tenant_id, ref)
  );
  CREATE TABLE IF NOT EXISTS payments (
    id            TEXT PRIMARY KEY,
    tenant_id     TEXT NOT NULL REFERENCES tenants(id),
    account_id    INTEGER NOT NULL REFERENCES accounts(id),
    wix_id        TEXT NOT NULL,
    amount        INTEGER NOT NULL,
    status        TEXT NOT NULL DEFAULT 'PENDING',
    error         TEXT,
    checkout_url  TEXT,
    return_urls   TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    next_check_at INTEGER NOT NULL,
    UNIQUE (tenant_id, wix_id)
  );
  CREATE INDEX IF NOT EXISTS payments_due ON payments (next_check_at) WHERE status = 'PENDING';
  CREATE TABLE IF NOT EXISTS refunds (
    id            TEXT PRIMARY KEY,
    payment_id    TEXT NOT NULL REFERENCES payments(id),
    wix_id        TEXT NOT NULL,
    amount        INTEGER NOT NULL,
    status        TEXT NOT NULL DEFAULT 'PENDING',
    error         TEXT,
    created_at    INTEGER NOT NULL,
    next_check_at INTEGER NOT NULL,
    UNIQUE (payment_id, wix_id)
  );
  CREATE INDEX IF NOT EXISTS refunds_due ON refunds (next_check_at) WHERE status = 'PENDING';
  -- Results waiting to be reported to Wix. Kept until Wix accepts them.
  CREATE TABLE IF NOT EXISTS events (
    id              INTEGER PRIMARY KEY,
    dedupe_key      TEXT NOT NULL UNIQUE,
    payment_id      TEXT NOT NULL REFERENCES payments(id),
    interim         INTEGER NOT NULL DEFAULT 0,
    body            TEXT NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    done            INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS events_due ON events (next_attempt_at) WHERE done = 0;
`;

export function openStore(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);

  const cache = new Map();
  const sql = (text) => {
    if (!cache.has(text)) cache.set(text, db.prepare(text));
    return cache.get(text);
  };

  return {
    get: (text, ...args) => sql(text).get(...args),
    all: (text, ...args) => sql(text).all(...args),
    run: (text, ...args) => sql(text).run(...args),
    /** `fn` must be synchronous. */
    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    close: () => db.close(),
  };
}
