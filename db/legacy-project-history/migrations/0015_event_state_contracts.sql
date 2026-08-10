-- F0 review remediation: enforce the event-state combinations at the SQLite
-- owner boundary as well as in TypeScript. This prevents a future adapter or
-- restore from bypassing SourceEvidence, Inbox or AgentRuntime invariants.

CREATE TABLE migration_0015_state_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0015_state_guard (valid)
SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM lag_connector_inbox
  WHERE COALESCE((
    (event_kind = 'USER_PROMPT_SUBMITTED' AND stop_cycle IS NULL AND stop_hook_active IS NULL)
    OR
    (event_kind = 'ASSISTANT_STOP_OBSERVED' AND stop_cycle >= 1 AND stop_hook_active IN (0, 1))
  ), 0) = 0
  OR (status = 'accepted' AND (payload IS NULL OR turn_id IS NULL))
  OR (status IN ('committed', 'discarded', 'failed') AND payload IS NOT NULL)
) THEN 1 ELSE 0 END;

DELETE FROM migration_0015_state_guard;
INSERT INTO migration_0015_state_guard (valid)
SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM se_source_revisions
  WHERE COALESCE((
    (event_kind = 'USER_PROMPT_SUBMITTED' AND role = 'user'
      AND stop_cycle IS NULL AND stop_hook_active IS NULL)
    OR
    (event_kind = 'ASSISTANT_STOP_OBSERVED' AND role = 'assistant'
      AND stop_cycle >= 1 AND stop_hook_active IN (0, 1))
  ), 0) = 0
) THEN 1 ELSE 0 END;

DELETE FROM migration_0015_state_guard;
INSERT INTO migration_0015_state_guard (valid)
SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM ar_context_delivery_results
  WHERE (outcome IN ('DELIVERED', 'TRUNCATED')) != (context_pack_identity IS NOT NULL)
) THEN 1 ELSE 0 END;

DROP TABLE migration_0015_state_guard;

CREATE UNIQUE INDEX se_source_revisions_stop_cycle_unique
  ON se_source_revisions (source_id, stop_cycle)
  WHERE event_kind = 'ASSISTANT_STOP_OBSERVED';

CREATE TRIGGER lag_connector_inbox_state_contract_insert
BEFORE INSERT ON lag_connector_inbox
WHEN COALESCE((
  (
    (NEW.event_kind = 'USER_PROMPT_SUBMITTED'
      AND NEW.stop_cycle IS NULL AND NEW.stop_hook_active IS NULL)
    OR
    (NEW.event_kind = 'ASSISTANT_STOP_OBSERVED'
      AND NEW.stop_cycle >= 1 AND NEW.stop_hook_active IN (0, 1))
  )
  AND (
    (NEW.status = 'accepted' AND NEW.payload IS NOT NULL AND NEW.turn_id IS NOT NULL)
    OR
    (NEW.status IN ('committed', 'discarded', 'failed') AND NEW.payload IS NULL)
  )
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid ConnectorInbox event state');
END;

CREATE TRIGGER lag_connector_inbox_state_contract_update
BEFORE UPDATE OF event_kind, stop_cycle, stop_hook_active, status, payload, turn_id
ON lag_connector_inbox
WHEN COALESCE((
  (
    (NEW.event_kind = 'USER_PROMPT_SUBMITTED'
      AND NEW.stop_cycle IS NULL AND NEW.stop_hook_active IS NULL)
    OR
    (NEW.event_kind = 'ASSISTANT_STOP_OBSERVED'
      AND NEW.stop_cycle >= 1 AND NEW.stop_hook_active IN (0, 1))
  )
  AND (
    (NEW.status = 'accepted' AND NEW.payload IS NOT NULL AND NEW.turn_id IS NOT NULL)
    OR
    (NEW.status IN ('committed', 'discarded', 'failed') AND NEW.payload IS NULL)
  )
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid ConnectorInbox event state');
END;

CREATE TRIGGER se_source_revisions_state_contract_insert
BEFORE INSERT ON se_source_revisions
WHEN COALESCE((
  (NEW.event_kind = 'USER_PROMPT_SUBMITTED' AND NEW.role = 'user'
    AND NEW.stop_cycle IS NULL AND NEW.stop_hook_active IS NULL)
  OR
  (NEW.event_kind = 'ASSISTANT_STOP_OBSERVED' AND NEW.role = 'assistant'
    AND NEW.stop_cycle >= 1 AND NEW.stop_hook_active IN (0, 1))
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid SourceRevision event state');
END;

CREATE TRIGGER se_source_revisions_state_contract_update
BEFORE UPDATE OF event_kind, role, stop_cycle, stop_hook_active
ON se_source_revisions
WHEN COALESCE((
  (NEW.event_kind = 'USER_PROMPT_SUBMITTED' AND NEW.role = 'user'
    AND NEW.stop_cycle IS NULL AND NEW.stop_hook_active IS NULL)
  OR
  (NEW.event_kind = 'ASSISTANT_STOP_OBSERVED' AND NEW.role = 'assistant'
    AND NEW.stop_cycle >= 1 AND NEW.stop_hook_active IN (0, 1))
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid SourceRevision event state');
END;

CREATE TRIGGER ar_context_delivery_state_contract_insert
BEFORE INSERT ON ar_context_delivery_results
WHEN (NEW.outcome IN ('DELIVERED', 'TRUNCATED')) != (NEW.context_pack_identity IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'invalid ContextDelivery result state');
END;

CREATE TRIGGER ar_context_delivery_state_contract_update
BEFORE UPDATE OF outcome, context_pack_identity ON ar_context_delivery_results
WHEN (NEW.outcome IN ('DELIVERED', 'TRUNCATED')) != (NEW.context_pack_identity IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'invalid ContextDelivery result state');
END;
