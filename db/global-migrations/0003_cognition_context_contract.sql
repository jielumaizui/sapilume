ALTER TABLE sl_schema_metadata RENAME TO sl_schema_metadata_v2;
CREATE TABLE sl_schema_metadata (
  metadata_id INTEGER PRIMARY KEY CHECK (metadata_id = 1),
  schema_family TEXT NOT NULL CHECK (schema_family = 'sapilume-global-v1'),
  payload_kind TEXT NOT NULL CHECK (payload_kind = 'RUNTIME'),
  schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
  restore_epoch INTEGER NOT NULL DEFAULT 0 CHECK (restore_epoch >= 0),
  created_at_ms INTEGER NOT NULL
);
INSERT INTO sl_schema_metadata (
  metadata_id, schema_family, payload_kind, schema_version, restore_epoch, created_at_ms
)
SELECT metadata_id, schema_family, payload_kind, 3, restore_epoch, created_at_ms
FROM sl_schema_metadata_v2;
DROP TABLE sl_schema_metadata_v2;

ALTER TABLE cg_owner_state
  ADD COLUMN context_watermark INTEGER NOT NULL DEFAULT 0 CHECK (context_watermark >= 0);
UPDATE cg_owner_state SET context_watermark = watermark WHERE owner_id = 1;

CREATE TABLE ar_timeout_run_migration (
  run_id TEXT PRIMARY KEY
);
INSERT INTO ar_timeout_run_migration (run_id)
SELECT DISTINCT run_id FROM ar_context_delivery_results WHERE outcome = 'TIMEOUT';
DELETE FROM ar_context_delivery_results
WHERE run_id IN (SELECT run_id FROM ar_timeout_run_migration);
DELETE FROM ar_run_coordination_records
WHERE run_id IN (SELECT run_id FROM ar_timeout_run_migration);
ALTER TABLE ar_context_delivery_results RENAME TO ar_context_delivery_results_v2;
CREATE TABLE ar_context_delivery_results (
  delivery_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES ar_run_coordination_records (run_id),
  outcome TEXT NOT NULL CHECK (
    outcome IN ('PREPARED', 'EMPTY', 'INDEX_STALE', 'UNAVAILABLE', 'REJECTED')
  ),
  context_pack_identity TEXT,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  created_at_ms INTEGER NOT NULL,
  CHECK (
    (outcome IN ('PREPARED', 'EMPTY') AND context_pack_identity IS NOT NULL)
    OR
    (outcome IN ('INDEX_STALE', 'UNAVAILABLE', 'REJECTED') AND context_pack_identity IS NULL)
  )
);
INSERT INTO ar_context_delivery_results (
  delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms
)
SELECT delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms
FROM ar_context_delivery_results_v2;
DROP TABLE ar_context_delivery_results_v2;
DROP TABLE ar_timeout_run_migration;

ALTER TABLE cg_operations ADD COLUMN started_at_ms INTEGER;
ALTER TABLE cg_operations ADD COLUMN finished_at_ms INTEGER;
UPDATE cg_operations SET finished_at_ms = terminal_at_ms WHERE terminal_at_ms IS NOT NULL;
UPDATE cg_triggers
SET source_id = (
  SELECT source_id FROM se_source_revisions
  WHERE source_revision_id = cg_triggers.source_revision_id
)
WHERE source_revision_id IS NOT NULL;

ALTER TABLE cg_model_calls
  ADD COLUMN model_role TEXT NOT NULL DEFAULT 'INTERPRETATION'
    CHECK (model_role = 'INTERPRETATION');
ALTER TABLE cg_model_calls
  ADD COLUMN model_profile_fingerprint TEXT;
ALTER TABLE cg_model_calls
  ADD COLUMN input_token_count INTEGER CHECK (input_token_count IS NULL OR input_token_count >= 0);
ALTER TABLE cg_model_calls
  ADD COLUMN output_token_count INTEGER CHECK (output_token_count IS NULL OR output_token_count >= 0);
ALTER TABLE cg_model_calls
  ADD COLUMN cost_microunits INTEGER CHECK (cost_microunits IS NULL OR cost_microunits >= 0);

