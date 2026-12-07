CREATE TABLE broadcast_records (
  source TEXT NOT NULL,
  record_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  ended_ms INTEGER NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (source, record_id)
);
CREATE INDEX broadcast_records_date ON broadcast_records(local_date, ended_ms);
