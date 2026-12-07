-- Lifecycle changes preserve event, participant, response and capability history.
-- Archived events stay cancelled; restoring visibility never restores bookings.
ALTER TABLE collab_events ADD COLUMN archived_at TEXT DEFAULT NULL CHECK (archived_at IS NULL OR status='cancelled');
ALTER TABLE collab_participants ADD COLUMN removed_at TEXT DEFAULT NULL;
ALTER TABLE collab_write_guards ADD COLUMN reset_room_hash TEXT;
ALTER TABLE collab_write_guards ADD COLUMN reset_session_hash TEXT;

DROP TRIGGER collab_events_capacity;
CREATE TRIGGER collab_events_capacity BEFORE INSERT ON collab_events
WHEN NEW.status<>'cancelled' AND (SELECT COUNT(*) FROM collab_events WHERE status<>'cancelled')>=500
BEGIN SELECT RAISE(ABORT,'COLLAB_CAPACITY'); END;
CREATE TRIGGER collab_events_reactivate_capacity BEFORE UPDATE OF status ON collab_events
WHEN OLD.status='cancelled' AND NEW.status<>'cancelled'
  AND (SELECT COUNT(*) FROM collab_events WHERE status<>'cancelled')>=500
BEGIN SELECT RAISE(ABORT,'COLLAB_CAPACITY'); END;

DROP TRIGGER collab_participant_capacity;
CREATE TRIGGER collab_participant_capacity BEFORE INSERT ON collab_participants
WHEN NEW.removed_at IS NULL AND (SELECT COUNT(*) FROM collab_participants WHERE event_id=NEW.event_id AND removed_at IS NULL)>=20
BEGIN SELECT RAISE(ABORT,'COLLAB_CAPACITY'); END;
CREATE TRIGGER collab_participant_restore_capacity BEFORE UPDATE OF removed_at ON collab_participants
WHEN OLD.removed_at IS NOT NULL AND NEW.removed_at IS NULL
  AND (SELECT COUNT(*) FROM collab_participants WHERE event_id=NEW.event_id AND removed_at IS NULL)>=20
BEGIN SELECT RAISE(ABORT,'COLLAB_CAPACITY'); END;
CREATE TRIGGER collab_participant_lifecycle_state BEFORE UPDATE OF removed_at ON collab_participants
WHEN NEW.removed_at IS NOT OLD.removed_at
  AND NOT EXISTS (SELECT 1 FROM collab_events WHERE id=NEW.event_id AND status='polling')
BEGIN SELECT RAISE(ABORT,'COLLAB_STATE'); END;
CREATE TRIGGER collab_participant_token_active BEFORE INSERT ON collab_tokens
WHEN NEW.role='participant' AND NOT EXISTS (
  SELECT 1 FROM collab_participants WHERE event_id=NEW.event_id AND person_id=NEW.person_id AND removed_at IS NULL
)
BEGIN SELECT RAISE(ABORT,'COLLAB_FORBIDDEN'); END;
CREATE TRIGGER collab_removed_participant_attendance BEFORE UPDATE OF attendance ON collab_participants
WHEN NEW.removed_at IS NOT NULL AND NEW.attendance='attending'
BEGIN SELECT RAISE(ABORT,'COLLAB_FORBIDDEN'); END;

DROP TRIGGER collab_guard_validate;
CREATE TRIGGER collab_guard_validate BEFORE INSERT ON collab_write_guards BEGIN
  SELECT RAISE(ABORT,'COLLAB_AUTH') WHERE NEW.token_hash IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM collab_tokens t WHERE t.token_hash=NEW.token_hash AND t.revoked=0 AND t.expires_ms>NEW.now_ms
  );
  SELECT RAISE(ABORT,'COLLAB_FORBIDDEN') WHERE NEW.token_hash IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM collab_tokens t WHERE t.token_hash=NEW.token_hash AND (
      (NEW.required_role='host' AND t.role='host' AND t.event_id=NEW.event_id)
      OR (NEW.required_role='personal' AND t.role='personal' AND t.person_id=NEW.person_id)
      OR (NEW.required_role='self' AND t.person_id=NEW.person_id
        AND EXISTS (SELECT 1 FROM collab_participants p WHERE p.event_id=NEW.event_id AND p.person_id=NEW.person_id AND p.removed_at IS NULL)
        AND ((t.role='participant' AND t.event_id=NEW.event_id) OR t.role='personal'))
    )
  );
  SELECT RAISE(ABORT,'COLLAB_STALE') WHERE NEW.event_id IS NOT NULL AND NEW.expected_version IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM collab_events e WHERE e.id=NEW.event_id AND e.version=NEW.expected_version
  );
  SELECT RAISE(ABORT,'COLLAB_STATE') WHERE NEW.event_id IS NOT NULL AND NEW.expected_status IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM collab_events e WHERE e.id=NEW.event_id AND e.status=NEW.expected_status
  );