ALTER TABLE cg_interpretations RENAME TO cg_interpretations_v2;
CREATE TABLE cg_interpretations (
  interpretation_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id) ON DELETE CASCADE,
  model_call_id TEXT NOT NULL REFERENCES cg_model_calls (model_call_id),
  round_no INTEGER NOT NULL CHECK (round_no >= 1),
  statement TEXT NOT NULL,
  proposed_type TEXT NOT NULL CHECK (
    proposed_type IN ('UserPreference', 'UserDirective', 'UserDecision', 'UserBelief', 'WorldClaim', 'OperationalLearning', 'ProcedureHypothesis')
  ),
  applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json)),
  allowed_influence_json TEXT NOT NULL CHECK (json_valid(allowed_influence_json)),
  temporal_validity TEXT NOT NULL,
  effective_from_ms INTEGER,
  expires_at_ms INTEGER,
  uncertainty REAL NOT NULL CHECK (uncertainty BETWEEN 0 AND 1),
  assertion_status TEXT NOT NULL,
  rationale_summary TEXT NOT NULL,
  target_span_refs_json TEXT NOT NULL CHECK (json_valid(target_span_refs_json)),
  source_revision_refs_json TEXT NOT NULL CHECK (json_valid(source_revision_refs_json)),
  relation_kind TEXT CHECK (
    relation_kind IN ('SAME', 'SUPPORTS', 'CONTRADICTS', 'REFINES', 'NARROWS', 'SUPERSEDES', 'APPLIES_TO', 'RELATED')
  ),
  relation_revision_id TEXT REFERENCES cg_revisions (cognitive_revision_id),
  relation_confidence REAL CHECK (relation_confidence BETWEEN 0 AND 1),
  relation_explanation TEXT CHECK (
    relation_explanation IS NULL OR length(CAST(relation_explanation AS BLOB)) <= 1024
  ),
  created_at_ms INTEGER NOT NULL,
  CHECK ((relation_kind IS NULL) = (relation_revision_id IS NULL)),
  CHECK (relation_kind IS NOT NULL OR relation_confidence IS NULL),
  CHECK (relation_kind IS NOT NULL OR relation_explanation IS NULL)
);
INSERT INTO cg_interpretations (
  interpretation_id, operation_id, model_call_id, round_no, statement,
  proposed_type, applicability_json, allowed_influence_json, temporal_validity,
  effective_from_ms, expires_at_ms, uncertainty, assertion_status,
  rationale_summary, target_span_refs_json, source_revision_refs_json,
  relation_kind, relation_revision_id, relation_confidence, relation_explanation,
  created_at_ms
)
SELECT interpretation_id, operation_id, model_call_id, round_no, statement,
       proposed_type, applicability_json, allowed_influence_json, temporal_validity,
       effective_from_ms, expires_at_ms, uncertainty, assertion_status,
       rationale_summary, target_span_refs_json, source_revision_refs_json,
       relation_kind, relation_revision_id,
       NULL, NULL,
       created_at_ms
FROM cg_interpretations_v2;
DROP TABLE cg_interpretations_v2;

ALTER TABLE cg_proposals
  ADD COLUMN interpretation_id TEXT REFERENCES cg_interpretations (interpretation_id);

CREATE TABLE cg_relation_candidates (
  candidate_id TEXT PRIMARY KEY,
  interpretation_id TEXT NOT NULL UNIQUE REFERENCES cg_interpretations (interpretation_id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id) ON DELETE CASCADE,
  from_proposal_id TEXT REFERENCES cg_proposals (proposal_id),
  from_cognition_id TEXT REFERENCES cg_cognitions (cognition_id),
  from_revision_id TEXT REFERENCES cg_revisions (cognitive_revision_id),
  to_cognition_id TEXT NOT NULL REFERENCES cg_cognitions (cognition_id),
  to_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  relation_type TEXT NOT NULL CHECK (
    relation_type IN ('SUPPORTS', 'CONTRADICTS', 'REFINES', 'NARROWS', 'SUPERSEDES', 'APPLIES_TO', 'RELATED')
  ),
  confidence REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  explanation TEXT CHECK (
    explanation IS NULL OR length(CAST(explanation AS BLOB)) <= 1024
  ),
  state TEXT NOT NULL CHECK (state IN ('PROPOSED', 'ACCEPTED', 'REJECTED', 'HISTORICAL')),
  decision_reason_code TEXT,
  admission_decision_id TEXT REFERENCES cg_admission_decisions (admission_decision_id),
  accepted_relation_id TEXT REFERENCES cg_relations (relation_id),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK ((from_cognition_id IS NULL) = (from_revision_id IS NULL)),
  CHECK ((state IN ('ACCEPTED', 'HISTORICAL')) = (accepted_relation_id IS NOT NULL)),
  CHECK (state NOT IN ('ACCEPTED', 'HISTORICAL') OR admission_decision_id IS NOT NULL)
);
CREATE INDEX cg_relation_candidates_operation
  ON cg_relation_candidates (operation_id, created_at_ms, candidate_id);
