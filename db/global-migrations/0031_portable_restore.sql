-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P2-06D: portable provenance and the old-database restore handoff owner.
-- Foreign keys are restored and checked before this migration is published.

DROP TRIGGER ct_context_pack_evidence_spans_exact_insert;

CREATE TABLE se_portable_origins (
  portable_origin_id TEXT PRIMARY KEY CHECK (
    length(portable_origin_id) = 43
    AND portable_origin_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  origin_class TEXT NOT NULL CHECK (origin_class IN (
    'AGENT', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'COGNITION_DERIVATION'
  )),
  source_kind TEXT CHECK (source_kind IN (
    'AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND'
  )),
  agent_type TEXT,
  surface TEXT,
  reader_version INTEGER CHECK (reader_version IS NULL OR reader_version >= 1),
  capture_origin TEXT CHECK (capture_origin IN ('LIVE', 'HISTORY_BACKFILL', 'MIXED')),
  fidelity TEXT NOT NULL CHECK (fidelity IN ('LIVE_CAPTURE', 'UNMAPPED_CURRENT_SCHEMA', 'CANONICAL')),
  exported_at_ms INTEGER NOT NULL CHECK (exported_at_ms >= 0),
  CHECK (
    (origin_class = 'AGENT' AND source_kind = 'AGENT_CONVERSATION'
      AND agent_type IS NOT NULL AND capture_origin IS NOT NULL)
    OR
    (origin_class = 'FILE' AND source_kind = 'FILE'
      AND agent_type IS NULL AND surface IS NULL AND reader_version IS NULL AND capture_origin IS NULL)
    OR
    (origin_class = 'VERIFIED_OBSERVATION' AND source_kind = 'VERIFIED_OBSERVATION'
      AND agent_type IS NULL AND surface IS NULL AND reader_version IS NULL AND capture_origin IS NULL)
    OR
    (origin_class = 'USER_COMMAND' AND source_kind = 'USER_COMMAND'
      AND agent_type IS NULL AND surface IS NULL AND reader_version IS NULL AND capture_origin IS NULL)
    OR
    (origin_class = 'COGNITION_DERIVATION' AND source_kind IS NULL
      AND agent_type IS NULL AND surface IS NULL AND reader_version IS NULL AND capture_origin IS NULL)
  )
);

CREATE TABLE se_sources_portable_v31 (
  source_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  source_kind TEXT NOT NULL CHECK (
    source_kind IN ('AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND')
  ),
  stable_origin_key BLOB NOT NULL,
  origin_agent_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT,
  native_session_id TEXT,
  portable_origin_id TEXT REFERENCES se_portable_origins (portable_origin_id),
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  lifecycle_state TEXT NOT NULL CHECK (
    lifecycle_state IN ('ACTIVE', 'DELETE_PENDING', 'CONTENT_REMOVED')
  ),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (user_id, source_kind, stable_origin_key),
  CHECK (portable_origin_id IS NULL OR (
    origin_agent_id IS NULL AND connector_installation_id IS NULL AND native_session_id IS NULL
  ))
);
INSERT INTO se_sources_portable_v31 (
  source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
  connector_installation_id, native_session_id, portable_origin_id,
  source_generation, lifecycle_state, created_at_ms
)
SELECT source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
       connector_installation_id, native_session_id, NULL,
       source_generation, lifecycle_state, created_at_ms
FROM se_sources;
DROP TABLE se_sources;
ALTER TABLE se_sources_portable_v31 RENAME TO se_sources;

CREATE TABLE se_source_revisions_portable_v31 (
  source_revision_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  parent_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  revision_seq INTEGER NOT NULL CHECK (revision_seq >= 1),
  revision_kind TEXT NOT NULL CHECK (revision_kind IN (
    'USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED', 'FILE_IMPORTED',
    'VERIFIED_OBSERVATION_RECORDED', 'USER_COMMAND_RECORDED'
  )),
  completeness TEXT NOT NULL CHECK (completeness IN ('COMPLETE', 'PARTIAL')),
  content_id TEXT REFERENCES se_content_objects (content_id),
  cwd_hint TEXT,
  native_turn_id TEXT,
  portable_origin_id TEXT REFERENCES se_portable_origins (portable_origin_id),
  permission_generation_observed INTEGER NOT NULL CHECK (permission_generation_observed >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  occurred_at_ms INTEGER,
  captured_at_ms INTEGER,
  committed_at_ms INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'LIVE' CHECK (origin IN ('LIVE', 'HISTORY_BACKFILL', 'PORTABLE_RESTORE')),
  UNIQUE (source_id, revision_seq),
  CHECK (
    (origin = 'PORTABLE_RESTORE' AND portable_origin_id IS NOT NULL AND cwd_hint IS NULL AND native_turn_id IS NULL)
    OR
    (origin <> 'PORTABLE_RESTORE' AND portable_origin_id IS NULL)
  )
);
INSERT INTO se_source_revisions_portable_v31 (
  source_revision_id, source_id, parent_source_revision_id, revision_seq,
  revision_kind, completeness, content_id, cwd_hint, native_turn_id,
  portable_origin_id, permission_generation_observed, deletion_generation_observed,
  occurred_at_ms, captured_at_ms, committed_at_ms, origin
)
SELECT source_revision_id, source_id, parent_source_revision_id, revision_seq,
       revision_kind, completeness, content_id, cwd_hint, native_turn_id,
       NULL, permission_generation_observed, deletion_generation_observed,
       occurred_at_ms, captured_at_ms, committed_at_ms, origin
FROM se_source_revisions;
DROP TABLE se_source_revisions;
ALTER TABLE se_source_revisions_portable_v31 RENAME TO se_source_revisions;

CREATE TABLE se_evidence_portable_v31 (
  evidence_id TEXT PRIMARY KEY,
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  role TEXT NOT NULL CHECK (role IN ('USER', 'AGENT_GENERATED', 'DOCUMENT', 'OBSERVATION', 'COMMAND')),
  fragment_ordinal INTEGER NOT NULL CHECK (fragment_ordinal >= 0),
  agent_registration_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  portable_origin_id TEXT REFERENCES se_portable_origins (portable_origin_id),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (source_revision_id, fragment_ordinal),
  CHECK (agent_registration_id IS NULL OR portable_origin_id IS NULL)
);
INSERT INTO se_evidence_portable_v31 (
  evidence_id, source_revision_id, role, fragment_ordinal,
  agent_registration_id, portable_origin_id, created_at_ms
)
SELECT evidence_id, source_revision_id, role, fragment_ordinal,
       agent_registration_id, NULL, created_at_ms
FROM se_evidence;
DROP TABLE se_evidence;
ALTER TABLE se_evidence_portable_v31 RENAME TO se_evidence;

CREATE TABLE cg_revisions_portable_v31 (
  cognitive_revision_id TEXT PRIMARY KEY,
  cognition_id TEXT NOT NULL REFERENCES cg_cognitions (cognition_id),
  revision_no INTEGER NOT NULL CHECK (revision_no >= 1),
  statement TEXT NOT NULL,
  cognition_type TEXT NOT NULL CHECK (cognition_type IN (
    'UserPreference', 'UserDirective', 'UserDecision', 'UserBelief', 'WorldClaim', 'OperationalLearning'
  )),
  applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json)),
  allowed_influence_json TEXT NOT NULL CHECK (json_valid(allowed_influence_json)),
  temporal_validity TEXT NOT NULL,
  effective_from_ms INTEGER,
  expires_at_ms INTEGER,
  uncertainty REAL NOT NULL CHECK (uncertainty BETWEEN 0 AND 1),
  assertion_status TEXT NOT NULL,
  created_by_operation_id TEXT REFERENCES cg_operations (operation_id),
  portable_origin_id TEXT REFERENCES se_portable_origins (portable_origin_id),
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('ACTIVE', 'RETRACTED')),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (cognition_id, revision_no),
  CHECK ((created_by_operation_id IS NULL) <> (portable_origin_id IS NULL))
);
INSERT INTO cg_revisions_portable_v31 (
  cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
  applicability_json, allowed_influence_json, temporal_validity, effective_from_ms,
  expires_at_ms, uncertainty, assertion_status, created_by_operation_id,
  portable_origin_id, lifecycle_state, created_at_ms
)
SELECT cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
       applicability_json, allowed_influence_json, temporal_validity, effective_from_ms,
       expires_at_ms, uncertainty, assertion_status, created_by_operation_id,
       NULL, lifecycle_state, created_at_ms
