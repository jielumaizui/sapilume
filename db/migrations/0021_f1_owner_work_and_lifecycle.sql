-- F1-03: owner-local work lanes and lifecycle recovery.
--
-- lag_connector_inbox gains claim_token/claimed_at_ms/lease_until_ms and an
-- explicit accepted -> running -> committed|discarded|retry_wait|failed
-- state machine driven by atomic CAS in the Inbox repository. The claim
-- token is durable, never memory-only; restart recovery only recycles
-- expired leases. Accepted rows that had already recorded a retry map to
-- retry_wait; every other row keeps its identity and receipt shape.
--
-- dl_lifecycle_operations forward-evolves from the source-specific deletion
-- shape into the generalized LifecycleOperation (operation_kind +
-- target_identity_kind). Every operation/result id, status, attempt and
-- historical tombstone is preserved. The deletion algebra is fixed here:
-- DELETE_SOURCE requests use SOURCE_ID + canonical source_id and own a
-- DeletionGeneration/Tombstone; REVOKE_USE requests use DATA_USE_SCOPE + a
-- normalized grant scope key and only advance the permission generation
-- (never a tombstone); FORGET/CORRECT/CHANGE_SCOPE are Cognition commands
-- and never create a LifecycleOperation. Pre-0021 delete rows keep their
-- TURN_SCOPED/LEGACY_UNSCOPED identity and composite target keys, still
-- resolved through the existing sourceTargetKey parsing. A legacy barrier
-- that maps to exactly one current Source additionally gains an
-- se_source_aliases reference; unmapped targets keep their minimal barrier
-- untouched and nothing guesses a source_id for them. Participant receipts
-- gain claim/lease fields for the MAINTENANCE owner-work lane.

-- Predecessor shape guard: the v20 inbox has last_error_code but no claim
-- columns, and the lifecycle tables still have the pre-generalized shape.
CREATE TEMP TABLE migration_0021_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0021_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM pragma_table_info('lag_connector_inbox') WHERE name = 'last_error_code')
  AND NOT EXISTS (SELECT 1 FROM pragma_table_info('lag_connector_inbox') WHERE name = 'claim_token')
  AND EXISTS (SELECT 1 FROM pragma_table_info('dl_lifecycle_operations') WHERE name = 'identity_scope')
  AND NOT EXISTS (SELECT 1 FROM pragma_table_info('dl_lifecycle_operations') WHERE name = 'operation_kind')
  AND NOT EXISTS (SELECT 1 FROM pragma_table_info('dl_lifecycle_participant_results') WHERE name = 'claim_token')
  THEN 1 ELSE 0 END;

-- Refuse corrupt persisted lifecycle state instead of inventing identities
-- or retry outcomes (same honesty bar as 0016).
DELETE FROM migration_0021_predecessor_guard;
INSERT INTO migration_0021_predecessor_guard (valid)
SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM dl_lifecycle_operations
  WHERE (identity_scope = 'TURN_SCOPED'
      AND (turn_id IS NULL OR native_turn_id IS NULL
        OR target_key != turn_id || char(0) || agent_registration_id || char(0)
          || connector_installation_id || char(0) || native_session_id || char(0)
          || native_turn_id || char(0) || project_id))
     OR (identity_scope = 'LEGACY_UNSCOPED'
      AND (turn_id IS NOT NULL OR native_turn_id IS NOT NULL
        OR target_key != agent_registration_id || char(0) || native_session_id))
     OR (identity_scope NOT IN ('TURN_SCOPED', 'LEGACY_UNSCOPED'))
     OR (status = 'pending' AND (completed_at_ms IS NOT NULL OR failed_at_ms IS NOT NULL))
     OR (status = 'completed' AND (completed_at_ms IS NULL OR failed_at_ms IS NOT NULL))
     OR (status = 'failed' AND (completed_at_ms IS NOT NULL OR failed_at_ms IS NULL))
) THEN 1 ELSE 0 END;

DELETE FROM migration_0021_predecessor_guard;
INSERT INTO migration_0021_predecessor_guard (valid)
SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM lag_connector_inbox
  WHERE status NOT IN ('accepted', 'committed', 'discarded', 'failed')
) THEN 1 ELSE 0 END;

DROP TABLE migration_0021_predecessor_guard;