END;
CREATE TRIGGER collab_room_reset_validate BEFORE INSERT ON collab_write_guards
WHEN NEW.reset_session_hash IS NOT NULL BEGIN
  SELECT RAISE(ABORT,'COLLAB_AUTH') WHERE NOT EXISTS (
    SELECT 1 FROM collab_rooms r WHERE r.token_hash=NEW.reset_room_hash AND r.event_id=NEW.event_id AND r.revoked=0 AND r.expires_ms>NEW.now_ms
  );
  SELECT RAISE(ABORT,'COLLAB_STATE') WHERE NOT EXISTS (
    SELECT 1 FROM collab_room_sessions s WHERE s.token_hash=NEW.reset_session_hash AND s.event_id=NEW.event_id
      AND s.status IN ('pending','rejected') AND s.expires_ms>NEW.now_ms
  );
END;

DROP VIEW collab_candidate_members;
CREATE VIEW collab_candidate_members AS
SELECT p.event_id,p.person_id,p.required,p.attendance,p.participation,p.role_id,p.team_id,c.id AS candidate_id
FROM collab_participants p JOIN collab_events e ON e.id=p.event_id
JOIN collab_candidates c ON c.event_id=p.event_id
JOIN collab_responses r ON r.event_id=p.event_id AND r.person_id=p.person_id AND r.candidate_id=c.id
WHERE p.removed_at IS NULL AND p.attendance NOT IN ('declined','withdrawn')
  AND (p.participation='yes' OR (e.requirements_json IS NULL AND p.participation IS NULL))
  AND r.candidate_version=e.candidate_version AND r.status='available';

DROP TRIGGER collab_confirm_ready;
CREATE TRIGGER collab_confirm_ready BEFORE UPDATE OF status ON collab_events
WHEN NEW.status='confirmed' AND OLD.status<>'confirmed' BEGIN
  SELECT RAISE(ABORT,'COLLAB_STATE') WHERE OLD.status<>'polling' OR NOT EXISTS (
    SELECT 1 FROM collab_candidates c WHERE c.event_id=NEW.id AND c.id=NEW.selected_candidate_id
  );
  SELECT RAISE(ABORT,'COLLAB_REQUIRED') WHERE EXISTS (
    SELECT 1 FROM collab_participants p WHERE p.event_id=NEW.id AND p.removed_at IS NULL AND p.required=1 AND NOT EXISTS (
      SELECT 1 FROM collab_candidate_members m WHERE m.event_id=NEW.id AND m.person_id=p.person_id AND m.candidate_id=NEW.selected_candidate_id
    )
  ) OR NOT EXISTS (
    SELECT 1 FROM collab_candidate_members m WHERE m.event_id=NEW.id AND m.candidate_id=NEW.selected_candidate_id
  );
  SELECT RAISE(ABORT,'COLLAB_REQUIREMENTS') WHERE (
    SELECT COUNT(*) FROM collab_candidate_members m WHERE m.event_id=NEW.id AND m.candidate_id=NEW.selected_candidate_id
  )<COALESCE(json_extract(NEW.requirements_json,'$.minParticipants'),1);
  SELECT RAISE(ABORT,'COLLAB_REQUIREMENTS') WHERE EXISTS (
    SELECT 1 FROM collab_requirement_teams t WHERE t.event_id=NEW.id AND (
      SELECT COUNT(*) FROM collab_candidate_members m WHERE m.event_id=NEW.id AND m.candidate_id=NEW.selected_candidate_id AND m.team_id=t.team_id
    )<json_extract(NEW.requirements_json,'$.teamSize')
  );
  SELECT RAISE(ABORT,'COLLAB_REQUIREMENTS') WHERE EXISTS (
    SELECT 1 FROM json_each(NEW.requirements_json,'$.roles') role WHERE json_extract(role.value,'$.scope')='overall' AND (
      SELECT COUNT(*) FROM collab_candidate_members m WHERE m.event_id=NEW.id AND m.candidate_id=NEW.selected_candidate_id AND m.role_id=json_extract(role.value,'$.id')
    )<json_extract(role.value,'$.minCount')
  );
  SELECT RAISE(ABORT,'COLLAB_REQUIREMENTS') WHERE EXISTS (
    SELECT 1 FROM json_each(NEW.requirements_json,'$.roles') role JOIN collab_requirement_teams t ON t.event_id=NEW.id
    WHERE json_extract(role.value,'$.scope')='perTeam' AND (
      SELECT COUNT(*) FROM collab_candidate_members m WHERE m.event_id=NEW.id AND m.candidate_id=NEW.selected_candidate_id
        AND m.role_id=json_extract(role.value,'$.id') AND m.team_id=t.team_id
    )<json_extract(role.value,'$.minCount')
  );
