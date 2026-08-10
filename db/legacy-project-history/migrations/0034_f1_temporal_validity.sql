-- F1-11: TemporalValidity is an immutable Cognition fact. Existing P1
-- statements are explicitly standing; future writes may be effective from a
-- timestamp, expire at a timestamp, or occupy a half-open UTC-ms interval.
--
-- SQLite cannot ALTER a CHECK constraint, so rebuild the three owner tables
-- with the complete current shape. The migration runner scopes foreign-key
-- suspension to this migration and validates the rebuilt graph before it can
-- record version 34.

CREATE TEMP TABLE migration_0034_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0034_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM pragma_table_info('cg_interpretations') WHERE name = 'relation_kind')
  AND EXISTS (SELECT 1 FROM pragma_table_info('cg_proposals') WHERE name = 'temporal_validity')
  AND EXISTS (SELECT 1 FROM pragma_table_info('cg_revisions') WHERE name = 'scope_authorization_kind')
  AND NOT EXISTS (SELECT 1 FROM pragma_table_info('cg_interpretations') WHERE name = 'effective_from_ms')
  AND NOT EXISTS (SELECT 1 FROM pragma_table_info('cg_proposals') WHERE name = 'expires_at_ms')
  AND NOT EXISTS (SELECT 1 FROM pragma_table_info('cg_revisions') WHERE name = 'effective_from_ms')
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'app_read_models_cognition_revision_delete'
  )
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'app_read_models_relation_insert'
  )
  THEN 1 ELSE 0 END;

DROP TABLE migration_0034_predecessor_guard;

CREATE TEMP TABLE migration_0034_expected_rows (
  interpretation_count INTEGER NOT NULL,
  proposal_count INTEGER NOT NULL,
  revision_count INTEGER NOT NULL
);

INSERT INTO migration_0034_expected_rows (
  interpretation_count,
  proposal_count,
  revision_count
)
SELECT
  (SELECT COUNT(*) FROM cg_interpretations),
  (SELECT COUNT(*) FROM cg_proposals),
  (SELECT COUNT(*) FROM cg_revisions);

CREATE TABLE cg_interpretations_f1_11_v2 (
  interpretation_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id),
  model_call_id TEXT NOT NULL,
  round_no INTEGER NOT NULL CHECK (round_no >= 1),
  statement TEXT NOT NULL,
  proposed_type TEXT NOT NULL CHECK (proposed_type IN (
    'UserPreference', 'UserDirective', 'ProjectDecision', 'UserBelief',
    'WorldClaim', 'OperationalLearning', 'ProcedureHypothesis'
  )),
  proposed_scope TEXT NOT NULL CHECK (proposed_scope IN ('TASK_LOCAL', 'PROJECT', 'PROJECT_AGENT', 'USER_GLOBAL')),
  proposed_allowed_influence_json TEXT NOT NULL,
  persistence TEXT NOT NULL CHECK (persistence IN ('DURABLE', 'TASK_LOCAL')),
  temporal_validity TEXT NOT NULL CHECK (temporal_validity IN (
    'STANDING', 'EFFECTIVE_FROM', 'EXPIRES_AT', 'EFFECTIVE_DURING'
  )),
  effective_from_ms INTEGER,
  expires_at_ms INTEGER,
  uncertainty TEXT NOT NULL CHECK (uncertainty IN ('LOW', 'MEDIUM', 'HIGH')),
  target_span_refs_json TEXT NOT NULL,
  source_revision_refs_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  relation_kind TEXT CHECK (relation_kind IN ('SAME', 'NARROWS', 'CONTRADICTS')),
  relation_revision_id TEXT,
  CHECK (
    (temporal_validity = 'STANDING' AND effective_from_ms IS NULL AND expires_at_ms IS NULL)
    OR (temporal_validity = 'EFFECTIVE_FROM' AND effective_from_ms IS NOT NULL AND expires_at_ms IS NULL)
    OR (temporal_validity = 'EXPIRES_AT' AND effective_from_ms IS NULL AND expires_at_ms IS NOT NULL)
    OR (
      temporal_validity = 'EFFECTIVE_DURING'
      AND effective_from_ms IS NOT NULL
      AND expires_at_ms IS NOT NULL
      AND effective_from_ms < expires_at_ms
    )
  ),
  CHECK (effective_from_ms IS NULL OR (typeof(effective_from_ms) = 'integer' AND effective_from_ms >= 0 AND effective_from_ms <= 9007199254740991)),
  CHECK (expires_at_ms IS NULL OR (typeof(expires_at_ms) = 'integer' AND expires_at_ms >= 0 AND expires_at_ms <= 9007199254740991))
);

INSERT INTO cg_interpretations_f1_11_v2 (
  interpretation_id, operation_id, model_call_id, round_no, statement,
  proposed_type, proposed_scope, proposed_allowed_influence_json, persistence,
  temporal_validity, effective_from_ms, expires_at_ms, uncertainty,
  target_span_refs_json, source_revision_refs_json, created_at_ms,
  relation_kind, relation_revision_id
)
SELECT
  interpretation_id, operation_id, model_call_id, round_no, statement,
  proposed_type, proposed_scope, proposed_allowed_influence_json, persistence,
  'STANDING', NULL, NULL, uncertainty,
  target_span_refs_json, source_revision_refs_json, created_at_ms,
  relation_kind, relation_revision_id
