-- Private collaboration data is deliberately separate from the public schedule.
CREATE TABLE collab_people (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  streamer_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE collab_events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'polling' CHECK (status IN ('polling','confirmed','cancelled')),
  version INTEGER NOT NULL DEFAULT 1,
  candidate_version INTEGER NOT NULL DEFAULT 1,
  selected_candidate_id TEXT,
  allow_participant_invites INTEGER NOT NULL DEFAULT 0 CHECK (allow_participant_invites = 0),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE collab_candidates (
  event_id TEXT NOT NULL REFERENCES collab_events(id),
  id TEXT NOT NULL,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  starts_ms INTEGER NOT NULL,
  ends_ms INTEGER NOT NULL CHECK (ends_ms > starts_ms),
  PRIMARY KEY (event_id,id)
);
CREATE TABLE collab_participants (
  event_id TEXT NOT NULL REFERENCES collab_events(id),
  person_id TEXT NOT NULL REFERENCES collab_people(id),
  required INTEGER NOT NULL DEFAULT 0 CHECK (required IN (0,1)),
  attendance TEXT NOT NULL DEFAULT 'pending' CHECK (attendance IN ('pending','attending','declined','withdrawn')),
  PRIMARY KEY (event_id,person_id)
);
CREATE TABLE collab_responses (
  event_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  candidate_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('available','unavailable','maybe')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (event_id,person_id,candidate_id),
  FOREIGN KEY (event_id,person_id) REFERENCES collab_participants(event_id,person_id),
  FOREIGN KEY (event_id,candidate_id) REFERENCES collab_candidates(event_id,id)
);
CREATE TABLE collab_tokens (
  token_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('host','participant','personal')),
  event_id TEXT REFERENCES collab_events(id),
  person_id TEXT REFERENCES collab_people(id),
  expires_ms INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  created_at TEXT NOT NULL,
  CHECK ((role='host' AND event_id IS NOT NULL AND person_id IS NULL)
      OR (role='participant' AND event_id IS NOT NULL AND person_id IS NOT NULL)
      OR (role='personal' AND event_id IS NULL AND person_id IS NOT NULL))
);
CREATE INDEX collab_tokens_scope ON collab_tokens(role,event_id,person_id,revoked);
CREATE TABLE collab_busy (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES collab_people(id),
  title TEXT NOT NULL,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  starts_ms INTEGER NOT NULL,
  ends_ms INTEGER NOT NULL CHECK (ends_ms > starts_ms),
  created_at TEXT NOT NULL
);
CREATE TABLE collab_reservations (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES collab_people(id),
  event_id TEXT REFERENCES collab_events(id),
  busy_id TEXT REFERENCES collab_busy(id),
  starts_ms INTEGER NOT NULL,
  ends_ms INTEGER NOT NULL CHECK (ends_ms > starts_ms),
  UNIQUE (person_id,event_id),
  UNIQUE (busy_id),
  CHECK ((event_id IS NULL) <> (busy_id IS NULL))
);
CREATE INDEX collab_reservations_person_time ON collab_reservations(person_id,starts_ms,ends_ms);
-- Guards live only within a D1 batch. They close read/check/write races for
-- versions and revoked capabilities; every successful batch deletes its guard.
CREATE TABLE collab_write_guards (
  id TEXT PRIMARY KEY,
  event_id TEXT,
  expected_version INTEGER,
  expected_status TEXT,
  token_hash TEXT,
  required_role TEXT,
  person_id TEXT,
  now_ms INTEGER NOT NULL
);
CREATE TABLE collab_changes (
  id TEXT PRIMARY KEY,
  event_id TEXT,
  person_id TEXT,
  action TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX collab_changes_event ON collab_changes(event_id,created_at);

CREATE TRIGGER collab_people_capacity BEFORE INSERT ON collab_people
WHEN (SELECT COUNT(*) FROM collab_people)>=500
BEGIN SELECT RAISE(ABORT,'COLLAB_CAPACITY'); END;
CREATE TRIGGER collab_events_capacity BEFORE INSERT ON collab_events
WHEN (SELECT COUNT(*) FROM collab_events)>=500
BEGIN SELECT RAISE(ABORT,'COLLAB_CAPACITY'); END;
CREATE TRIGGER collab_participant_capacity BEFORE INSERT ON collab_participants
WHEN (SELECT COUNT(*) FROM collab_participants WHERE event_id=NEW.event_id)>=20
BEGIN SELECT RAISE(ABORT,'COLLAB_CAPACITY'); END;
CREATE TRIGGER collab_candidate_capacity BEFORE INSERT ON collab_candidates
WHEN (SELECT COUNT(*) FROM collab_candidates WHERE event_id=NEW.event_id)>=10
BEGIN SELECT RAISE(ABORT,'COLLAB_CAPACITY'); END;
CREATE TRIGGER collab_busy_capacity BEFORE INSERT ON collab_busy
WHEN (SELECT COUNT(*) FROM collab_busy WHERE person_id=NEW.person_id)>=500
BEGIN SELECT RAISE(ABORT,'COLLAB_CAPACITY'); END;

CREATE TRIGGER collab_guard_validate BEFORE INSERT ON collab_write_guards BEGIN
  SELECT RAISE(ABORT,'COLLAB_AUTH') WHERE NEW.token_hash IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM collab_tokens t WHERE t.token_hash=NEW.token_hash
      AND t.revoked=0 AND t.expires_ms>NEW.now_ms
  );
  SELECT RAISE(ABORT,'COLLAB_FORBIDDEN') WHERE NEW.token_hash IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM collab_tokens t WHERE t.token_hash=NEW.token_hash AND (
      (NEW.required_role='host' AND t.role='host' AND t.event_id=NEW.event_id)
      OR (NEW.required_role='personal' AND t.role='personal' AND t.person_id=NEW.person_id)
      OR (NEW.required_role='self' AND t.person_id=NEW.person_id AND (
        (t.role='participant' AND t.event_id=NEW.event_id) OR t.role='personal'))
    )
  );
  SELECT RAISE(ABORT,'COLLAB_STALE') WHERE NEW.event_id IS NOT NULL AND NEW.expected_version IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM collab_events e WHERE e.id=NEW.event_id AND e.version=NEW.expected_version
  );
  SELECT RAISE(ABORT,'COLLAB_STATE') WHERE NEW.event_id IS NOT NULL AND NEW.expected_status IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM collab_events e WHERE e.id=NEW.event_id AND e.status=NEW.expected_status
  );