DROP TRIGGER lag_connector_inbox_state_contract_insert;
DROP TRIGGER lag_connector_inbox_state_contract_update;
DROP INDEX lag_connector_inbox_due;
DROP INDEX dl_lifecycle_operations_one_per_target;
DROP INDEX dl_lifecycle_participants_due;

ALTER TABLE dl_lifecycle_participant_results
  RENAME TO dl_lifecycle_participant_results_legacy_0021;
ALTER TABLE dl_lifecycle_operations
  RENAME TO dl_lifecycle_operations_legacy_0021;
ALTER TABLE lag_connector_inbox
  RENAME TO lag_connector_inbox_legacy_0021;

-- The durable acceptance buffer, now carrying its own claim/lease lease
-- state so the CAPTURE lane can claim work without a second job table.
CREATE TABLE lag_connector_inbox (
  acceptance_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL UNIQUE,
  identity_key TEXT NOT NULL UNIQUE,
  turn_id TEXT REFERENCES lag_connector_turns (turn_id),
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  agent_session_generation INTEGER NOT NULL,
  project_id TEXT NOT NULL REFERENCES uc_projects (project_id),
  project_resolution TEXT NOT NULL CHECK (project_resolution IN ('EXACT', 'AUTHORIZED_DEFAULT', 'LEGACY_UNSCOPED')),
  event_kind TEXT NOT NULL CHECK (event_kind IN ('USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED')),
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  stop_cycle INTEGER,
  stop_hook_active INTEGER CHECK (stop_hook_active IN (0, 1)),
  bridge_request_id TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'running', 'committed', 'discarded', 'retry_wait', 'failed')),
  source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  source_generation INTEGER,
  permission_generation INTEGER NOT NULL,
  deletion_generation_observed INTEGER NOT NULL,
  occurred_at_ms INTEGER,
  captured_at_ms INTEGER NOT NULL,
  received_at_ms INTEGER NOT NULL,
  processed_at_ms INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at_ms INTEGER,
  last_error_code TEXT,
  claim_token TEXT,
  claimed_at_ms INTEGER,
  lease_until_ms INTEGER
);

INSERT INTO lag_connector_inbox (
  acceptance_seq, inbox_id, identity_key, turn_id, agent_registration_id,
  connector_installation_id, agent_session_generation, project_id,
  project_resolution, event_kind, native_session_id, native_turn_id,
  stop_cycle, stop_hook_active, bridge_request_id, payload_sha256, payload,
  status, source_revision_id, source_generation, permission_generation,
  deletion_generation_observed, occurred_at_ms, captured_at_ms, received_at_ms,
  processed_at_ms, retry_count, next_retry_at_ms, last_error_code,
  claim_token, claimed_at_ms, lease_until_ms
)
SELECT
  acceptance_seq, inbox_id, identity_key, turn_id, agent_registration_id,
  connector_installation_id, agent_session_generation, project_id,
  project_resolution, event_kind, native_session_id, native_turn_id,
  stop_cycle, stop_hook_active, bridge_request_id, payload_sha256, payload,
  CASE WHEN status = 'accepted' AND (retry_count > 0 OR last_error_code IS NOT NULL)
       THEN 'retry_wait' ELSE status END,
  source_revision_id, source_generation, permission_generation,
  deletion_generation_observed, occurred_at_ms, captured_at_ms, received_at_ms,
  processed_at_ms, retry_count, next_retry_at_ms, last_error_code,
  NULL, NULL, NULL
FROM lag_connector_inbox_legacy_0021;

