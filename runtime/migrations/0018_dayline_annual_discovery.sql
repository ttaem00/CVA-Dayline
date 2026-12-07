-- Additive annual discovery, search projection, VODMatch intervals, activity arcs,
-- curation scores, and monthly reconciliation tables. Preserves 0001..0016 owners.

ALTER TABLE dayline_archive_videos ADD COLUMN search_text TEXT NOT NULL DEFAULT '';
ALTER TABLE dayline_archive_videos ADD COLUMN search_fields_json TEXT NOT NULL DEFAULT '["videoId","title"]';
ALTER TABLE dayline_archive_videos ADD COLUMN video_kind TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE dayline_archive_videos ADD COLUMN playback_status TEXT NOT NULL DEFAULT 'unverified';
ALTER TABLE dayline_archive_videos ADD COLUMN match_status TEXT NOT NULL DEFAULT 'unmatched';

CREATE INDEX dayline_archive_videos_kind ON dayline_archive_videos(video_kind, match_status, platform, video_id);

CREATE TABLE dayline_video_observations (
  platform TEXT NOT NULL CHECK (platform IN ('youtube', 'chzzk')),
  video_id TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  source_id TEXT NOT NULL,
  view_count INTEGER,
  like_count INTEGER,
  comment_count INTEGER,
  most_replayed_json TEXT,
  raw_sha256 TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (platform, video_id, observed_at, source_id),
  FOREIGN KEY (platform, video_id) REFERENCES dayline_archive_videos(platform, video_id)
);
CREATE INDEX dayline_video_observations_lookup ON dayline_video_observations(platform, video_id, observed_at DESC);

CREATE TABLE dayline_vodmatch_intervals (
  interval_id TEXT PRIMARY KEY,
  edit_platform TEXT NOT NULL CHECK (edit_platform = 'youtube'),
  edit_video_id TEXT NOT NULL,
  source_platform TEXT NOT NULL CHECK (source_platform IN ('chzzk', 'youtube')),
  source_video_id TEXT NOT NULL,
  broadcast_id TEXT,
  source_id TEXT NOT NULL,
  reference_asset_id TEXT NOT NULL DEFAULT '',
  edit_start_sec REAL NOT NULL CHECK (edit_start_sec >= 0),
  edit_end_sec REAL NOT NULL CHECK (edit_end_sec > edit_start_sec),
  source_start_sec REAL NOT NULL CHECK (source_start_sec >= 0),
  source_end_sec REAL NOT NULL CHECK (source_end_sec > source_start_sec),
  attribution_tier TEXT NOT NULL CHECK (attribution_tier IN ('single_broadcast_primary', 'multi_broadcast_segments', 'partial_interval_only', 'held_media_mismatch')),
  assembly_job_id TEXT NOT NULL DEFAULT '',
  assembly_revision TEXT NOT NULL,
  media_signature TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'verified' CHECK (status IN ('verified', 'held', 'withdrawn')),
  updated_at TEXT NOT NULL,
  CHECK (NOT (attribution_tier = 'held_media_mismatch' AND status = 'verified'))
);
CREATE INDEX dayline_vodmatch_intervals_edit ON dayline_vodmatch_intervals(edit_platform, edit_video_id, status);
CREATE INDEX dayline_vodmatch_intervals_source ON dayline_vodmatch_intervals(source_platform, source_video_id, status);

CREATE TABLE dayline_activities (
  activity_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  title TEXT NOT NULL,
  activity_type TEXT NOT NULL CHECK (activity_type IN ('tournament', 'server', 'collab', 'event')),
  official_ranges_json TEXT NOT NULL DEFAULT '[]',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1)),
  updated_at TEXT NOT NULL
);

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
CREATE INDEX dayline_activity_memberships_broadcast ON dayline_activity_memberships(broadcast_key, local_date);

CREATE TABLE dayline_curations (
  broadcast_key TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  is_key INTEGER NOT NULL DEFAULT 0 CHECK (is_key IN (0, 1)),
  curation_source TEXT NOT NULL DEFAULT 'quantitative' CHECK (curation_source IN ('quantitative', 'llm_blind', 'manager', 'hybrid')),
  role_label TEXT NOT NULL DEFAULT '',
  display_title TEXT NOT NULL DEFAULT '',
  what_happened TEXT NOT NULL DEFAULT '',
  why_watch TEXT NOT NULL DEFAULT '',
  scenes_json TEXT NOT NULL DEFAULT '[]',
  game_chapters_json TEXT NOT NULL DEFAULT '[]',
  score_snapshot_json TEXT NOT NULL DEFAULT '{}',
  llm_proposal_json TEXT NOT NULL DEFAULT '{}',
  manager_locked INTEGER NOT NULL DEFAULT 0 CHECK (manager_locked IN (0, 1)),
  withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1)),
  updated_at TEXT NOT NULL
);
CREATE INDEX dayline_curations_channel ON dayline_curations(channel_id, is_key, withdrawn);

CREATE TABLE dayline_monthly_reconciliations (
  channel_id TEXT NOT NULL,
  period_end TEXT NOT NULL,
  month TEXT NOT NULL,
  cursor_complete INTEGER NOT NULL DEFAULT 0 CHECK (cursor_complete IN (0, 1)),
  inventory_complete INTEGER NOT NULL DEFAULT 0 CHECK (inventory_complete IN (0, 1)),
  reconciliation_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (channel_id, period_end, month)
);