FROM cg_revisions;
DROP TABLE cg_revisions;
ALTER TABLE cg_revisions_portable_v31 RENAME TO cg_revisions;
CREATE INDEX cg_revisions_context_continuous
  ON cg_revisions (cognition_type, created_at_ms DESC, cognitive_revision_id)
  WHERE lifecycle_state = 'ACTIVE';
CREATE INDEX cg_revisions_created_operation
  ON cg_revisions (created_by_operation_id, cognition_id);
CREATE INDEX cg_quality_revisions_temporal_review
  ON cg_revisions (cognition_id, cognitive_revision_id, expires_at_ms)
  WHERE lifecycle_state = 'ACTIVE' AND expires_at_ms IS NOT NULL;

CREATE TABLE cg_relations_portable_v31 (
  relation_id TEXT PRIMARY KEY,
  from_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  to_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  relation_type TEXT NOT NULL CHECK (relation_type IN (
    'SUPPORTS', 'CONTRADICTS', 'REFINES', 'NARROWS', 'SUPERSEDES', 'APPLIES_TO', 'RELATED'
  )),
  admission_decision_id TEXT REFERENCES cg_admission_decisions (admission_decision_id),
  created_by_operation_id TEXT REFERENCES cg_operations (operation_id),
  portable_origin_id TEXT REFERENCES se_portable_origins (portable_origin_id),
  explanation TEXT,
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('ACTIVE', 'HISTORICAL')),
  created_at_ms INTEGER NOT NULL,
  CHECK (from_revision_id <> to_revision_id),
  CHECK (relation_type NOT IN ('CONTRADICTS', 'RELATED') OR from_revision_id < to_revision_id),
  CHECK (
    (admission_decision_id IS NOT NULL AND created_by_operation_id IS NOT NULL AND portable_origin_id IS NULL)
    OR
    (admission_decision_id IS NULL AND created_by_operation_id IS NULL AND portable_origin_id IS NOT NULL)
  ),
  UNIQUE (from_revision_id, to_revision_id, relation_type)
);
INSERT INTO cg_relations_portable_v31 (
  relation_id, from_revision_id, to_revision_id, relation_type,
  admission_decision_id, created_by_operation_id, portable_origin_id,
  explanation, lifecycle_state, created_at_ms
)
SELECT relation_id, from_revision_id, to_revision_id, relation_type,
       admission_decision_id, created_by_operation_id, NULL,
       explanation, lifecycle_state, created_at_ms