CREATE INDEX cg_relation_candidates_target
  ON cg_relation_candidates (to_revision_id, state, candidate_id);
CREATE INDEX cg_relation_candidates_accepted
  ON cg_relation_candidates (accepted_relation_id)
  WHERE state = 'ACCEPTED';

CREATE INDEX cg_model_calls_workshop_page
  ON cg_model_calls (operation_id, created_at_ms, model_call_id);
CREATE INDEX cg_interpretations_workshop_page
  ON cg_interpretations (operation_id, created_at_ms, interpretation_id);
CREATE INDEX cg_proposals_workshop_page
  ON cg_proposals (operation_id, created_at_ms, proposal_id);
CREATE INDEX cg_admission_decisions_workshop_page
  ON cg_admission_decisions (operation_id, created_at_ms, admission_decision_id);

CREATE TABLE cg_topics (
  topic_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL CHECK (
    length(CAST(display_name AS BLOB)) BETWEEN 1 AND 512
  ),
  state TEXT NOT NULL CHECK (state IN ('SUGGESTED', 'CONFIRMED', 'CORRECTED')),
  suggested_by_operation_id TEXT REFERENCES cg_operations (operation_id),
  authorized_by_user_id TEXT REFERENCES uc_users (user_id),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE TABLE cg_topic_memberships (
  membership_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_id TEXT NOT NULL REFERENCES cg_topics (topic_id) ON DELETE CASCADE,
  cognition_id TEXT NOT NULL REFERENCES cg_cognitions (cognition_id) ON DELETE CASCADE,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (topic_id, cognition_id)
);
CREATE INDEX cg_topic_memberships_cognition_page
  ON cg_topic_memberships (cognition_id, membership_seq);

CREATE TABLE cg_collections (
  collection_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL CHECK (
    length(CAST(display_name AS BLOB)) BETWEEN 1 AND 512
  ),
  authorized_by_user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE TABLE cg_collection_edges (
  parent_collection_id TEXT NOT NULL REFERENCES cg_collections (collection_id) ON DELETE CASCADE,
  child_collection_id TEXT NOT NULL REFERENCES cg_collections (collection_id) ON DELETE CASCADE,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (parent_collection_id, child_collection_id),
  CHECK (parent_collection_id <> child_collection_id)
);
CREATE INDEX cg_collection_edges_child
  ON cg_collection_edges (child_collection_id, parent_collection_id);
CREATE TABLE cg_collection_items (
  item_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  collection_id TEXT NOT NULL REFERENCES cg_collections (collection_id) ON DELETE CASCADE,
  cognition_id TEXT NOT NULL REFERENCES cg_cognitions (cognition_id) ON DELETE CASCADE,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (collection_id, cognition_id)
);
CREATE INDEX cg_collection_items_cognition_page
  ON cg_collection_items (cognition_id, item_seq);

CREATE TABLE cg_delivery_exceptions (
  exception_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  cognition_id TEXT NOT NULL REFERENCES cg_cognitions (cognition_id) ON DELETE CASCADE,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id) ON DELETE CASCADE,
  decision TEXT NOT NULL CHECK (decision IN ('ALLOW', 'DENY')),
  authorized_by_user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (cognition_id, agent_registration_id)
);
CREATE INDEX cg_delivery_exceptions_cognition_page
  ON cg_delivery_exceptions (cognition_id, exception_seq);
CREATE INDEX cg_delivery_exceptions_agent
  ON cg_delivery_exceptions (agent_registration_id, decision, cognition_id);

CREATE TABLE cg_organization_create_receipts (
  idempotency_key TEXT PRIMARY KEY CHECK (
    length(CAST(idempotency_key AS BLOB)) BETWEEN 1 AND 512
  ),
  command_kind TEXT NOT NULL CHECK (command_kind IN ('CREATE_TOPIC', 'CREATE_COLLECTION')),
  payload_digest TEXT NOT NULL CHECK (
    length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*'
  ),
  result_object_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX dl_data_use_grants_context_agent
  ON dl_data_use_grants (user_id, agent_registration_id, generation, permission_id)
  WHERE use_kind = 'CONTEXT_DELIVERY' AND state = 'granted' AND agent_registration_id IS NOT NULL;
CREATE INDEX cg_relations_active_from
  ON cg_relations (from_revision_id, relation_type, to_revision_id)
  WHERE lifecycle_state = 'ACTIVE';
CREATE INDEX cg_relations_active_to
  ON cg_relations (to_revision_id, relation_type, from_revision_id)
  WHERE lifecycle_state = 'ACTIVE';

CREATE INDEX cg_revisions_context_continuous
  ON cg_revisions (cognition_type, created_at_ms DESC, cognitive_revision_id)
  WHERE lifecycle_state = 'ACTIVE';

CREATE INDEX ct_context_decisions_pack
  ON ct_context_decisions (pack_id, created_at_ms, decision_id);
CREATE INDEX ct_context_decisions_cognition
  ON ct_context_decisions (cognition_id, pack_id);
CREATE INDEX ct_context_pack_sources_source
  ON ct_context_pack_sources (source_id, pack_id);
CREATE INDEX ct_context_packs_retention
  ON ct_context_packs (created_at_ms, pack_id);

ALTER TABLE app_cognition_fts_watermark
  ADD COLUMN backlog_count INTEGER NOT NULL DEFAULT 0 CHECK (backlog_count >= 0);
ALTER TABLE app_cognition_fts_watermark
  ADD COLUMN pending_count INTEGER NOT NULL DEFAULT 0 CHECK (pending_count >= 0);
ALTER TABLE app_cognition_fts_watermark
  ADD COLUMN processing_count INTEGER NOT NULL DEFAULT 0 CHECK (processing_count >= 0);
ALTER TABLE app_cognition_fts_watermark
  ADD COLUMN failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0);
ALTER TABLE app_cognition_fts_watermark
  ADD COLUMN latest_written_owner_watermark INTEGER NOT NULL DEFAULT 0
    CHECK (latest_written_owner_watermark >= 0);
UPDATE app_cognition_fts_watermark
SET owner_watermark = COALESCE(
      (SELECT MAX(0, first_incomplete - 1) FROM (
         SELECT MIN(owner_watermark) AS first_incomplete
         FROM app_cognition_fts_work_receipts WHERE status != 'done'
       ) WHERE first_incomplete IS NOT NULL),
      (SELECT COALESCE(MAX(owner_watermark), 0) FROM app_cognition_fts_work_receipts)
    ),
    readiness = CASE
      WHEN EXISTS (
        SELECT 1 FROM app_cognition_fts_work_receipts WHERE status = 'failed'
      ) THEN 'FAILED'
      WHEN EXISTS (
        SELECT 1 FROM app_cognition_fts_work_receipts WHERE status != 'done'
      ) THEN 'UPDATING'
      ELSE 'CURRENT'
    END,
    backlog_count = (
      SELECT COUNT(*) FROM app_cognition_fts_work_receipts WHERE status != 'done'
    ),
    pending_count = (
      SELECT COUNT(*) FROM app_cognition_fts_work_receipts WHERE status = 'pending'
    ),
    processing_count = (
      SELECT COUNT(*) FROM app_cognition_fts_work_receipts WHERE status = 'processing'
    ),
    failed_count = (
      SELECT COUNT(*) FROM app_cognition_fts_work_receipts WHERE status = 'failed'
    ),
    latest_written_owner_watermark = (
      SELECT COALESCE(MAX(owner_watermark), 0) FROM app_cognition_fts_work_receipts
    )
WHERE metadata_id = 1;
CREATE INDEX app_cognition_fts_work_incomplete_owner
  ON app_cognition_fts_work_receipts (owner_watermark)
  WHERE status != 'done';
