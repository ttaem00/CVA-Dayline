CREATE TABLE IF NOT EXISTS dayline_api_snapshots (
  snapshot_key TEXT PRIMARY KEY,
  corpus_revision TEXT NOT NULL,
  etag TEXT NOT NULL,
  payload_gzip BLOB NOT NULL,
  byte_length INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dayline_api_snapshots_updated
  ON dayline_api_snapshots(updated_at DESC);