FROM cg_interpretations;

DROP TABLE cg_interpretations;
ALTER TABLE cg_interpretations_f1_11_v2 RENAME TO cg_interpretations;
CREATE INDEX cg_interpretations_operation ON cg_interpretations (operation_id);

CREATE TABLE cg_proposals_f1_11_v2 (
  proposal_id TEXT PRIMARY KEY,
  proposal_identity TEXT NOT NULL UNIQUE,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id),
  canonical_statement TEXT NOT NULL,
  statement_digest TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN (
    'UserPreference', 'UserDirective', 'ProjectDecision', 'UserBelief',
    'WorldClaim', 'OperationalLearning', 'ProcedureHypothesis'
  )),
  effective_scope TEXT NOT NULL CHECK (effective_scope IN ('PROJECT', 'PROJECT_AGENT', 'USER_GLOBAL')),
  scope_project_id TEXT NOT NULL,
  scope_agent_registration_id TEXT,
  effective_allowed_influence_json TEXT NOT NULL,
  temporal_validity TEXT NOT NULL CHECK (temporal_validity IN (
    'STANDING', 'EFFECTIVE_FROM', 'EXPIRES_AT', 'EFFECTIVE_DURING'
  )),
  effective_from_ms INTEGER,
  expires_at_ms INTEGER,
  disposition TEXT NOT NULL CHECK (disposition IN ('COMMITTED', 'NO_CHANGE_IDEMPOTENT', 'DEFERRED')),
  cognition_id TEXT,
  created_at_ms INTEGER NOT NULL,
  CHECK ((disposition = 'COMMITTED') = (cognition_id IS NOT NULL)),
  CHECK ((effective_scope = 'PROJECT_AGENT') = (scope_agent_registration_id IS NOT NULL)),
  CHECK (
    (temporal_validity = 'STANDING' AND effective_from_ms IS NULL AND expires_at_ms IS NULL)
    OR (temporal_validity = 'EFFECTIVE_FROM' AND effective_from_ms IS NOT NULL AND expires_at_ms IS NULL)
    OR (temporal_validity = 'EXPIRES_AT' AND effective_from_ms IS NULL AND expires_at_ms IS NOT NULL)
    OR (
      temporal_validity = 'EFFECTIVE_DURING'
      AND effective_from_ms IS NOT NULL
      AND expires_at_ms IS NOT NULL
      AND effective_from_ms < expires_at_ms
    )
  ),
  CHECK (effective_from_ms IS NULL OR (typeof(effective_from_ms) = 'integer' AND effective_from_ms >= 0 AND effective_from_ms <= 9007199254740991)),
  CHECK (expires_at_ms IS NULL OR (typeof(expires_at_ms) = 'integer' AND expires_at_ms >= 0 AND expires_at_ms <= 9007199254740991))
);

INSERT INTO cg_proposals_f1_11_v2 (
  proposal_id, proposal_identity, operation_id, canonical_statement,
  statement_digest, type, effective_scope, scope_project_id,
  scope_agent_registration_id, effective_allowed_influence_json,
  temporal_validity, effective_from_ms, expires_at_ms, disposition,
  cognition_id, created_at_ms
)
SELECT
  proposal_id, proposal_identity, operation_id, canonical_statement,
  statement_digest, type, effective_scope, scope_project_id,
  scope_agent_registration_id, effective_allowed_influence_json,
  'STANDING', NULL, NULL, disposition, cognition_id, created_at_ms
FROM cg_proposals;

DROP TABLE cg_proposals;
ALTER TABLE cg_proposals_f1_11_v2 RENAME TO cg_proposals;
CREATE INDEX cg_proposals_operation ON cg_proposals (operation_id);

DROP TRIGGER app_read_models_cognition_revision_delete;
DROP TRIGGER app_read_models_relation_insert;

