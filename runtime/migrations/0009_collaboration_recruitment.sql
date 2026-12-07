-- NULL requirements preserve the consent rules of existing timed invitations.
-- Recruiting is derived from polling events with zero candidates; no status rebuild.
ALTER TABLE collab_events ADD COLUMN requirements_json TEXT DEFAULT NULL CHECK (requirements_json IS NULL OR json_valid(requirements_json));
ALTER TABLE collab_participants ADD COLUMN participation TEXT DEFAULT NULL CHECK (participation IS NULL OR participation IN ('yes','maybe','no'));
ALTER TABLE collab_participants ADD COLUMN role_id TEXT;
ALTER TABLE collab_participants ADD COLUMN team_id TEXT;

-- Use the same unique-person cohort for every AND condition and reservations.
-- The view is also usable AFTER status changes to confirmed.
CREATE VIEW collab_candidate_members AS
SELECT p.event_id,p.person_id,p.required,p.attendance,p.participation,p.role_id,p.team_id,c.id AS candidate_id
FROM collab_participants p JOIN collab_events e ON e.id=p.event_id
JOIN collab_candidates c ON c.event_id=p.event_id
JOIN collab_responses r ON r.event_id=p.event_id AND r.person_id=p.person_id AND r.candidate_id=c.id
WHERE p.attendance NOT IN ('declined','withdrawn')
  AND (p.participation='yes' OR (e.requirements_json IS NULL AND p.participation IS NULL))
  AND r.candidate_version=e.candidate_version AND r.status='available';

CREATE VIEW collab_requirement_teams AS
WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<20)
SELECT e.id AS event_id,'team'||numbers.n AS team_id
FROM collab_events e JOIN numbers ON numbers.n<=COALESCE(json_extract(e.requirements_json,'$.teamCount'),0);

DROP TRIGGER collab_confirm_ready;
CREATE TRIGGER collab_confirm_ready BEFORE UPDATE OF status ON collab_events
WHEN NEW.status='confirmed' AND OLD.status<>'confirmed' BEGIN
  SELECT RAISE(ABORT,'COLLAB_STATE') WHERE OLD.status<>'polling' OR NOT EXISTS (
    SELECT 1 FROM collab_candidates c WHERE c.event_id=NEW.id AND c.id=NEW.selected_candidate_id
  );
  SELECT RAISE(ABORT,'COLLAB_REQUIRED') WHERE EXISTS (
    SELECT 1 FROM collab_participants p WHERE p.event_id=NEW.id AND p.required=1 AND NOT EXISTS (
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

DROP TRIGGER collab_confirm_attendance;
CREATE TRIGGER collab_confirm_attendance AFTER UPDATE OF status ON collab_events
WHEN NEW.status='confirmed' AND OLD.status<>'confirmed' BEGIN
  UPDATE collab_participants SET attendance='attending' WHERE event_id=NEW.id AND person_id IN (
    SELECT person_id FROM collab_candidate_members WHERE event_id=NEW.id AND candidate_id=NEW.selected_candidate_id
  );
END;