-- The generalized LifecycleOperation. New DELETE_SOURCE requests are
-- recorded as SOURCE_ID + canonical source_id with their propagation
-- identity denormalized onto the row (it survives the physical erasure a
-- later participant performs); pre-0021 rows keep TURN_SCOPED /
-- LEGACY_UNSCOPED and their composite keys byte-identical.
CREATE TABLE dl_lifecycle_operations (
  operation_id TEXT PRIMARY KEY,
  operation_kind TEXT NOT NULL CHECK (operation_kind IN ('DELETE_SOURCE', 'REVOKE_USE')),
  target_identity_kind TEXT NOT NULL CHECK (target_identity_kind IN ('SOURCE_ID', 'DATA_USE_SCOPE', 'TURN_SCOPED', 'LEGACY_UNSCOPED')),
  target_type TEXT NOT NULL CHECK (target_type IN ('source', 'data_use_scope')),
  target_key TEXT NOT NULL,
  source_id TEXT,
  data_use_kind TEXT CHECK (data_use_kind IN ('NEW_CONVERSATION_CAPTURE', 'CONTEXT_DELIVERY', 'MANUAL_FILE_IMPORT', 'COGNITION_MODEL_PROCESSING')),
  turn_id TEXT,
  agent_registration_id TEXT,
  connector_installation_id TEXT,
  native_session_id TEXT,
  native_turn_id TEXT,
  project_id TEXT,
  deletion_generation INTEGER CHECK (deletion_generation >= 1),
  source_generation INTEGER CHECK (source_generation >= 0),
  permission_generation INTEGER CHECK (permission_generation >= 1),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  failed_at_ms INTEGER,
  CHECK (
    (status = 'pending' AND completed_at_ms IS NULL AND failed_at_ms IS NULL)
    OR (status = 'completed' AND completed_at_ms IS NOT NULL AND failed_at_ms IS NULL)
    OR (status = 'failed' AND completed_at_ms IS NULL AND failed_at_ms IS NOT NULL)
  ),
  CHECK (
    (operation_kind = 'DELETE_SOURCE' AND target_identity_kind = 'SOURCE_ID'
      AND target_type = 'source' AND target_key = source_id
      AND data_use_kind IS NULL AND permission_generation IS NULL
      AND deletion_generation IS NOT NULL AND source_generation IS NOT NULL
      AND (turn_id IS NULL) = (native_turn_id IS NULL))
    OR
    (operation_kind = 'DELETE_SOURCE' AND target_identity_kind = 'TURN_SCOPED'
      AND target_type = 'source' AND source_id IS NULL
      AND turn_id IS NOT NULL AND native_turn_id IS NOT NULL
      AND target_key = turn_id || char(0) || agent_registration_id || char(0)
        || connector_installation_id || char(0) || native_session_id || char(0)
        || native_turn_id || char(0) || project_id
      AND data_use_kind IS NULL AND permission_generation IS NULL
      AND deletion_generation IS NOT NULL AND source_generation IS NOT NULL)
    OR
    (operation_kind = 'DELETE_SOURCE' AND target_identity_kind = 'LEGACY_UNSCOPED'
      AND target_type = 'source' AND source_id IS NULL
      AND turn_id IS NULL AND native_turn_id IS NULL
      AND target_key = agent_registration_id || char(0) || native_session_id
      AND data_use_kind IS NULL AND permission_generation IS NULL
      AND deletion_generation IS NOT NULL AND source_generation IS NOT NULL)
    OR
    (operation_kind = 'REVOKE_USE' AND target_identity_kind = 'DATA_USE_SCOPE'
      AND target_type = 'data_use_scope' AND source_id IS NULL
      AND data_use_kind IS NOT NULL AND permission_generation IS NOT NULL
      AND deletion_generation IS NULL AND source_generation IS NULL
      AND turn_id IS NULL AND native_turn_id IS NULL)
  ),
  UNIQUE (target_type, target_key, deletion_generation)
);

INSERT INTO dl_lifecycle_operations (
  operation_id, operation_kind, target_identity_kind, target_type, target_key,
  source_id, data_use_kind, turn_id, agent_registration_id,
  connector_installation_id, native_session_id, native_turn_id, project_id,
  deletion_generation, source_generation, permission_generation,
  status, created_at_ms, completed_at_ms, failed_at_ms
)
SELECT
  operation_id, 'DELETE_SOURCE', identity_scope, target_type, target_key,
  NULL, NULL, turn_id, agent_registration_id,
  connector_installation_id, native_session_id, native_turn_id, project_id,
  deletion_generation, source_generation, NULL,
  status, created_at_ms, completed_at_ms, failed_at_ms
FROM dl_lifecycle_operations_legacy_0021;

CREATE UNIQUE INDEX dl_lifecycle_operations_one_per_target
  ON dl_lifecycle_operations (target_type, target_key);

