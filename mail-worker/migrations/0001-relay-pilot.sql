CREATE TABLE IF NOT EXISTS relay_incoming (
  delivery_id TEXT PRIMARY KEY,
  issuer TEXT NOT NULL,
  envelope_from TEXT NOT NULL,
  envelope_to TEXT NOT NULL,
  object_key TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  lease_until INTEGER,
  lease_token TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK(status IN ('queued','leased','done','dead'))
);
CREATE INDEX IF NOT EXISTS relay_incoming_ready
  ON relay_incoming(status,available_at,lease_until);
-- Apply once after initializing the upstream Cloud Mail schema. Do not re-run on a migrated database.
ALTER TABLE email ADD COLUMN relay_delivery_id TEXT;
CREATE UNIQUE INDEX email_relay_delivery_id ON email(relay_delivery_id);
