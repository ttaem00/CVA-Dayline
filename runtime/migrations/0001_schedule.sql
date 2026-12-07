CREATE TABLE IF NOT EXISTS schedule_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  draft_version INTEGER NOT NULL DEFAULT 0,
  draft_json TEXT NOT NULL,
  published_version INTEGER NOT NULL DEFAULT 0,
  published_json TEXT,
  published_at TEXT
);

CREATE TABLE IF NOT EXISTS schedule_revisions (
  version INTEGER PRIMARY KEY,
  content_json TEXT NOT NULL,
  published_at TEXT NOT NULL,
  editor_email TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  subscription_json TEXT NOT NULL,
  notify_changes INTEGER NOT NULL DEFAULT 1,
  notify_start INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_deliveries (
  subscription_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  event_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (subscription_id, kind, event_key)
);

CREATE INDEX IF NOT EXISTS push_deliveries_ready
ON push_deliveries (status, lease_until, created_at);
