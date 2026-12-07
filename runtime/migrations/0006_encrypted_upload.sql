-- Replay metadata only; public schedule and broadcast data are unaffected.
CREATE TABLE IF NOT EXISTS schedule_upload_nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS schedule_upload_nonce_expiry ON schedule_upload_nonces(expires_at);