FROM cg_relations;
DROP TABLE cg_relations;
ALTER TABLE cg_relations_portable_v31 RENAME TO cg_relations;
CREATE INDEX cg_relations_active_from
  ON cg_relations (from_revision_id, relation_type, to_revision_id)
  WHERE lifecycle_state = 'ACTIVE';
CREATE INDEX cg_relations_active_to
  ON cg_relations (to_revision_id, relation_type, from_revision_id)
  WHERE lifecycle_state = 'ACTIVE';
CREATE INDEX cg_quality_relations_unresolved_conflict
  ON cg_relations (relation_id)
  WHERE lifecycle_state = 'ACTIVE' AND relation_type = 'CONTRADICTS';

CREATE TABLE cg_topics_portable_v31 (
  topic_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL CHECK (length(CAST(display_name AS BLOB)) BETWEEN 1 AND 512),
  state TEXT NOT NULL CHECK (state IN ('SUGGESTED', 'CONFIRMED', 'CORRECTED')),
  suggested_by_operation_id TEXT REFERENCES cg_operations (operation_id),
  portable_origin_id TEXT REFERENCES se_portable_origins (portable_origin_id),
  authorized_by_user_id TEXT REFERENCES uc_users (user_id),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK (suggested_by_operation_id IS NULL OR portable_origin_id IS NULL)
);
INSERT INTO cg_topics_portable_v31 (
  topic_id, display_name, state, suggested_by_operation_id,
  portable_origin_id, authorized_by_user_id, created_at_ms, updated_at_ms
)
SELECT topic_id, display_name, state, suggested_by_operation_id,
       NULL, authorized_by_user_id, created_at_ms, updated_at_ms
FROM cg_topics;
DROP TABLE cg_topics;
ALTER TABLE cg_topics_portable_v31 RENAME TO cg_topics;

