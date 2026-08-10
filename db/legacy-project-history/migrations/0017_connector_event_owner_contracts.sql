-- F0 review remediation: ConnectorTurn owns monotonic acceptance-time Stop
-- cycles, SourceEvidence owns long-lived event idempotency, and ConnectorInbox
-- is a bounded acceptance buffer with complete terminal-state invariants.

ALTER TABLE lag_connector_turns
  ADD COLUMN last_stop_cycle INTEGER NOT NULL DEFAULT 0
    CHECK (last_stop_cycle >= 0);

-- DeletionGeneration already identifies the newest barrier. Retaining older
-- Tombstones or propagation operations for the same target adds no authority
-- and makes diagnostics/history grow without bound.
DELETE FROM dl_deletion_tombstones AS older
WHERE EXISTS (
  SELECT 1 FROM dl_deletion_tombstones AS newer
  WHERE newer.target_type = older.target_type
    AND newer.target_key = older.target_key
    AND (
      newer.generation > older.generation
      OR (newer.generation = older.generation
          AND newer.source_generation > older.source_generation)
      OR (newer.generation = older.generation
          AND newer.source_generation = older.source_generation
          AND newer.tombstone_id > older.tombstone_id)
    )
);

CREATE UNIQUE INDEX dl_deletion_tombstones_one_per_target
  ON dl_deletion_tombstones (target_type, target_key);

DELETE FROM dl_lifecycle_operations AS older
WHERE EXISTS (
  SELECT 1 FROM dl_lifecycle_operations AS newer
  WHERE newer.target_type = older.target_type
    AND newer.target_key = older.target_key
    AND newer.deletion_generation > older.deletion_generation
);

CREATE UNIQUE INDEX dl_lifecycle_operations_one_per_target
  ON dl_lifecycle_operations (target_type, target_key);

-- Existing Inbox receipts are still present on every released schema. Seed
-- the new owner conservatively from both accepted receipts and committed
-- evidence so no observed cycle can ever be reused.
UPDATE lag_connector_turns
SET last_stop_cycle = MAX(
  COALESCE((
    SELECT MAX(inbox.stop_cycle)
    FROM lag_connector_inbox AS inbox
    WHERE inbox.turn_id = lag_connector_turns.turn_id
      AND inbox.event_kind = 'ASSISTANT_STOP_OBSERVED'
  ), 0),
  COALESCE((
    SELECT MAX(revision.stop_cycle)
    FROM se_source_revisions AS revision
    WHERE revision.turn_id = lag_connector_turns.turn_id
      AND revision.event_kind = 'ASSISTANT_STOP_OBSERVED'
  ), 0)
);

-- Older Stop revisions used the derived cycle as their event key. The Inbox
-- still carries the original bridge request, so move that durable idempotency
-- identity to SourceEvidence before terminal Inbox receipts can be purged.
UPDATE lag_connector_inbox
SET identity_key =
  'codex' || char(0) || connector_installation_id || char(0)
  || native_session_id || char(0) || native_turn_id || char(0)
  || event_kind
  || CASE WHEN event_kind = 'ASSISTANT_STOP_OBSERVED'
       THEN char(0) || bridge_request_id ELSE '' END
WHERE project_resolution != 'LEGACY_UNSCOPED';

UPDATE se_source_revisions
SET event_identity_key = (
  SELECT 'codex' || char(0) || inbox.connector_installation_id || char(0)
         || inbox.native_session_id || char(0) || inbox.native_turn_id || char(0)
         || 'ASSISTANT_STOP_OBSERVED' || char(0) || inbox.bridge_request_id
  FROM lag_connector_inbox AS inbox
  WHERE inbox.source_revision_id = se_source_revisions.source_revision_id
    AND inbox.event_kind = 'ASSISTANT_STOP_OBSERVED'
)
WHERE event_kind = 'ASSISTANT_STOP_OBSERVED'
  AND EXISTS (
    SELECT 1 FROM lag_connector_inbox AS inbox
    WHERE inbox.source_revision_id = se_source_revisions.source_revision_id
      AND inbox.event_kind = 'ASSISTANT_STOP_OBSERVED'
  );

-- Normalize representational residue produced by pre-contract schemas. This
-- does not invent content: accepted rows were already required to retain it,
-- while terminal rows are content-free receipts.
UPDATE lag_connector_inbox
SET processed_at_ms = NULL,
    next_retry_at_ms = COALESCE(next_retry_at_ms, received_at_ms)
