-- F1-02: scoped DataUse grants, manual file import sources. The F0 global
-- granted/revoked switch becomes scoped grants with a per-use-kind
-- generation epoch: an old granted row becomes one user-wide active grant,
-- an old revoked row becomes the absence of any active grant. Generations
-- are preserved (never lowered); the two new F1 use kinds start at
-- generation 1 with no grants, so every use stays default-deny until an
-- explicit authorization exists.

-- Predecessor shape guard: this migration only runs on the frozen v18 shape.
CREATE TABLE migration_0019_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0019_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dl_data_use_permissions')
  AND EXISTS (SELECT 1 FROM pragma_table_info('dl_data_use_permissions') WHERE name = 'state')
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'se_conversation_sources')
  AND NOT EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dl_data_use_grants'
  )
  AND NOT EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'se_file_sources'
  )
THEN 1 ELSE 0 END;

DROP TABLE migration_0019_predecessor_guard;

-- Per-use-kind permission epoch. Any change to a use kind's grant set bumps
-- this counter; claimed operations compare against their frozen snapshot.
CREATE TABLE dl_data_use_generations (
  use_kind TEXT PRIMARY KEY
    CHECK (use_kind IN (
      'NEW_CONVERSATION_CAPTURE',
      'CONTEXT_DELIVERY',
      'MANUAL_FILE_IMPORT',
      'COGNITION_MODEL_PROCESSING'
    )),
  current_generation INTEGER NOT NULL CHECK (current_generation >= 1),
  updated_at_ms INTEGER NOT NULL
);

INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
SELECT use_kind, generation, updated_at_ms FROM dl_data_use_permissions
UNION ALL
SELECT 'MANUAL_FILE_IMPORT', 1, CAST (strftime('%s', 'now') AS INTEGER) * 1000
UNION ALL
SELECT 'COGNITION_MODEL_PROCESSING', 1, CAST (strftime('%s', 'now') AS INTEGER) * 1000;