CREATE TABLE dl_portable_restore_operations (
  operation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  archive_file_identity_json TEXT NOT NULL CHECK (
    json_valid(archive_file_identity_json)
    AND json_extract(archive_file_identity_json, '$.schema') = 'PORTABLE_ARCHIVE_FILE_IDENTITY_V1'
  ),
  preview_binding_digest TEXT NOT NULL CHECK (
    length(preview_binding_digest) = 64 AND preview_binding_digest NOT GLOB '*[^0-9a-f]*'
  ),
  confirmation_binding_digest TEXT CHECK (
    confirmation_binding_digest IS NULL OR (
      length(confirmation_binding_digest) = 64 AND confirmation_binding_digest NOT GLOB '*[^0-9a-f]*'
    )
  ),
  expected_store_revision INTEGER NOT NULL CHECK (expected_store_revision >= 0),
  expected_active_pair_revision INTEGER NOT NULL CHECK (expected_active_pair_revision >= 0),
  target_empty_state_digest TEXT NOT NULL CHECK (
    length(target_empty_state_digest) = 64 AND target_empty_state_digest NOT GLOB '*[^0-9a-f]*'
  ),
  staging_data_generation_id TEXT,
  staging_generation_path_token TEXT,
  target_restore_epoch INTEGER NOT NULL CHECK (target_restore_epoch >= 0),
  next_restore_epoch INTEGER NOT NULL CHECK (next_restore_epoch > target_restore_epoch),
  state TEXT NOT NULL CHECK (state IN (
    'PREVIEWED', 'CONFIRMED', 'STAGING', 'VALIDATED',
    'HANDOFF_PREPARED', 'HANDED_OFF', 'FAILED', 'CLEANUP_PENDING'
  )),
  handoff_digest TEXT CHECK (
    handoff_digest IS NULL OR (length(handoff_digest) = 64 AND handoff_digest NOT GLOB '*[^0-9a-f]*')
  ),
  failure_code TEXT,
  cleanup_requested_at_ms INTEGER CHECK (cleanup_requested_at_ms IS NULL OR cleanup_requested_at_ms >= 0),
  cleanup_completed_at_ms INTEGER CHECK (cleanup_completed_at_ms IS NULL OR cleanup_completed_at_ms >= 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  confirmed_at_ms INTEGER CHECK (confirmed_at_ms IS NULL OR confirmed_at_ms >= created_at_ms),
  handed_off_at_ms INTEGER CHECK (handed_off_at_ms IS NULL OR handed_off_at_ms >= created_at_ms),
  CHECK ((staging_data_generation_id IS NULL) = (staging_generation_path_token IS NULL)),
  CHECK ((state IN ('PREVIEWED', 'FAILED')) OR confirmation_binding_digest IS NOT NULL),
  CHECK ((state IN ('STAGING', 'VALIDATED', 'HANDOFF_PREPARED', 'HANDED_OFF', 'CLEANUP_PENDING'))
    = (staging_data_generation_id IS NOT NULL)),
  CHECK ((state IN ('HANDOFF_PREPARED', 'HANDED_OFF')) = (handoff_digest IS NOT NULL)),
  CHECK ((state = 'HANDED_OFF') = (handed_off_at_ms IS NOT NULL))
);
CREATE INDEX dl_portable_restore_operations_user
  ON dl_portable_restore_operations (user_id, created_at_ms DESC, operation_id);
CREATE INDEX dl_portable_restore_operations_cleanup
  ON dl_portable_restore_operations (state, cleanup_requested_at_ms, operation_id)
  WHERE state = 'CLEANUP_PENDING';

CREATE TRIGGER ct_context_pack_evidence_spans_exact_insert
BEFORE INSERT ON ct_context_pack_evidence_spans
WHEN NOT EXISTS (
  SELECT 1
  FROM ct_context_pack_items AS item
  JOIN cg_revision_evidence AS link
    ON link.cognitive_revision_id = item.cognitive_revision_id
   AND link.evidence_span_id = NEW.evidence_span_id
   AND link.source_revision_id = NEW.source_revision_id
   AND link.link_role = NEW.link_role
   AND link.ordinal = NEW.link_ordinal
  JOIN se_evidence_spans AS span
    ON span.evidence_span_id = link.evidence_span_id
   AND span.start_utf8_byte = NEW.start_utf8_byte
   AND span.end_utf8_byte = NEW.end_utf8_byte
   AND span.quote_sha256 = NEW.quote_sha256
   AND span.line_start IS NEW.line_start
   AND span.line_end IS NEW.line_end
  JOIN se_evidence AS evidence
    ON evidence.evidence_id = span.evidence_id
   AND evidence.fragment_ordinal = NEW.fragment_ordinal
   AND evidence.role = NEW.evidence_role
  JOIN se_source_revisions AS revision
    ON revision.source_revision_id = link.source_revision_id
   AND revision.source_id = NEW.source_id
   AND revision.revision_seq = NEW.revision_seq
  WHERE item.pack_id = NEW.pack_id AND item.ordinal = NEW.item_ordinal
    AND item.evidence_state = 'PACKAGED'
)
BEGIN
  SELECT RAISE(ABORT, 'Context evidence receipt does not match canonical owners');
END;

UPDATE sl_schema_metadata
SET schema_version = 31
WHERE metadata_id = 1 AND schema_version = 30;