END;

DROP TRIGGER collab_room_session_identity;
CREATE TRIGGER collab_room_session_identity BEFORE UPDATE ON collab_room_sessions BEGIN
  SELECT RAISE(ABORT,'COLLAB_FORBIDDEN') WHERE NEW.token_hash<>OLD.token_hash OR NEW.event_id<>OLD.event_id
    OR NEW.requested_name<>OLD.requested_name OR NEW.request_fingerprint<>OLD.request_fingerprint
    OR NEW.requested_person_id IS NOT OLD.requested_person_id OR NEW.expires_ms>OLD.expires_ms;
  SELECT RAISE(ABORT,'COLLAB_FORBIDDEN') WHERE NEW.status='active' AND OLD.status='pending' AND (
    OLD.requested_person_id IS NULL OR NEW.person_id IS NOT OLD.requested_person_id OR NOT EXISTS (
      SELECT 1 FROM collab_participants p JOIN collab_people pe ON pe.id=p.person_id
      WHERE p.event_id=NEW.event_id AND p.person_id=NEW.person_id AND p.removed_at IS NULL AND pe.name=NEW.requested_name
    )
  );
  SELECT RAISE(ABORT,'COLLAB_AUTH') WHERE NEW.status='active' AND OLD.status='pending'
    AND NEW.expires_ms<=(SELECT MAX(now_ms) FROM collab_write_guards WHERE event_id=NEW.event_id);
END;

DROP TRIGGER collab_room_join_validate;
CREATE TRIGGER collab_room_join_validate BEFORE INSERT ON collab_room_join_guards BEGIN
  SELECT RAISE(ABORT,'COLLAB_AUTH') WHERE NEW.mode IN ('join','session') AND NOT EXISTS (
    SELECT 1 FROM collab_rooms WHERE token_hash=NEW.room_hash AND event_id=NEW.event_id AND revoked=0 AND expires_ms>NEW.now_ms
  );
  SELECT RAISE(ABORT,'COLLAB_STATE') WHERE NEW.mode='join' AND NOT EXISTS (
    SELECT 1 FROM collab_events WHERE id=NEW.event_id AND status IN ('polling','confirmed') AND archived_at IS NULL
  );
  SELECT RAISE(ABORT,'COLLAB_STATE') WHERE NEW.mode='join' AND NEW.requested_person_id IS NULL
    AND EXISTS (SELECT 1 FROM collab_events WHERE id=NEW.event_id AND status='confirmed');
  SELECT RAISE(ABORT,'COLLAB_FORBIDDEN') WHERE NEW.mode='join' AND (
    EXISTS (SELECT 1 FROM collab_room_sessions WHERE token_hash=NEW.session_hash)
    OR EXISTS (SELECT 1 FROM collab_tokens WHERE token_hash=NEW.session_hash)
  );
  SELECT RAISE(ABORT,'COLLAB_FORBIDDEN') WHERE NEW.mode='join' AND NEW.requested_person_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM collab_participants p JOIN collab_people pe ON pe.id=p.person_id
    WHERE p.event_id=NEW.event_id AND p.person_id=NEW.requested_person_id AND p.removed_at IS NULL AND pe.name=NEW.requested_name
  );
  SELECT RAISE(ABORT,'COLLAB_STALE') WHERE NEW.mode='join' AND NEW.requested_person_id IS NULL AND EXISTS (
    SELECT 1 FROM collab_participants p JOIN collab_people pe ON pe.id=p.person_id
    WHERE p.event_id=NEW.event_id AND pe.name=NEW.requested_name
  );
  SELECT RAISE(ABORT,'COLLAB_AUTH') WHERE NEW.mode='session' AND NOT EXISTS (
    SELECT 1 FROM collab_room_sessions s JOIN collab_tokens t ON t.token_hash=s.token_hash
    JOIN collab_participants p ON p.event_id=s.event_id AND p.person_id=s.person_id AND p.removed_at IS NULL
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
    WHERE p.event_id=NEW.event_id AND p.person_id=NEW.requested_person_id AND p.removed_at IS NULL AND pe.name=NEW.requested_name
  );
END;
