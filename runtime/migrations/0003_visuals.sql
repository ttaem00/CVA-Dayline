ALTER TABLE broadcast_records ADD COLUMN visual_json TEXT NOT NULL DEFAULT '{}';
CREATE TABLE schedule_images (
  id TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  published INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