-- Participant receipts keep their id/status/attempt history and gain the
-- claim/lease fields the MAINTENANCE lane uses to claim work atomically.
CREATE TABLE dl_lifecycle_participant_results (
  operation_id TEXT NOT NULL REFERENCES dl_lifecycle_operations (operation_id) ON DELETE CASCADE,
  participant_name TEXT NOT NULL,
  participant_order INTEGER NOT NULL CHECK (participant_order >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'blocked')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_retry_at_ms INTEGER,
  last_error_code TEXT,
  claim_token TEXT,
  claimed_at_ms INTEGER,
  lease_until_ms INTEGER,
  completed_at_ms INTEGER,
  failed_at_ms INTEGER,
  CHECK (
    (status = 'pending' AND next_retry_at_ms IS NOT NULL
      AND completed_at_ms IS NULL AND failed_at_ms IS NULL
      AND ((claim_token IS NULL AND claimed_at_ms IS NULL AND lease_until_ms IS NULL)
        OR (claim_token IS NOT NULL AND claimed_at_ms IS NOT NULL AND lease_until_ms IS NOT NULL)))
    OR (status = 'completed' AND next_retry_at_ms IS NULL
      AND last_error_code IS NULL AND completed_at_ms IS NOT NULL AND failed_at_ms IS NULL
      AND claim_token IS NULL AND claimed_at_ms IS NULL AND lease_until_ms IS NULL)
    OR (status IN ('failed', 'blocked') AND next_retry_at_ms IS NULL
      AND last_error_code IS NOT NULL AND completed_at_ms IS NULL AND failed_at_ms IS NOT NULL
      AND claim_token IS NULL AND claimed_at_ms IS NULL AND lease_until_ms IS NULL)
  ),
  PRIMARY KEY (operation_id, participant_name),
  UNIQUE (operation_id, participant_order)
);

INSERT INTO dl_lifecycle_participant_results (
  operation_id, participant_name, participant_order, status, attempts,
  next_retry_at_ms, last_error_code, claim_token, claimed_at_ms,
  lease_until_ms, completed_at_ms, failed_at_ms
)
SELECT
  operation_id, participant_name, participant_order, status, attempts,
  next_retry_at_ms, last_error_code, NULL, NULL, NULL,
  completed_at_ms, failed_at_ms
FROM dl_lifecycle_participant_results_legacy_0021;

CREATE INDEX dl_lifecycle_participants_due
  ON dl_lifecycle_participant_results (status, next_retry_at_ms, participant_order)
  WHERE status = 'pending';

-- A pre-0021 turn-scoped barrier whose composite key maps to exactly one
-- current Source gains an alias reference. The barrier itself is never
-- rewritten or removed; a target with zero or several matches keeps its
-- minimal barrier and stays treated as completed, and no source_id is
-- guessed for it. legacy_source_id repeats the mapped source: the composite
-- key always belonged to that one conversation source (it was never split
-- or reassigned), unlike the pre-split lineage aliases 0018 recorded.
INSERT INTO se_source_aliases (alias_id, source_id, alias_key, legacy_source_id, created_at_ms)
SELECT
  lower(hex(randomblob(16))),
  mapped.source_id,
  mapped.target_key,
  mapped.source_id,
  mapped.created_at_ms
FROM (
  SELECT tombstone.target_key AS target_key,
         conversation.source_id AS source_id,
         MAX(tombstone.created_at_ms) AS created_at_ms
  FROM dl_deletion_tombstones AS tombstone
  JOIN se_conversation_sources AS conversation
    ON conversation.turn_id IS NOT NULL
  JOIN se_sources AS source ON source.source_id = conversation.source_id
  WHERE tombstone.target_type = 'source'
    AND tombstone.target_key =
      conversation.turn_id || char(0) || conversation.agent_registration_id || char(0)
      || conversation.connector_installation_id || char(0) || conversation.native_session_id
      || char(0) || conversation.native_turn_id || char(0) || source.project_id
  GROUP BY tombstone.target_key
  HAVING COUNT(DISTINCT conversation.source_id) = 1
) AS mapped
WHERE NOT EXISTS (
  SELECT 1 FROM se_source_aliases AS existing
  WHERE existing.alias_key = mapped.target_key
    AND existing.source_id = mapped.source_id
);

CREATE INDEX lag_connector_inbox_due
  ON lag_connector_inbox (status, next_retry_at_ms, acceptance_seq)
  WHERE status IN ('accepted', 'retry_wait');

CREATE INDEX lag_connector_inbox_lease_recovery
  ON lag_connector_inbox (lease_until_ms)
  WHERE status = 'running';

