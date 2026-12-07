-- Room links are public event invitations, never a participant identity.
ALTER TABLE collab_people ADD COLUMN guest_event_id TEXT REFERENCES collab_events(id);
CREATE INDEX collab_people_guest_event ON collab_people(guest_event_id);

DROP TRIGGER collab_people_capacity;
CREATE TRIGGER collab_people_capacity BEFORE INSERT ON collab_people BEGIN
  SELECT RAISE(ABORT,'COLLAB_CAPACITY') WHERE NEW.guest_event_id IS NULL
    AND (SELECT COUNT(*) FROM collab_people WHERE guest_event_id IS NULL)>=500;
  SELECT RAISE(ABORT,'COLLAB_CAPACITY') WHERE NEW.guest_event_id IS NOT NULL
    AND (SELECT COUNT(*) FROM collab_people WHERE guest_event_id IS NOT NULL)>=10000;
  SELECT RAISE(ABORT,'COLLAB_STATE') WHERE NEW.guest_event_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM collab_events WHERE id=NEW.guest_event_id AND status='polling');
END;
CREATE TRIGGER collab_guest_participant_scope BEFORE INSERT ON collab_participants
WHEN EXISTS (SELECT 1 FROM collab_people WHERE id=NEW.person_id AND guest_event_id IS NOT NULL AND guest_event_id<>NEW.event_id)
BEGIN SELECT RAISE(ABORT,'COLLAB_FORBIDDEN'); END;
CREATE TRIGGER collab_guest_token_scope BEFORE INSERT ON collab_tokens
WHEN EXISTS (SELECT 1 FROM collab_people WHERE id=NEW.person_id AND guest_event_id IS NOT NULL
  AND (NEW.role<>'participant' OR guest_event_id<>NEW.event_id))
BEGIN SELECT RAISE(ABORT,'COLLAB_FORBIDDEN'); END;

CREATE TABLE collab_rooms (
  token_hash TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES collab_events(id),
  expires_ms INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  created_at TEXT NOT NULL
);
CREATE INDEX collab_rooms_event ON collab_rooms(event_id,revoked);
CREATE TABLE collab_room_sessions (
  token_hash TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES collab_events(id),
  requested_name TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  requested_person_id TEXT REFERENCES collab_people(id),
  person_id TEXT REFERENCES collab_people(id),
  status TEXT NOT NULL CHECK (status IN ('pending','active','rejected')),
  expires_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (status<>'active' OR person_id IS NOT NULL)
);
CREATE INDEX collab_room_sessions_event ON collab_room_sessions(event_id,status,expires_ms);
CREATE TRIGGER collab_room_session_identity BEFORE UPDATE ON collab_room_sessions BEGIN
  SELECT RAISE(ABORT,'COLLAB_FORBIDDEN') WHERE NEW.token_hash<>OLD.token_hash OR NEW.event_id<>OLD.event_id
    OR NEW.requested_name<>OLD.requested_name OR NEW.request_fingerprint<>OLD.request_fingerprint
    OR NEW.requested_person_id IS NOT OLD.requested_person_id OR NEW.expires_ms>OLD.expires_ms;
  SELECT RAISE(ABORT,'COLLAB_FORBIDDEN') WHERE NEW.status='active' AND OLD.status='pending' AND (
    OLD.requested_person_id IS NULL OR NEW.person_id IS NOT OLD.requested_person_id OR NOT EXISTS (
      SELECT 1 FROM collab_participants p JOIN collab_people pe ON pe.id=p.person_id
      WHERE p.event_id=NEW.event_id AND p.person_id=NEW.person_id AND pe.name=NEW.requested_name
    )
  );
  SELECT RAISE(ABORT,'COLLAB_AUTH') WHERE NEW.status='active' AND OLD.status='pending'
    AND NEW.expires_ms<=(SELECT MAX(now_ms) FROM collab_write_guards WHERE event_id=NEW.event_id);
END;

-- These rows live only inside a D1 batch. Existing token guards stay intact;
-- the extra guard rechecks the public room and the cookie identity at commit.
CREATE TABLE collab_room_join_guards (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  room_hash TEXT,
  session_hash TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('join','session','approve','reject')),
  requested_name TEXT,
  requested_person_id TEXT,
  now_ms INTEGER NOT NULL
);
CREATE TRIGGER collab_room_join_validate BEFORE INSERT ON collab_room_join_guards BEGIN
  SELECT RAISE(ABORT,'COLLAB_AUTH') WHERE NEW.mode IN ('join','session') AND NOT EXISTS (
    SELECT 1 FROM collab_rooms WHERE token_hash=NEW.room_hash AND event_id=NEW.event_id AND revoked=0 AND expires_ms>NEW.now_ms
  );
  SELECT RAISE(ABORT,'COLLAB_STATE') WHERE NEW.mode='join' AND NOT EXISTS (
    SELECT 1 FROM collab_events WHERE id=NEW.event_id AND status='polling'
  );
  SELECT RAISE(ABORT,'COLLAB_FORBIDDEN') WHERE NEW.mode='join' AND (
    EXISTS (SELECT 1 FROM collab_room_sessions WHERE token_hash=NEW.session_hash)
    OR EXISTS (SELECT 1 FROM collab_tokens WHERE token_hash=NEW.session_hash)
  );
  SELECT RAISE(ABORT,'COLLAB_FORBIDDEN') WHERE NEW.mode='join' AND NEW.requested_person_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM collab_participants p JOIN collab_people pe ON pe.id=p.person_id
    WHERE p.event_id=NEW.event_id AND p.person_id=NEW.requested_person_id AND pe.name=NEW.requested_name
  );
  SELECT RAISE(ABORT,'COLLAB_STALE') WHERE NEW.mode='join' AND NEW.requested_person_id IS NULL AND EXISTS (
    SELECT 1 FROM collab_participants p JOIN collab_people pe ON pe.id=p.person_id
    WHERE p.event_id=NEW.event_id AND pe.name=NEW.requested_name
  );
  SELECT RAISE(ABORT,'COLLAB_AUTH') WHERE NEW.mode='session' AND NOT EXISTS (
    SELECT 1 FROM collab_room_sessions s JOIN collab_tokens t ON t.token_hash=s.token_hash
    JOIN collab_participants p ON p.event_id=s.event_id AND p.person_id=s.person_id
    WHERE s.token_hash=NEW.session_hash AND s.event_id=NEW.event_id AND s.status='active' AND s.expires_ms>NEW.now_ms
      AND t.role='participant' AND t.event_id=s.event_id AND t.person_id=s.person_id AND t.revoked=0 AND t.expires_ms>NEW.now_ms
  );
  SELECT RAISE(ABORT,'COLLAB_STATE') WHERE NEW.mode IN ('approve','reject') AND NOT EXISTS (
    SELECT 1 FROM collab_room_sessions s WHERE s.token_hash=NEW.session_hash AND s.event_id=NEW.event_id
      AND s.status='pending' AND s.expires_ms>NEW.now_ms AND s.requested_name=NEW.requested_name
      AND s.requested_person_id=NEW.requested_person_id
  );
  SELECT RAISE(ABORT,'COLLAB_FORBIDDEN') WHERE NEW.mode IN ('approve','reject') AND NOT EXISTS (
    SELECT 1 FROM collab_participants p JOIN collab_people pe ON pe.id=p.person_id
    WHERE p.event_id=NEW.event_id AND p.person_id=NEW.requested_person_id AND pe.name=NEW.requested_name
  );
END;