WHERE status = 'accepted';

UPDATE lag_connector_inbox
SET processed_at_ms = COALESCE(processed_at_ms, received_at_ms),
    next_retry_at_ms = NULL,
    last_error_code = CASE
      WHEN status = 'committed' THEN NULL
      WHEN status = 'discarded' THEN COALESCE(last_error_code, 'LEGACY_TERMINAL_DISCARD')
      ELSE COALESCE(last_error_code, 'LEGACY_TERMINAL_FAILURE')
    END
WHERE status IN ('committed', 'discarded', 'failed');

DROP TRIGGER lag_connector_inbox_state_contract_insert;
DROP TRIGGER lag_connector_inbox_state_contract_update;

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
    (NEW.project_resolution = 'LEGACY_UNSCOPED'
      AND NEW.turn_id IS NULL AND NEW.status != 'accepted')
    OR (
      NEW.identity_key =
        'codex' || char(0) || NEW.connector_installation_id || char(0)
        || NEW.native_session_id || char(0) || NEW.native_turn_id || char(0)
        || NEW.event_kind
        || CASE WHEN NEW.event_kind = 'ASSISTANT_STOP_OBSERVED'
             THEN char(0) || NEW.bridge_request_id ELSE '' END
      AND EXISTS (
        SELECT 1 FROM lag_connector_turns AS turn
        WHERE turn.turn_id = NEW.turn_id
          AND turn.agent_registration_id = NEW.agent_registration_id
          AND turn.connector_installation_id = NEW.connector_installation_id
          AND turn.native_session_id = NEW.native_session_id
          AND turn.native_turn_id = NEW.native_turn_id
          AND turn.agent_session_generation = NEW.agent_session_generation
          AND turn.project_id = NEW.project_id
          AND turn.project_resolution = NEW.project_resolution
          AND turn.capture_permission_generation = NEW.permission_generation
          AND turn.deletion_generation_observed = NEW.deletion_generation_observed
          AND (NEW.stop_cycle IS NULL OR turn.last_stop_cycle >= NEW.stop_cycle)
      )
    )
  )
  AND (
    (NEW.status = 'accepted' AND NEW.payload IS NOT NULL AND NEW.turn_id IS NOT NULL
      AND NEW.processed_at_ms IS NULL AND NEW.next_retry_at_ms IS NOT NULL
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL)
    OR
    (NEW.status = 'committed' AND NEW.payload IS NULL
      AND NEW.processed_at_ms IS NOT NULL AND NEW.next_retry_at_ms IS NULL
      AND NEW.last_error_code IS NULL
      AND (
        NEW.project_resolution = 'LEGACY_UNSCOPED'
        OR (NEW.source_revision_id IS NULL AND EXISTS (
          SELECT 1 FROM lag_connector_turns AS turn
          WHERE turn.turn_id = NEW.turn_id AND turn.state = 'DELETED'
        ))
        OR (NEW.source_revision_id IS NOT NULL AND NEW.source_generation IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM se_source_revisions AS revision
            JOIN se_sources AS source ON source.source_id = revision.source_id
            JOIN se_content_objects AS content ON content.content_id = revision.content_id
            WHERE revision.source_revision_id = NEW.source_revision_id
              AND revision.turn_id = NEW.turn_id
              AND revision.event_identity_key = NEW.identity_key
              AND revision.acceptance_seq = NEW.acceptance_seq
              AND revision.event_kind = NEW.event_kind
              AND revision.native_turn_id = NEW.native_turn_id
              AND revision.stop_cycle IS NEW.stop_cycle
              AND revision.stop_hook_active IS NEW.stop_hook_active
              AND revision.agent_session_generation = NEW.agent_session_generation
              AND revision.permission_generation = NEW.permission_generation
              AND revision.deletion_generation_observed = NEW.deletion_generation_observed
              AND revision.occurred_at_ms IS NEW.occurred_at_ms
              AND revision.captured_at_ms = NEW.captured_at_ms
              AND revision.received_at_ms = NEW.received_at_ms
              AND source.source_generation = NEW.source_generation
              AND content.sha256 = NEW.payload_sha256
          ))
      ))
    OR
    (NEW.status IN ('discarded', 'failed') AND NEW.payload IS NULL
      AND NEW.processed_at_ms IS NOT NULL AND NEW.next_retry_at_ms IS NULL
      AND NEW.last_error_code IS NOT NULL
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL)
  )
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid ConnectorInbox event state');
END;