-- Owner-boundary state contracts, extended with the running claim lease and
-- the retry_wait shape. Every other byte of the event identity contract is
-- carried over unchanged.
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
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL
      AND NEW.retry_count = 0 AND NEW.last_error_code IS NULL
      AND NEW.claim_token IS NULL AND NEW.claimed_at_ms IS NULL
      AND NEW.lease_until_ms IS NULL)
    OR
    (NEW.status = 'running' AND NEW.payload IS NOT NULL AND NEW.turn_id IS NOT NULL
      AND NEW.processed_at_ms IS NULL AND NEW.next_retry_at_ms IS NULL
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL
      AND NEW.claim_token IS NOT NULL AND NEW.claimed_at_ms IS NOT NULL
      AND NEW.lease_until_ms IS NOT NULL)
    OR
    (NEW.status = 'retry_wait' AND NEW.payload IS NOT NULL AND NEW.turn_id IS NOT NULL
      AND NEW.processed_at_ms IS NULL AND NEW.next_retry_at_ms IS NOT NULL
      AND NEW.last_error_code IS NOT NULL
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL
      AND NEW.claim_token IS NULL AND NEW.claimed_at_ms IS NULL
      AND NEW.lease_until_ms IS NULL)
    OR
    (NEW.status = 'committed' AND NEW.payload IS NULL
      AND NEW.processed_at_ms IS NOT NULL AND NEW.next_retry_at_ms IS NULL
      AND NEW.last_error_code IS NULL
      AND NEW.claim_token IS NULL AND NEW.claimed_at_ms IS NULL
      AND NEW.lease_until_ms IS NULL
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
              AND revision.revision_kind = NEW.event_kind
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
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL
      AND NEW.claim_token IS NULL AND NEW.claimed_at_ms IS NULL
      AND NEW.lease_until_ms IS NULL)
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
                 next_retry_at_ms, last_error_code, claim_token, claimed_at_ms,
                 lease_until_ms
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
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL
      AND NEW.retry_count = 0 AND NEW.last_error_code IS NULL
      AND NEW.claim_token IS NULL AND NEW.claimed_at_ms IS NULL
      AND NEW.lease_until_ms IS NULL)
    OR
    (NEW.status = 'running' AND NEW.payload IS NOT NULL AND NEW.turn_id IS NOT NULL
      AND NEW.processed_at_ms IS NULL AND NEW.next_retry_at_ms IS NULL
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL
      AND NEW.claim_token IS NOT NULL AND NEW.claimed_at_ms IS NOT NULL
      AND NEW.lease_until_ms IS NOT NULL)
    OR
    (NEW.status = 'retry_wait' AND NEW.payload IS NOT NULL AND NEW.turn_id IS NOT NULL
      AND NEW.processed_at_ms IS NULL AND NEW.next_retry_at_ms IS NOT NULL
      AND NEW.last_error_code IS NOT NULL
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL
      AND NEW.claim_token IS NULL AND NEW.claimed_at_ms IS NULL
      AND NEW.lease_until_ms IS NULL)
    OR
    (NEW.status = 'committed' AND NEW.payload IS NULL
      AND NEW.processed_at_ms IS NOT NULL AND NEW.next_retry_at_ms IS NULL
      AND NEW.last_error_code IS NULL
      AND NEW.claim_token IS NULL AND NEW.claimed_at_ms IS NULL
      AND NEW.lease_until_ms IS NULL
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
              AND revision.revision_kind = NEW.event_kind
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
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL
      AND NEW.claim_token IS NULL AND NEW.claimed_at_ms IS NULL
      AND NEW.lease_until_ms IS NULL)
  )
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid ConnectorInbox event state');
END;

-- Validate every migrated row through the recreated triggers now, not only
-- on its next application write.
UPDATE lag_connector_inbox SET identity_key = identity_key;

DROP TABLE lag_connector_inbox_legacy_0021;
DROP TABLE dl_lifecycle_participant_results_legacy_0021;
DROP TABLE dl_lifecycle_operations_legacy_0021;

-- The migration must leave the database referentially intact.
CREATE TABLE migration_0021_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0021_integrity_guard (valid)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check) THEN 1 ELSE 0 END;

DROP TABLE migration_0021_integrity_guard;
