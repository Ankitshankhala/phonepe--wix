import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DB_PATH = process.env.DATABASE_URL || path.join(__dirname, 'phonepe_spi.db');

const db = new Database(DB_PATH);

// Performance and integrity pragmas
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS tenants (
    id            TEXT PRIMARY KEY,
    merchant_id   TEXT NOT NULL,
    salt_key      TEXT NOT NULL,
    salt_index    INTEGER DEFAULT 1,
    is_production INTEGER DEFAULT 0,
    created_at    TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS transactions (
    wix_txn_id       TEXT PRIMARY KEY,
    phonepe_order_id TEXT,
    instance_id      TEXT NOT NULL,
    status           TEXT DEFAULT 'PENDING',
    amount           INTEGER,
    created_at       TEXT DEFAULT (datetime('now')),
    updated_at       TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (instance_id) REFERENCES tenants(id)
  );
`);

// ── Tenant operations ──────────────────────────────────────────────────────

/**
 * Insert or replace a tenant record.
 * saltKey must already be AES-256-GCM encrypted before calling this.
 */
export function upsertTenant({ instanceId, merchantId, saltKey, saltIndex = 1, isProduction = false }) {
  const stmt = db.prepare(`
    INSERT INTO tenants (id, merchant_id, salt_key, salt_index, is_production)
    VALUES (@id, @merchant_id, @salt_key, @salt_index, @is_production)
    ON CONFLICT(id) DO UPDATE SET
      merchant_id   = excluded.merchant_id,
      salt_key      = excluded.salt_key,
      salt_index    = excluded.salt_index,
      is_production = excluded.is_production
  `);
  stmt.run({
    id: instanceId,
    merchant_id: merchantId,
    salt_key: saltKey,
    salt_index: saltIndex,
    is_production: isProduction ? 1 : 0,
  });
}

/**
 * Retrieve a tenant by instanceId. Returns null if not found.
 */
export function getTenant(instanceId) {
  const row = db.prepare('SELECT * FROM tenants WHERE id = ?').get(instanceId);
  if (!row) return null;
  return {
    instanceId: row.id,
    merchantId: row.merchant_id,
    saltKey: row.salt_key,       // still encrypted — caller must decrypt
    saltIndex: row.salt_index,
    isProduction: row.is_production === 1,
    createdAt: row.created_at,
  };
}

/**
 * Remove a tenant and their transactions.
 */
export function deleteTenant(instanceId) {
  db.prepare('DELETE FROM transactions WHERE instance_id = ?').run(instanceId);
  db.prepare('DELETE FROM tenants WHERE id = ?').run(instanceId);
}

// ── Transaction operations ─────────────────────────────────────────────────

/**
 * Create a new transaction in PENDING state.
 */
export function createTransaction({ wixTxnId, phonePeOrderId, instanceId, amount }) {
  db.prepare(`
    INSERT INTO transactions (wix_txn_id, phonepe_order_id, instance_id, amount)
    VALUES (?, ?, ?, ?)
  `).run(wixTxnId, phonePeOrderId || null, instanceId, amount);
}

/**
 * Update a transaction's status and set updated_at to now.
 */
export function updateTransactionStatus(wixTxnId, status) {
  db.prepare(`
    UPDATE transactions
    SET status = ?, updated_at = datetime('now')
    WHERE wix_txn_id = ?
  `).run(status, wixTxnId);
}

/**
 * Fetch a single transaction by Wix transaction ID.
 */
export function getTransaction(wixTxnId) {
  const row = db.prepare('SELECT * FROM transactions WHERE wix_txn_id = ?').get(wixTxnId);
  if (!row) return null;
  return {
    wixTxnId: row.wix_txn_id,
    phonePeOrderId: row.phonepe_order_id,
    instanceId: row.instance_id,
    status: row.status,
    amount: row.amount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
