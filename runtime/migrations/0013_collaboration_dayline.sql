-- Only reviewed public fields enter the ordinary Dayline draft. Link metadata
-- stays private, and a source change never publishes or removes anything.
CREATE TABLE collab_dayline_links (
  event_id TEXT PRIMARY KEY REFERENCES collab_events(id) ON DELETE CASCADE,
  schedule_event_id TEXT NOT NULL UNIQUE,
  source_version INTEGER NOT NULL CHECK(source_version>=1),
  starts_ms INTEGER NOT NULL,
  ends_ms INTEGER NOT NULL CHECK(ends_ms>starts_ms),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(schedule_event_id='collab-'||event_id)
);
CREATE TABLE collab_dayline_guards (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  event_version INTEGER NOT NULL,
  event_status TEXT NOT NULL,
  starts_ms INTEGER,
  ends_ms INTEGER,
  draft_version INTEGER NOT NULL
);
CREATE TABLE collab_dayline_purge_guards (
  id TEXT PRIMARY KEY,
  event_ids TEXT NOT NULL,
  state_exists INTEGER NOT NULL CHECK(state_exists IN(0,1)),
  draft_version INTEGER NOT NULL,
  published_version INTEGER NOT NULL,
  draft_json TEXT NOT NULL,
  published_json TEXT,
  next_draft_json TEXT NOT NULL,
  next_published_json TEXT
);
CREATE TRIGGER collab_dayline_purge_validate BEFORE INSERT ON collab_dayline_purge_guards BEGIN
  SELECT RAISE(ABORT,'DAYLINE_PURGE_STALE') WHERE NEW.state_exists=0 AND EXISTS(SELECT 1 FROM schedule_state WHERE id=1);
  SELECT RAISE(ABORT,'DAYLINE_PURGE_STALE') WHERE NEW.state_exists=1 AND NOT EXISTS(
    SELECT 1 FROM schedule_state WHERE id=1 AND draft_version=NEW.draft_version
      AND published_version=NEW.published_version AND draft_json=NEW.draft_json AND published_json IS NEW.published_json
  );
  SELECT RAISE(ABORT,'DAYLINE_PURGE_SCOPE') WHERE NOT json_valid(NEW.event_ids) OR json_type(NEW.event_ids)<>'array';
  SELECT RAISE(ABORT,'DAYLINE_PURGE_SCOPE') WHERE json_array_length(NEW.event_ids)<1 OR json_array_length(NEW.event_ids)>1000;
  SELECT RAISE(ABORT,'DAYLINE_PURGE_SCOPE') WHERE NEW.next_draft_json<>json_set(NEW.draft_json,'$.events',json(COALESCE((
    SELECT json_group_array(json(item.value)) FROM json_each(NEW.draft_json,'$.events') item
    WHERE json_extract(item.value,'$.id') NOT IN(SELECT 'collab-'||value FROM json_each(NEW.event_ids))
  ),'[]')));
  SELECT RAISE(ABORT,'DAYLINE_PURGE_SCOPE') WHERE
    (NEW.published_json IS NULL AND NEW.next_published_json IS NOT NULL)
    OR (NEW.published_json IS NOT NULL AND NEW.next_published_json IS NOT
    json_set(NEW.published_json,'$.events',json(COALESCE((
      SELECT json_group_array(json(item.value)) FROM json_each(NEW.published_json,'$.events') item
      WHERE json_extract(item.value,'$.id') NOT IN(SELECT 'collab-'||value FROM json_each(NEW.event_ids))
    ),'[]'))));
END;
CREATE TRIGGER collab_dayline_guard_validate BEFORE INSERT ON collab_dayline_guards BEGIN
  SELECT RAISE(ABORT,'DAYLINE_STALE') WHERE NOT EXISTS(
    SELECT 1 FROM schedule_state WHERE id=1 AND draft_version=NEW.draft_version
  );
  SELECT RAISE(ABORT,'DAYLINE_STALE') WHERE NOT EXISTS(
    SELECT 1 FROM collab_events e WHERE e.id=NEW.event_id AND e.version=NEW.event_version AND e.status=NEW.event_status
      AND (NEW.starts_ms IS NULL OR EXISTS(
        SELECT 1 FROM collab_candidates c WHERE c.event_id=e.id AND c.id=e.selected_candidate_id
          AND c.starts_ms=NEW.starts_ms AND c.ends_ms=NEW.ends_ms
      ))
  );
END;
-- This runs inside the existing publish UPDATE, so source validation and
-- public adoption cannot race. collab-* IDs are reserved for these links.
CREATE TRIGGER collab_dayline_publish_source BEFORE UPDATE OF published_json,published_version ON schedule_state
WHEN NEW.published_version<>OLD.published_version AND NOT EXISTS(
  SELECT 1 FROM collab_dayline_purge_guards g WHERE g.published_version=OLD.published_version
    AND g.published_json IS OLD.published_json AND g.next_published_json IS NEW.published_json
    AND NEW.published_version=OLD.published_version+1
) BEGIN
  SELECT RAISE(ABORT,'DAYLINE_SOURCE_STALE') WHERE EXISTS(
    SELECT 1 FROM json_each(NEW.published_json,'$.events') item
    WHERE substr(json_extract(item.value,'$.id'),1,7)='collab-' AND NOT EXISTS(
      SELECT 1 FROM collab_dayline_links l JOIN collab_events e ON e.id=l.event_id
        JOIN collab_candidates c ON c.event_id=e.id AND c.id=e.selected_candidate_id
      WHERE l.schedule_event_id=json_extract(item.value,'$.id') AND e.status='confirmed'
        AND l.starts_ms=c.starts_ms AND l.ends_ms=c.ends_ms
        AND json_extract(item.value,'$.startAt')=c.start_at
        AND json_extract(item.value,'$.date')=substr(c.start_at,1,10)
        AND json_extract(item.value,'$.status')='confirmed'
        AND COALESCE(json_extract(item.value,'$.kind'),'broadcast')='broadcast'
    )
  );
END;
