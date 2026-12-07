ALTER TABLE push_subscriptions ADD COLUMN notify_live INTEGER NOT NULL DEFAULT 0;
ALTER TABLE push_subscriptions ADD COLUMN live_since_ms INTEGER;

CREATE TABLE live_observation (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL,
  live_id TEXT,
  opened_at_ms INTEGER,
  checked_at_ms INTEGER NOT NULL
);

CREATE TABLE live_observation_days (
  date TEXT PRIMARY KEY,
  evidence_json TEXT NOT NULL,
  checked_at_ms INTEGER NOT NULL,
  had_open INTEGER NOT NULL DEFAULT 0,
  overnight INTEGER NOT NULL DEFAULT 0
);