CREATE TABLE cg_revisions_f1_11_v2 (
  cognitive_revision_id TEXT PRIMARY KEY,
  cognition_id TEXT NOT NULL REFERENCES cg_cognitions (cognition_id),
  revision_no INTEGER NOT NULL CHECK (revision_no >= 1),
  statement TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN (
    'UserPreference', 'UserDirective', 'ProjectDecision', 'UserBelief',
    'WorldClaim', 'OperationalLearning', 'ProcedureHypothesis'
  )),
  effective_scope TEXT NOT NULL CHECK (effective_scope IN ('PROJECT', 'PROJECT_AGENT', 'USER_GLOBAL')),
  scope_project_id TEXT NOT NULL,
  scope_agent_registration_id TEXT,
  allowed_influence_json TEXT NOT NULL,
  temporal_validity TEXT NOT NULL CHECK (temporal_validity IN (
    'STANDING', 'EFFECTIVE_FROM', 'EXPIRES_AT', 'EFFECTIVE_DURING'
  )),
  effective_from_ms INTEGER,
  expires_at_ms INTEGER,
  uncertainty TEXT NOT NULL CHECK (uncertainty IN ('LOW', 'MEDIUM', 'HIGH')),
  assertion TEXT NOT NULL CHECK (assertion IN (
    'USER_CONFIRMED', 'AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED'
  )),
  created_by_operation_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  deleted_at_ms INTEGER,
  delete_reason_code TEXT,
  scope_authorization_kind TEXT NULL
    CHECK (scope_authorization_kind IN ('COMMAND_TEXT', 'BROWSER_SCOPE_DIALOG')),
  scope_authorization_command_id TEXT NULL,
  UNIQUE (cognition_id, revision_no),
  CHECK ((deleted_at_ms IS NULL) = (delete_reason_code IS NULL)),
  CHECK ((effective_scope = 'PROJECT_AGENT') = (scope_agent_registration_id IS NOT NULL)),
  CHECK (
    (temporal_validity = 'STANDING' AND effective_from_ms IS NULL AND expires_at_ms IS NULL)
    OR (temporal_validity = 'EFFECTIVE_FROM' AND effective_from_ms IS NOT NULL AND expires_at_ms IS NULL)
    OR (temporal_validity = 'EXPIRES_AT' AND effective_from_ms IS NULL AND expires_at_ms IS NOT NULL)
    OR (
      temporal_validity = 'EFFECTIVE_DURING'
      AND effective_from_ms IS NOT NULL
      AND expires_at_ms IS NOT NULL
      AND effective_from_ms < expires_at_ms
    )
  ),
  CHECK (effective_from_ms IS NULL OR (typeof(effective_from_ms) = 'integer' AND effective_from_ms >= 0 AND effective_from_ms <= 9007199254740991)),
  CHECK (expires_at_ms IS NULL OR (typeof(expires_at_ms) = 'integer' AND expires_at_ms >= 0 AND expires_at_ms <= 9007199254740991))
);

INSERT INTO cg_revisions_f1_11_v2 (
  cognitive_revision_id, cognition_id, revision_no, statement, type,
  effective_scope, scope_project_id, scope_agent_registration_id,
  allowed_influence_json, temporal_validity, effective_from_ms, expires_at_ms,
  uncertainty, assertion, created_by_operation_id, created_at_ms,
  deleted_at_ms, delete_reason_code, scope_authorization_kind,
  scope_authorization_command_id
)
SELECT
  cognitive_revision_id, cognition_id, revision_no, statement, type,
  effective_scope, scope_project_id, scope_agent_registration_id,
  allowed_influence_json, 'STANDING', NULL, NULL,
  uncertainty, assertion, created_by_operation_id, created_at_ms,
  deleted_at_ms, delete_reason_code, scope_authorization_kind,
  scope_authorization_command_id
FROM cg_revisions;

DROP TABLE cg_revisions;
ALTER TABLE cg_revisions_f1_11_v2 RENAME TO cg_revisions;
CREATE INDEX cg_revisions_head ON cg_revisions (cognition_id, revision_no);
CREATE INDEX cg_revisions_scope_authorization_command
  ON cg_revisions (scope_authorization_command_id)
  WHERE scope_authorization_command_id IS NOT NULL;

CREATE TRIGGER app_read_models_cognition_revision_delete
AFTER UPDATE OF deleted_at_ms, delete_reason_code ON cg_revisions
BEGIN
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  VALUES ('hive', 'COGNITION', NEW.cognition_id, 'pending', NEW.created_at_ms);
END;

CREATE TRIGGER app_read_models_relation_insert
AFTER INSERT ON cg_semantic_relations
BEGIN
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  SELECT 'hive', 'COGNITION', cognition_id, 'pending', NEW.created_at_ms
  FROM cg_revisions WHERE cognitive_revision_id IN (NEW.revision_id, NEW.related_revision_id);
END;

CREATE TEMP TABLE migration_0034_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0034_integrity_guard (valid)
SELECT CASE WHEN
  (SELECT interpretation_count FROM migration_0034_expected_rows) = (SELECT COUNT(*) FROM cg_interpretations)
  AND (SELECT proposal_count FROM migration_0034_expected_rows) = (SELECT COUNT(*) FROM cg_proposals)
  AND (SELECT revision_count FROM migration_0034_expected_rows) = (SELECT COUNT(*) FROM cg_revisions)
  AND NOT EXISTS (
    SELECT 1 FROM cg_interpretations
    WHERE temporal_validity <> 'STANDING'
       OR effective_from_ms IS NOT NULL
       OR expires_at_ms IS NOT NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM cg_proposals
    WHERE temporal_validity <> 'STANDING'
       OR effective_from_ms IS NOT NULL
       OR expires_at_ms IS NOT NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM cg_revisions
    WHERE temporal_validity <> 'STANDING'
       OR effective_from_ms IS NOT NULL
       OR expires_at_ms IS NOT NULL
  )
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'app_read_models_cognition_revision_delete'
  )
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'app_read_models_relation_insert'
  )
  AND NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)
  THEN 1 ELSE 0 END;

DROP TABLE migration_0034_integrity_guard;
DROP TABLE migration_0034_expected_rows;