END;
CREATE TRIGGER collab_reservation_insert BEFORE INSERT ON collab_reservations
WHEN EXISTS (SELECT 1 FROM collab_reservations r WHERE r.person_id=NEW.person_id
  AND r.starts_ms<NEW.ends_ms AND r.ends_ms>NEW.starts_ms)
BEGIN SELECT RAISE(ABORT,'COLLAB_CONFLICT'); END;
CREATE TRIGGER collab_reservation_update BEFORE UPDATE ON collab_reservations
WHEN EXISTS (SELECT 1 FROM collab_reservations r WHERE r.person_id=NEW.person_id AND r.id<>NEW.id
  AND r.starts_ms<NEW.ends_ms AND r.ends_ms>NEW.starts_ms)
BEGIN SELECT RAISE(ABORT,'COLLAB_CONFLICT'); END;
CREATE TRIGGER collab_confirm_ready BEFORE UPDATE OF status ON collab_events
WHEN NEW.status='confirmed' AND OLD.status<>'confirmed' BEGIN
  SELECT RAISE(ABORT,'COLLAB_STATE') WHERE OLD.status<>'polling' OR NOT EXISTS (
    SELECT 1 FROM collab_candidates c WHERE c.event_id=NEW.id AND c.id=NEW.selected_candidate_id
  );
  SELECT RAISE(ABORT,'COLLAB_REQUIRED') WHERE EXISTS (
    SELECT 1 FROM collab_participants p WHERE p.event_id=NEW.id AND p.required=1
      AND (p.attendance IN ('declined','withdrawn') OR NOT EXISTS (
        SELECT 1 FROM collab_responses r WHERE r.event_id=p.event_id AND r.person_id=p.person_id
          AND r.candidate_id=NEW.selected_candidate_id AND r.candidate_version=NEW.candidate_version AND r.status='available'
      ))
  ) OR NOT EXISTS (
    SELECT 1 FROM collab_participants p JOIN collab_responses r
      ON r.event_id=p.event_id AND r.person_id=p.person_id
    WHERE p.event_id=NEW.id AND p.attendance NOT IN ('declined','withdrawn')
      AND r.candidate_id=NEW.selected_candidate_id AND r.candidate_version=NEW.candidate_version AND r.status='available'
  );
END;
CREATE TRIGGER collab_confirm_attendance AFTER UPDATE OF status ON collab_events
WHEN NEW.status='confirmed' AND OLD.status<>'confirmed' BEGIN
  UPDATE collab_participants SET attendance='attending' WHERE event_id=NEW.id
    AND attendance NOT IN ('declined','withdrawn') AND EXISTS (
      SELECT 1 FROM collab_responses r WHERE r.event_id=NEW.id AND r.person_id=collab_participants.person_id
        AND r.candidate_id=NEW.selected_candidate_id AND r.candidate_version=NEW.candidate_version AND r.status='available'
    );
END;
CREATE TRIGGER collab_attendance_ready BEFORE UPDATE OF attendance ON collab_participants
WHEN NEW.attendance='attending' AND OLD.attendance<>'attending'
  AND NOT EXISTS (SELECT 1 FROM collab_events e WHERE e.id=NEW.event_id AND e.status='confirmed')
BEGIN SELECT RAISE(ABORT,'COLLAB_STATE'); END;
CREATE TRIGGER collab_attendance_reserve AFTER UPDATE OF attendance ON collab_participants
WHEN NEW.attendance='attending' AND OLD.attendance<>'attending' BEGIN
  INSERT INTO collab_reservations (id,person_id,event_id,starts_ms,ends_ms)
    SELECT 'event:'||NEW.event_id||':'||NEW.person_id,NEW.person_id,NEW.event_id,c.starts_ms,c.ends_ms
    FROM collab_events e JOIN collab_candidates c ON c.event_id=e.id AND c.id=e.selected_candidate_id
    WHERE e.id=NEW.event_id AND e.status='confirmed';
END;
CREATE TRIGGER collab_attendance_release AFTER UPDATE OF attendance ON collab_participants
WHEN NEW.attendance<>'attending' AND OLD.attendance='attending' BEGIN
  DELETE FROM collab_reservations WHERE event_id=NEW.event_id AND person_id=NEW.person_id;
END;
CREATE TRIGGER collab_cancel_release AFTER UPDATE OF status ON collab_events
WHEN NEW.status='cancelled' AND OLD.status<>'cancelled' BEGIN
  DELETE FROM collab_reservations WHERE event_id=NEW.id;
END;
CREATE TRIGGER collab_busy_reserve AFTER INSERT ON collab_busy BEGIN
  INSERT INTO collab_reservations (id,person_id,busy_id,starts_ms,ends_ms)
    VALUES ('busy:'||NEW.id,NEW.person_id,NEW.id,NEW.starts_ms,NEW.ends_ms);
END;
CREATE TRIGGER collab_busy_release AFTER DELETE ON collab_busy BEGIN
  DELETE FROM collab_reservations WHERE busy_id=OLD.id;
END;
