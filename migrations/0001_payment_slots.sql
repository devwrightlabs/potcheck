-- PotCheck server-side payment lock. LOCAL ONLY until Brenden approves creating the live D1 database and applying this migration.
CREATE TABLE IF NOT EXISTS payment_slots (
  uid TEXT PRIMARY KEY,
  reservation_id TEXT NOT NULL,
  payment_id TEXT,
  sku TEXT,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_unlocks (
  payment_id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  sku TEXT NOT NULL,
  unlocked_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_unlocks_uid ON payment_unlocks (uid);
