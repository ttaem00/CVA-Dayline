-- Permanent deletion is explicit and guarded inside one D1 batch. This
-- migration adds policy metadata only; it never deletes existing records.
CREATE INDEX collab_reservations_event_end ON collab_reservations(event_id,ends_ms);
CREATE INDEX collab_participants_person_event ON collab_participants(person_id,event_id);
CREATE INDEX collab_tokens_person_event ON collab_tokens(person_id,event_id);
CREATE INDEX collab_tokens_event ON collab_tokens(event_id);
CREATE INDEX collab_busy_person ON collab_busy(person_id);
CREATE INDEX collab_room_sessions_person_event ON collab_room_sessions(person_id,event_id);
CREATE INDEX collab_room_sessions_requested_person_event ON collab_room_sessions(requested_person_id,event_id);
CREATE INDEX collab_changes_person_event ON collab_changes(person_id,event_id);
CREATE VIEW collab_purge_state AS
WITH reference AS (
  SELECT e.id,
    CASE WHEN e.selected_candidate_id IS NOT NULL AND e.status IN ('confirmed','cancelled') THEN
      (SELECT c.ends_ms FROM collab_candidates c WHERE c.event_id=e.id AND c.id=e.selected_candidate_id)
    ELSE COALESCE(
      (SELECT MAX(c.ends_ms) FROM collab_candidates c WHERE c.event_id=e.id),
      CASE WHEN e.status='cancelled' THEN (
        SELECT MAX(CAST(strftime('%s',ch.created_at) AS INTEGER)*1000
          +CAST(substr(strftime('%f',ch.created_at),4,3) AS INTEGER))
        FROM collab_changes ch WHERE ch.event_id=e.id AND ch.action='cancel'
      ) END
    ) END AS reference_ms
  FROM collab_events e
)
SELECT r.id,r.reference_ms,
  CASE WHEN r.reference_ms IS NOT NULL THEN
    CAST(strftime('%s',date(r.reference_ms/1000.0,'unixepoch','+9 hours','start of month','+1 month')) AS INTEGER)*1000
    -32400000 + ((r.reference_ms+32400000)%86400000)
    +(MIN(
      CAST(strftime('%d',r.reference_ms/1000.0,'unixepoch','+9 hours') AS INTEGER),
      CAST(strftime('%d',date(r.reference_ms/1000.0,'unixepoch','+9 hours','start of month','+2 months','-1 day')) AS INTEGER)
    )-1)*86400000
  END AS eligible_ms,
  (SELECT MAX(res.ends_ms) FROM collab_reservations res WHERE res.event_id=r.id) AS reservation_end_ms,
  EXISTS (
    SELECT 1 FROM schedule_state s,json_each(s.draft_json,'$.events') public_event
      WHERE json_extract(public_event.value,'$.id')='collab-'||r.id
    UNION ALL
    SELECT 1 FROM schedule_state s,json_each(s.published_json,'$.events') public_event
      WHERE json_extract(public_event.value,'$.id')='collab-'||r.id
  ) AS dayline_linked,
  EXISTS (
    SELECT 1 FROM collab_people g WHERE g.guest_event_id=r.id AND (
      EXISTS (SELECT 1 FROM collab_participants p WHERE p.person_id=g.id AND p.event_id<>r.id)
      OR EXISTS (SELECT 1 FROM collab_tokens t WHERE t.person_id=g.id AND t.event_id IS NOT r.id)
      OR EXISTS (SELECT 1 FROM collab_busy b WHERE b.person_id=g.id)
      OR EXISTS (SELECT 1 FROM collab_reservations res WHERE res.person_id=g.id AND res.event_id IS NOT r.id)
      OR EXISTS (SELECT 1 FROM collab_room_sessions s WHERE (s.person_id=g.id OR s.requested_person_id=g.id) AND s.event_id<>r.id)
      OR EXISTS (SELECT 1 FROM collab_changes ch WHERE ch.person_id=g.id AND ch.event_id IS NOT r.id)
    )
  ) AS guest_cross_reference
FROM reference r;

CREATE TABLE collab_purge_guards (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  reference_ms INTEGER,
  eligible_ms INTEGER,
  mode TEXT NOT NULL CHECK (mode IN ('manual','retention')),
  now_ms INTEGER NOT NULL
);
CREATE TRIGGER collab_purge_validate BEFORE INSERT ON collab_purge_guards BEGIN
  SELECT RAISE(ABORT,'COLLAB_FORBIDDEN') WHERE NOT EXISTS (
    SELECT 1 FROM collab_write_guards w WHERE w.id=NEW.id AND w.event_id=NEW.event_id
      AND ((NEW.mode='manual' AND w.required_role='host')
        OR (NEW.mode='retention' AND w.required_role='retention' AND w.token_hash IS NULL))
      AND w.expected_version IS NOT NULL AND w.expected_status IS NOT NULL AND w.now_ms>=NEW.now_ms
  );
  SELECT RAISE(ABORT,'COLLAB_STALE') WHERE NOT EXISTS (
    SELECT 1 FROM collab_purge_state p WHERE p.id=NEW.event_id AND p.reference_ms IS NEW.reference_ms AND p.eligible_ms IS NEW.eligible_ms
  );
  SELECT RAISE(ABORT,'COLLAB_DAYLINE_ADMIN_REQUIRED') WHERE NEW.mode='manual'
    AND EXISTS (SELECT 1 FROM collab_write_guards w WHERE w.id=NEW.id AND w.token_hash IS NOT NULL)
    AND EXISTS (SELECT 1 FROM collab_purge_state p WHERE p.id=NEW.event_id AND p.dayline_linked=1);
  SELECT RAISE(ABORT,'COLLAB_PURGE_BLOCKED') WHERE EXISTS (
    SELECT 1 FROM collab_purge_state p WHERE p.id=NEW.event_id AND
      (p.guest_cross_reference=1 OR (NEW.mode='retention' AND
        (p.reference_ms IS NULL OR p.eligible_ms>NEW.now_ms OR p.reservation_end_ms>NEW.now_ms)))
  );
END;
CREATE TRIGGER collab_event_delete_guard BEFORE DELETE ON collab_events
WHEN NOT EXISTS (SELECT 1 FROM collab_purge_guards p WHERE p.event_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'COLLAB_FORBIDDEN'); END;

-- One anonymous status row lets operations observe the existing cron's most
-- recent cleanup without retaining titles, people, event IDs or capabilities.
CREATE TABLE collab_retention_state (
  id INTEGER PRIMARY KEY CHECK (id=1),
  last_run_at TEXT NOT NULL,
  scanned INTEGER NOT NULL,
  removed INTEGER NOT NULL,
  skipped INTEGER NOT NULL,
  failed INTEGER NOT NULL,
  has_more INTEGER NOT NULL CHECK (has_more IN (0,1))
);
