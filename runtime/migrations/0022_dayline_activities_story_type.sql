-- Allow 'story' in dayline_activities.activity_type and upgrade existing story rows.
-- Uses child-table backup/rebuild so it runs safely with PRAGMA foreign_keys = ON
-- in both local node:sqlite and remote Cloudflare D1.

CREATE TABLE dayline_activity_memberships_mig0022 AS
SELECT
  activity_id,
  broadcast_key,
  local_date,
  participation_role,
  is_actual_participation,
  evidence,
  source_ids_json,
  updated_at
FROM dayline_activity_memberships;

DROP TABLE dayline_activity_memberships;

CREATE TABLE dayline_activities_mig0022 (
  activity_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  title TEXT NOT NULL,
  activity_type TEXT NOT NULL CHECK (activity_type IN ('tournament', 'server', 'collab', 'event', 'story')),
  official_ranges_json TEXT NOT NULL DEFAULT '[]',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1)),
  updated_at TEXT NOT NULL
);

INSERT INTO dayline_activities_mig0022 (
  activity_id,
  channel_id,
  title,
  activity_type,
  official_ranges_json,
  aliases_json,
  summary,
  source_ids_json,
  withdrawn,
  updated_at
)
SELECT
  activity_id,
  channel_id,
  title,
  CASE
    WHEN activity_type = 'event' AND (activity_id LIKE 'story-%' OR source_ids_json LIKE '%"story"%') THEN 'story'
    ELSE activity_type
  END,
  official_ranges_json,
  aliases_json,
  summary,
  source_ids_json,
  withdrawn,
  updated_at
FROM dayline_activities;

DROP TABLE dayline_activities;
ALTER TABLE dayline_activities_mig0022 RENAME TO dayline_activities;

CREATE TABLE dayline_activity_memberships (
  activity_id TEXT NOT NULL,
  broadcast_key TEXT NOT NULL,
  local_date TEXT NOT NULL,
  participation_role TEXT NOT NULL DEFAULT 'actual_participation' CHECK (participation_role IN ('actual_participation', 'practice', 'spectating', 'prep', 'recap', 'mention')),
  is_actual_participation INTEGER NOT NULL DEFAULT 1 CHECK (is_actual_participation IN (0, 1)),
  evidence TEXT NOT NULL DEFAULT '',
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (activity_id, broadcast_key, local_date, participation_role),
  FOREIGN KEY (activity_id) REFERENCES dayline_activities(activity_id)
);

INSERT INTO dayline_activity_memberships (
  activity_id,
  broadcast_key,
  local_date,
  participation_role,
  is_actual_participation,
  evidence,
  source_ids_json,
  updated_at
)
SELECT
  activity_id,
  broadcast_key,
  local_date,
  participation_role,
  is_actual_participation,
  evidence,
  source_ids_json,
  updated_at
FROM dayline_activity_memberships_mig0022;

DROP TABLE dayline_activity_memberships_mig0022;

CREATE INDEX dayline_activity_memberships_broadcast ON dayline_activity_memberships(broadcast_key, local_date);