CREATE TABLE dl_data_use_grants (
  permission_id TEXT PRIMARY KEY,
  use_kind TEXT NOT NULL
    CHECK (use_kind IN (
      'NEW_CONVERSATION_CAPTURE',
      'CONTEXT_DELIVERY',
      'MANUAL_FILE_IMPORT',
      'COGNITION_MODEL_PROCESSING'
    )),
  user_id TEXT NOT NULL,
  agent_registration_id TEXT,
  project_id TEXT REFERENCES uc_projects (project_id),
  source_id TEXT REFERENCES se_sources (source_id),
  operation_id TEXT,
  processing_location TEXT CHECK (processing_location IN ('LOCAL', 'REMOTE')),
  provider_id TEXT,
  profile_generation INTEGER CHECK (profile_generation >= 1),
  state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  retention_policy TEXT NOT NULL
    CHECK (retention_policy IN ('KEEP_UNTIL_USER_DELETES')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX dl_data_use_grants_matching
  ON dl_data_use_grants (use_kind, state, user_id, project_id, agent_registration_id);

-- A granted F0 row is one explicit user-wide grant. The single local user is
-- created on first UserControl use; when a granted row predates that first
-- use, the migration materializes the same row the repository would create.
INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
SELECT lower(hex(randomblob(16))), NULL, 'bookmark',
       CAST (strftime('%s', 'now') AS INTEGER) * 1000,
       CAST (strftime('%s', 'now') AS INTEGER) * 1000
WHERE NOT EXISTS (SELECT 1 FROM uc_users)
  AND EXISTS (SELECT 1 FROM dl_data_use_permissions WHERE state = 'granted');

INSERT INTO dl_data_use_grants (
  permission_id, use_kind, user_id, agent_registration_id, project_id,
  source_id, operation_id, processing_location, provider_id,
  profile_generation, state, generation, retention_policy,
  created_at_ms, updated_at_ms
)
SELECT
  'f0-migrated-' || lower(permission.use_kind),
  permission.use_kind,
  (SELECT user_id FROM uc_users ORDER BY created_at_ms, user_id LIMIT 1),
  NULL, NULL, NULL, NULL, NULL, NULL, NULL,
  'active',
  permission.generation,
  'KEEP_UNTIL_USER_DELETES',
  permission.updated_at_ms,
  permission.updated_at_ms
FROM dl_data_use_permissions AS permission
WHERE permission.state = 'granted';

-- The global switch is fully migrated; the old table leaves no second truth.
DROP TABLE dl_data_use_permissions;

-- One manual import action: idempotency identity, the operation-scoped grant
-- that authorized it and the Source it committed. A row exists only after
-- the import committed; its import_request_id answers replay.
CREATE TABLE se_import_operations (
  import_operation_id TEXT PRIMARY KEY,
  import_request_id TEXT NOT NULL UNIQUE,
  permission_id TEXT NOT NULL REFERENCES dl_data_use_grants (permission_id),
  mode TEXT NOT NULL CHECK (mode IN ('IMPORT_ONLY', 'IMPORT_AND_DISTILL')),
  project_id TEXT NOT NULL REFERENCES uc_projects (project_id),
  user_id TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  original_sha256 TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE se_file_sources (
  source_id TEXT PRIMARY KEY REFERENCES se_sources (source_id),
  import_operation_id TEXT NOT NULL UNIQUE REFERENCES se_import_operations (import_operation_id),
  original_sha256 TEXT NOT NULL,
  original_byte_length INTEGER NOT NULL CHECK (original_byte_length >= 0),
  canonical_sha256 TEXT NOT NULL,
  canonical_byte_length INTEGER NOT NULL CHECK (canonical_byte_length >= 0),
  transform_code TEXT NOT NULL CHECK (transform_code IN ('IDENTITY', 'UTF8_BOM_STRIPPED')),
  created_at_ms INTEGER NOT NULL
);

-- SourceRevisions gain the manual-file revision kind; only conversation
-- kinds carry the native-turn identity. The table is rebuilt because SQLite
-- cannot widen a CHECK in place. RENAME rewrites the REFERENCES clauses of
-- lag_connector_inbox and se_evidence onto the legacy name, so both child
-- tables are rebuilt alongside (the same cascade 0018 proved); every row and
-- identity is carried over unchanged.
DROP TRIGGER lag_connector_inbox_state_contract_insert;
DROP TRIGGER lag_connector_inbox_state_contract_update;
DROP TRIGGER se_source_revisions_state_contract_insert;
DROP TRIGGER se_source_revisions_state_contract_update;
DROP TRIGGER se_evidence_state_contract_insert;
DROP TRIGGER se_evidence_state_contract_update;
DROP INDEX se_source_revisions_stop_cycle_unique;
DROP INDEX lag_connector_inbox_due;

ALTER TABLE se_source_revisions RENAME TO se_source_revisions_legacy_0019;
ALTER TABLE lag_connector_inbox RENAME TO lag_connector_inbox_legacy_0019;
ALTER TABLE se_evidence RENAME TO se_evidence_legacy_0019;
ALTER TABLE se_evidence_spans RENAME TO se_evidence_spans_legacy_0019;

CREATE TABLE se_source_revisions (
  source_revision_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  parent_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  revision_seq INTEGER NOT NULL CHECK (revision_seq >= 1),
  project_id TEXT REFERENCES uc_projects (project_id),
  revision_kind TEXT NOT NULL CHECK (
    revision_kind IN ('USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED', 'MANUAL_FILE_IMPORTED')
  ),
  completeness TEXT NOT NULL CHECK (completeness IN ('COMPLETE')),
  turn_id TEXT REFERENCES lag_connector_turns (turn_id),
  event_identity_key TEXT NOT NULL UNIQUE,
  acceptance_seq INTEGER NOT NULL CHECK (acceptance_seq >= 1),
  native_turn_id TEXT,
  stop_cycle INTEGER,
  stop_hook_active INTEGER CHECK (stop_hook_active IN (0, 1)),
  content_id TEXT NOT NULL REFERENCES se_content_objects (content_id),
  agent_session_generation INTEGER,
  permission_generation INTEGER,
  deletion_generation_observed INTEGER,
  occurred_at_ms INTEGER,
  captured_at_ms INTEGER,
  received_at_ms INTEGER NOT NULL,
  committed_at_ms INTEGER NOT NULL,
  UNIQUE (source_id, revision_seq),
  CHECK (
    (revision_kind IN ('USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED')
      AND native_turn_id IS NOT NULL)
    OR
    (revision_kind = 'MANUAL_FILE_IMPORTED'
      AND turn_id IS NULL AND native_turn_id IS NULL
      AND stop_cycle IS NULL AND stop_hook_active IS NULL
      AND agent_session_generation IS NULL)
  )
);

INSERT INTO se_source_revisions (
  source_revision_id, source_id, parent_source_revision_id, revision_seq,
  project_id, revision_kind, completeness, turn_id, event_identity_key,
  acceptance_seq, native_turn_id, stop_cycle, stop_hook_active, content_id,
  agent_session_generation, permission_generation, deletion_generation_observed,
  occurred_at_ms, captured_at_ms, received_at_ms, committed_at_ms
)
SELECT
  source_revision_id, source_id, parent_source_revision_id, revision_seq,
  project_id, revision_kind, completeness, turn_id, event_identity_key,
  acceptance_seq, native_turn_id, stop_cycle, stop_hook_active, content_id,
  agent_session_generation, permission_generation, deletion_generation_observed,
  occurred_at_ms, captured_at_ms, received_at_ms, committed_at_ms
FROM se_source_revisions_legacy_0019;

-- The durable acceptance buffer is rebuilt with its REFERENCES clause bound
-- to the rebuilt revision table; every row, acceptance sequence and identity
-- is carried over unchanged.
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
  status TEXT NOT NULL CHECK (status IN ('accepted', 'committed', 'discarded', 'failed')),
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
  last_error_code TEXT
);

INSERT INTO lag_connector_inbox (
  acceptance_seq, inbox_id, identity_key, turn_id, agent_registration_id,
  connector_installation_id, agent_session_generation, project_id,
  project_resolution, event_kind, native_session_id, native_turn_id,
  stop_cycle, stop_hook_active, bridge_request_id, payload_sha256, payload,
  status, source_revision_id, source_generation, permission_generation,
  deletion_generation_observed, occurred_at_ms, captured_at_ms, received_at_ms,
  processed_at_ms, retry_count, next_retry_at_ms, last_error_code
)
SELECT
  acceptance_seq, inbox_id, identity_key, turn_id, agent_registration_id,
  connector_installation_id, agent_session_generation, project_id,
  project_resolution, event_kind, native_session_id, native_turn_id,
  stop_cycle, stop_hook_active, bridge_request_id, payload_sha256, payload,
  status, source_revision_id, source_generation, permission_generation,
  deletion_generation_observed, occurred_at_ms, captured_at_ms, received_at_ms,
  processed_at_ms, retry_count, next_retry_at_ms, last_error_code
FROM lag_connector_inbox_legacy_0019;

CREATE TABLE se_evidence (
  evidence_id TEXT PRIMARY KEY,
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  role TEXT NOT NULL CHECK (
    role IN ('USER', 'AGENT_GENERATED', 'DOCUMENT', 'VERIFIED_OBSERVATION')
  ),
  fragment_ordinal INTEGER NOT NULL CHECK (fragment_ordinal >= 1),
  project_id TEXT REFERENCES uc_projects (project_id),
  agent_registration_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (source_revision_id, fragment_ordinal)
);

INSERT INTO se_evidence (
  evidence_id, source_revision_id, role, fragment_ordinal, project_id,
  agent_registration_id, created_at_ms
)
SELECT
  evidence_id, source_revision_id, role, fragment_ordinal, project_id,
  agent_registration_id, created_at_ms
FROM se_evidence_legacy_0019;

CREATE TABLE se_evidence_spans (
  evidence_span_id TEXT PRIMARY KEY,
  evidence_id TEXT NOT NULL REFERENCES se_evidence (evidence_id),
  start_utf8_byte INTEGER NOT NULL CHECK (start_utf8_byte >= 0),
  end_utf8_byte INTEGER NOT NULL CHECK (end_utf8_byte >= 0),
  quote_sha256 TEXT NOT NULL,
  line_start INTEGER CHECK (line_start >= 1),
  line_end INTEGER CHECK (line_end >= 1),
  created_at_ms INTEGER NOT NULL,
  CHECK (end_utf8_byte >= start_utf8_byte)
);

INSERT INTO se_evidence_spans (
  evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
  quote_sha256, line_start, line_end, created_at_ms
)
SELECT
  evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
  quote_sha256, line_start, line_end, created_at_ms
FROM se_evidence_spans_legacy_0019;

CREATE INDEX lag_connector_inbox_due
  ON lag_connector_inbox (status, next_retry_at_ms, acceptance_seq)
  WHERE status = 'accepted';

CREATE UNIQUE INDEX se_source_revisions_stop_cycle_unique
  ON se_source_revisions (source_id, stop_cycle)
  WHERE revision_kind = 'ASSISTANT_STOP_OBSERVED';

-- Owner-boundary state contracts, extended with the manual-file kind. A
-- revision's Project must still be its source's Project (both NULL when
-- unresolved).
CREATE TRIGGER se_source_revisions_state_contract_insert
BEFORE INSERT ON se_source_revisions
WHEN COALESCE((
  (
    (NEW.revision_kind = 'USER_PROMPT_SUBMITTED'
      AND NEW.stop_cycle IS NULL AND NEW.stop_hook_active IS NULL)
    OR
    (NEW.revision_kind = 'ASSISTANT_STOP_OBSERVED'
      AND NEW.stop_cycle >= 1 AND NEW.stop_hook_active IN (0, 1))
    OR
    (NEW.revision_kind = 'MANUAL_FILE_IMPORTED'
      AND NEW.stop_cycle IS NULL AND NEW.stop_hook_active IS NULL)
  )
  AND EXISTS (
    SELECT 1 FROM se_sources AS source
    WHERE source.source_id = NEW.source_id
      AND source.project_id IS NEW.project_id
  )
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid SourceRevision event state');
END;

CREATE TRIGGER se_source_revisions_state_contract_update
BEFORE UPDATE OF revision_kind, stop_cycle, stop_hook_active, source_id, project_id
ON se_source_revisions
WHEN COALESCE((
  (
    (NEW.revision_kind = 'USER_PROMPT_SUBMITTED'
      AND NEW.stop_cycle IS NULL AND NEW.stop_hook_active IS NULL)
    OR
    (NEW.revision_kind = 'ASSISTANT_STOP_OBSERVED'
      AND NEW.stop_cycle >= 1 AND NEW.stop_hook_active IN (0, 1))
    OR
    (NEW.revision_kind = 'MANUAL_FILE_IMPORTED'
      AND NEW.stop_cycle IS NULL AND NEW.stop_hook_active IS NULL)
  )
  AND EXISTS (
    SELECT 1 FROM se_sources AS source
    WHERE source.source_id = NEW.source_id
      AND source.project_id IS NEW.project_id
  )
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid SourceRevision event state');
END;

-- Evidence role must agree with its revision kind and Project. A manual file
-- import is a DOCUMENT, never a user statement.
CREATE TRIGGER se_evidence_state_contract_insert
BEFORE INSERT ON se_evidence
WHEN NOT EXISTS (
  SELECT 1 FROM se_source_revisions AS revision
  WHERE revision.source_revision_id = NEW.source_revision_id
    AND revision.project_id IS NEW.project_id
    AND (
      (NEW.role = 'USER' AND revision.revision_kind = 'USER_PROMPT_SUBMITTED')
      OR (NEW.role = 'AGENT_GENERATED' AND revision.revision_kind = 'ASSISTANT_STOP_OBSERVED')
      OR (NEW.role = 'DOCUMENT' AND revision.revision_kind = 'MANUAL_FILE_IMPORTED')
    )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid Evidence state');
END;

CREATE TRIGGER se_evidence_state_contract_update
BEFORE UPDATE OF source_revision_id, role, project_id ON se_evidence
WHEN NOT EXISTS (
  SELECT 1 FROM se_source_revisions AS revision
  WHERE revision.source_revision_id = NEW.source_revision_id
    AND revision.project_id IS NEW.project_id
    AND (
      (NEW.role = 'USER' AND revision.revision_kind = 'USER_PROMPT_SUBMITTED')
      OR (NEW.role = 'AGENT_GENERATED' AND revision.revision_kind = 'ASSISTANT_STOP_OBSERVED')
      OR (NEW.role = 'DOCUMENT' AND revision.revision_kind = 'MANUAL_FILE_IMPORTED')
    )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid Evidence state');
END;

-- ConnectorInbox state contracts, rebound to the rebuilt SourceEvidence
-- tables (revision_kind carries the committed event kind).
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
              AND revision.revision_kind = NEW.event_kind
              AND revision.native_turn_id = NEW.native_turn_id
              AND revision.stop_cycle IS NEW.stop_cycle
              AND revision.stop_hook_active IS NEW.stop_hook_active
              AND revision.agent_session_generation = NEW.agent_session_generation
              AND revision.permission_generation = NEW.permission_generation
              AND revision.deletion_generation_observed = NEW.deletion_generation_observed
              AND revision.occurred_at_ms IS NEW.occurred_at_ms
              AND revision.captured_at_ms IS NEW.captured_at_ms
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
              AND revision.revision_kind = NEW.event_kind
              AND revision.native_turn_id = NEW.native_turn_id
              AND revision.stop_cycle IS NEW.stop_cycle
              AND revision.stop_hook_active IS NEW.stop_hook_active
              AND revision.agent_session_generation = NEW.agent_session_generation
              AND revision.permission_generation = NEW.permission_generation
              AND revision.deletion_generation_observed = NEW.deletion_generation_observed
              AND revision.occurred_at_ms IS NEW.occurred_at_ms
              AND revision.captured_at_ms IS NEW.captured_at_ms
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

-- Validate every migrated row through the recreated triggers now, not only
-- on its next application write.
UPDATE lag_connector_inbox SET identity_key = identity_key;
UPDATE se_source_revisions SET revision_kind = revision_kind;
UPDATE se_evidence SET role = role;

DROP TABLE se_evidence_spans_legacy_0019;
DROP TABLE lag_connector_inbox_legacy_0019;
DROP TABLE se_evidence_legacy_0019;
DROP TABLE se_source_revisions_legacy_0019;

-- The migration must leave the database referentially intact.
CREATE TABLE migration_0019_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0019_integrity_guard (valid)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check) THEN 1 ELSE 0 END;

DROP TABLE migration_0019_integrity_guard;