CREATE TRIGGER lag_connector_inbox_state_contract_update
BEFORE UPDATE OF acceptance_seq, identity_key, turn_id, agent_registration_id,
                 connector_installation_id, agent_session_generation, project_id,
                 project_resolution, event_kind, native_session_id, native_turn_id,
                 stop_cycle, stop_hook_active, bridge_request_id, payload_sha256,
                 payload, status, source_revision_id, source_generation,
                 permission_generation, deletion_generation_observed,
                 occurred_at_ms, captured_at_ms, received_at_ms, processed_at_ms,
                 next_retry_at_ms, last_error_code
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
    (NEW.project_resolution = 'LEGACY_UNSCOPED'
      AND NEW.turn_id IS NULL AND NEW.status != 'accepted')
    OR (
      NEW.identity_key =
        'codex' || char(0) || NEW.connector_installation_id || char(0)
        || NEW.native_session_id || char(0) || NEW.native_turn_id || char(0)
        || NEW.event_kind
        || CASE WHEN NEW.event_kind = 'ASSISTANT_STOP_OBSERVED'
             THEN char(0) || NEW.bridge_request_id ELSE '' END
      AND EXISTS (
        SELECT 1 FROM lag_connector_turns AS turn
        WHERE turn.turn_id = NEW.turn_id
          AND turn.agent_registration_id = NEW.agent_registration_id
          AND turn.connector_installation_id = NEW.connector_installation_id
          AND turn.native_session_id = NEW.native_session_id
          AND turn.native_turn_id = NEW.native_turn_id
          AND turn.agent_session_generation = NEW.agent_session_generation
          AND turn.project_id = NEW.project_id
          AND turn.project_resolution = NEW.project_resolution
          AND turn.capture_permission_generation = NEW.permission_generation
          AND turn.deletion_generation_observed = NEW.deletion_generation_observed
          AND (NEW.stop_cycle IS NULL OR turn.last_stop_cycle >= NEW.stop_cycle)
      )
    )
  )
  AND (
    (NEW.status = 'accepted' AND NEW.payload IS NOT NULL AND NEW.turn_id IS NOT NULL
      AND NEW.processed_at_ms IS NULL AND NEW.next_retry_at_ms IS NOT NULL
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL)
    OR
    (NEW.status = 'committed' AND NEW.payload IS NULL
      AND NEW.processed_at_ms IS NOT NULL AND NEW.next_retry_at_ms IS NULL
      AND NEW.last_error_code IS NULL
      AND (
        NEW.project_resolution = 'LEGACY_UNSCOPED'
        OR (NEW.source_revision_id IS NULL AND EXISTS (
          SELECT 1 FROM lag_connector_turns AS turn
          WHERE turn.turn_id = NEW.turn_id AND turn.state = 'DELETED'
        ))
        OR (NEW.source_revision_id IS NOT NULL AND NEW.source_generation IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM se_source_revisions AS revision
            JOIN se_sources AS source ON source.source_id = revision.source_id
            JOIN se_content_objects AS content ON content.content_id = revision.content_id
            WHERE revision.source_revision_id = NEW.source_revision_id
              AND revision.turn_id = NEW.turn_id
              AND revision.event_identity_key = NEW.identity_key
              AND revision.acceptance_seq = NEW.acceptance_seq
              AND revision.event_kind = NEW.event_kind
              AND revision.native_turn_id = NEW.native_turn_id
              AND revision.stop_cycle IS NEW.stop_cycle
              AND revision.stop_hook_active IS NEW.stop_hook_active
              AND revision.agent_session_generation = NEW.agent_session_generation
              AND revision.permission_generation = NEW.permission_generation
              AND revision.deletion_generation_observed = NEW.deletion_generation_observed
              AND revision.occurred_at_ms IS NEW.occurred_at_ms
              AND revision.captured_at_ms = NEW.captured_at_ms
              AND revision.received_at_ms = NEW.received_at_ms
              AND source.source_generation = NEW.source_generation
              AND content.sha256 = NEW.payload_sha256
          ))
      ))
    OR
    (NEW.status IN ('discarded', 'failed') AND NEW.payload IS NULL
      AND NEW.processed_at_ms IS NOT NULL AND NEW.next_retry_at_ms IS NULL
      AND NEW.last_error_code IS NOT NULL
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL)
  )
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid ConnectorInbox event state');
END;

-- Make the new trigger validate every migrated row now, not only on its next
-- application write.
UPDATE lag_connector_inbox SET identity_key = identity_key;
