-- Covering and lookup indexes for fast /api/period fingerprint + bounded range reads
CREATE INDEX IF NOT EXISTS idx_broadcast_records_ended
  ON broadcast_records(ended_ms, start_at, record_id, local_date);

CREATE INDEX IF NOT EXISTS idx_dayline_archive_videos_kind_pub
  ON dayline_archive_videos(video_kind, published_on, platform, video_id);

CREATE INDEX IF NOT EXISTS idx_dayline_curations_withdrawn
  ON dayline_curations(withdrawn, updated_at);

CREATE INDEX IF NOT EXISTS idx_dayline_activities_withdrawn
  ON dayline_activities(withdrawn, activity_id);

CREATE INDEX IF NOT EXISTS idx_dayline_vodmatch_status
  ON dayline_vodmatch_intervals(status, attribution_tier, edit_video_id, edit_start_sec);

CREATE INDEX IF NOT EXISTS idx_dayline_video_observations_obs
  ON dayline_video_observations(observed_at DESC, platform, video_id);
