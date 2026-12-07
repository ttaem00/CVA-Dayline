-- Additive public metadata only; existing plans and observed records stay owned
-- by their original tables. Relations never manufacture an ended broadcast.
CREATE TABLE dayline_archive_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL DEFAULT 0,
  operation_token TEXT NOT NULL DEFAULT ''
);
INSERT INTO dayline_archive_state (id) VALUES (1);

CREATE TABLE dayline_archive_videos (
  platform TEXT NOT NULL CHECK (platform IN ('youtube', 'chzzk')),
  video_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  title TEXT NOT NULL,
  published_on TEXT,
  metadata_json TEXT NOT NULL,
  PRIMARY KEY (platform, video_id)
);
CREATE INDEX dayline_archive_videos_published ON dayline_archive_videos(published_on, platform, video_id);

CREATE TABLE dayline_archive_relations (
  platform TEXT NOT NULL,
  video_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('upload', 'broadcast_edit', 'broadcast_replay')),
  source_url TEXT NOT NULL,
  evidence TEXT NOT NULL,
  PRIMARY KEY (platform, video_id, local_date, relation),
  FOREIGN KEY (platform, video_id) REFERENCES dayline_archive_videos(platform, video_id)
);
CREATE INDEX dayline_archive_relations_date ON dayline_archive_relations(local_date, platform, video_id);

CREATE TABLE dayline_archive_summaries (
  video_no TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  title TEXT NOT NULL,
  broadcast_date TEXT,
  metadata_json TEXT NOT NULL,
  catalogue_json TEXT NOT NULL
);
CREATE INDEX dayline_archive_summaries_date ON dayline_archive_summaries(broadcast_date, video_no);
