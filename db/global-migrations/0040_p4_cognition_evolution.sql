-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P4-04: Cognition owns the exact operation and model-attempt facts used by Evolution.
-- Old operations/calls remain readable with NULL input bindings and unknown usage.
ALTER TABLE cg_operations ADD COLUMN policy_evaluation_id TEXT;
ALTER TABLE cg_operations ADD COLUMN policy_candidate_id TEXT;
ALTER TABLE cg_operations ADD COLUMN policy_validity_generation INTEGER CHECK (policy_validity_generation IS NULL OR policy_validity_generation >= 1);
ALTER TABLE cg_operations ADD COLUMN policy_payload_digest TEXT;
ALTER TABLE cg_operations ADD COLUMN guidance_asset_id TEXT;
ALTER TABLE cg_operations ADD COLUMN user_max_rounds INTEGER CHECK (user_max_rounds IS NULL OR user_max_rounds BETWEEN 1 AND 3);
ALTER TABLE cg_operations ADD COLUMN effective_max_rounds INTEGER CHECK (effective_max_rounds IS NULL OR effective_max_rounds BETWEEN 1 AND 3);
ALTER TABLE cg_operations ADD COLUMN model_preparation_json TEXT
  CHECK (model_preparation_json IS NULL OR (json_valid(model_preparation_json) AND length(CAST(model_preparation_json AS BLOB)) <= 16384));
ALTER TABLE cg_operations ADD COLUMN terminal_seq INTEGER CHECK (terminal_seq IS NULL OR terminal_seq >= 1);
WITH ordered AS (
  SELECT operation_id, ROW_NUMBER() OVER (ORDER BY terminal_at_ms, operation_id) AS seq
  FROM cg_operations WHERE terminal_at_ms IS NOT NULL
)
UPDATE cg_operations SET terminal_seq = (SELECT seq FROM ordered WHERE ordered.operation_id = cg_operations.operation_id)
WHERE terminal_at_ms IS NOT NULL;
CREATE TABLE cg_terminal_sequence (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_seq INTEGER NOT NULL CHECK (last_seq >= 0)
);
INSERT INTO cg_terminal_sequence SELECT 1, COALESCE(MAX(terminal_seq), 0) FROM cg_operations;
CREATE TRIGGER cg_terminal_seq_insert AFTER INSERT ON cg_operations
WHEN NEW.terminal_at_ms IS NOT NULL AND NEW.terminal_seq IS NULL
BEGIN
  UPDATE cg_terminal_sequence SET last_seq = last_seq + 1 WHERE id = 1;
  UPDATE cg_operations SET terminal_seq = (SELECT last_seq FROM cg_terminal_sequence WHERE id = 1)
  WHERE operation_id = NEW.operation_id;
END;
CREATE TRIGGER cg_terminal_seq_update AFTER UPDATE OF terminal_at_ms ON cg_operations
WHEN NEW.terminal_at_ms IS NOT NULL AND NEW.terminal_seq IS NULL
BEGIN
  UPDATE cg_terminal_sequence SET last_seq = last_seq + 1 WHERE id = 1;
  UPDATE cg_operations SET terminal_seq = (SELECT last_seq FROM cg_terminal_sequence WHERE id = 1)
  WHERE operation_id = NEW.operation_id;
END;
CREATE INDEX cg_operations_terminal_seq ON cg_operations (terminal_seq DESC)
  WHERE terminal_seq IS NOT NULL;
ALTER TABLE ev_observations ADD COLUMN cg_terminal_cursor INTEGER NOT NULL DEFAULT 0 CHECK (cg_terminal_cursor >= 0);
ALTER TABLE cg_explicit_commands ADD COLUMN use_for_evolution INTEGER NOT NULL DEFAULT 0
  CHECK (use_for_evolution IN (0, 1) AND (use_for_evolution = 0 OR command_kind = 'CORRECT'));

ALTER TABLE cg_model_calls ADD COLUMN input_binding_digest TEXT
  CHECK (input_binding_digest IS NULL OR (length(input_binding_digest) = 64 AND input_binding_digest NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE cg_model_calls ADD COLUMN attempt_limit INTEGER CHECK (attempt_limit IS NULL OR attempt_limit BETWEEN 1 AND 3);
ALTER TABLE cg_model_calls ADD COLUMN repair_limit INTEGER CHECK (repair_limit IS NULL OR repair_limit BETWEEN 0 AND 1);
ALTER TABLE cg_model_calls ADD COLUMN usage_completeness TEXT NOT NULL DEFAULT 'UNAVAILABLE'
  CHECK (usage_completeness IN ('COMPLETE', 'PARTIAL', 'UNAVAILABLE'));

-- model_call_id is allocated before the first send. It deliberately has no FK
-- to cg_model_calls: a crash can leave real sent attempts without a terminal call.
CREATE TABLE cg_model_attempt_facts (
  attempt_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id) ON DELETE CASCADE,
  model_call_id TEXT NOT NULL,
  round_no INTEGER NOT NULL CHECK (round_no BETWEEN 1 AND 3),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 3),
  state TEXT NOT NULL CHECK (state IN ('SENT', 'COMPLETED', 'FAILED', 'UNKNOWN')),
  profile_id TEXT NOT NULL,
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  destination_fingerprint TEXT NOT NULL,
  response_model_id TEXT CHECK (response_model_id IS NULL OR length(response_model_id) BETWEEN 1 AND 512),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  latency_ms REAL CHECK (latency_ms IS NULL OR latency_ms >= 0),
  error_code TEXT,
  sent_at_ms INTEGER NOT NULL,
  settled_at_ms INTEGER,
  UNIQUE (operation_id, round_no, ordinal),
  CHECK ((state = 'SENT' AND settled_at_ms IS NULL)
    OR (state IN ('COMPLETED', 'FAILED', 'UNKNOWN') AND settled_at_ms IS NOT NULL))
);
CREATE INDEX cg_model_attempt_facts_call ON cg_model_attempt_facts (model_call_id, ordinal);
CREATE INDEX cg_model_attempt_facts_unsettled ON cg_model_attempt_facts (operation_id) WHERE state = 'SENT';

-- Extend the existing EV candidate, evaluation and work owners for the two CG consumers.
PRAGMA legacy_alter_table = ON;
ALTER TABLE se_user_command_receipts RENAME TO se_user_command_receipts_v39;
CREATE TABLE se_user_command_receipts (
  accepted_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL UNIQUE,
  feedback_id TEXT,
  typed_kind TEXT NOT NULL CHECK (typed_kind IN ('PLAIN', 'TASK_OUTCOME_V1', 'PAIRED_COMPARISON_V1', 'ACCEPTABILITY_V1', 'NUDGE_FEEDBACK_V1', 'CONTROLLED_CONTEXT_INPUT', 'COGNITION_CORRECTION_V1')),
  source_id TEXT NOT NULL REFERENCES se_sources (source_id) ON DELETE CASCADE,
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id) ON DELETE CASCADE,
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id) ON DELETE CASCADE,
  command_fingerprint TEXT,
  created_at_ms INTEGER NOT NULL
);
INSERT INTO se_user_command_receipts (
  accepted_seq, command_id, feedback_id, typed_kind, source_id, source_revision_id,
  evidence_span_id, command_fingerprint, created_at_ms
)
SELECT accepted_seq, command_id, feedback_id, typed_kind, source_id, source_revision_id,
       evidence_span_id, command_fingerprint, created_at_ms
FROM se_user_command_receipts_v39;
DROP TABLE se_user_command_receipts_v39;
CREATE INDEX se_user_command_receipts_source ON se_user_command_receipts (source_id, accepted_seq);

ALTER TABLE ev_candidates RENAME TO ev_candidates_v39;
CREATE TABLE ev_candidates (
  candidate_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  parent_candidate_id TEXT REFERENCES ev_candidates (candidate_id),
  target TEXT NOT NULL CHECK (target IN ('CONTEXT_SELECTION_V1', 'COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1')),
  bundle_json TEXT NOT NULL CHECK (json_valid(bundle_json) AND length(CAST(bundle_json AS BLOB)) <= 8192),
  payload_digest TEXT NOT NULL,
  training_evaluation_id TEXT NOT NULL,
  prediction_json TEXT NOT NULL CHECK (json_valid(prediction_json)),
  rationale_code TEXT NOT NULL CHECK (length(rationale_code) <= 512),
  binding_json TEXT NOT NULL CHECK (json_valid(binding_json)),
  producer_version TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  proposal_expires_at_ms INTEGER NOT NULL CHECK (proposal_expires_at_ms > created_at_ms)
);
INSERT INTO ev_candidates SELECT * FROM ev_candidates_v39;
DROP TABLE ev_candidates_v39;
CREATE INDEX ev_candidates_target_created ON ev_candidates (target, created_at_ms DESC, candidate_id);

ALTER TABLE ev_evaluations RENAME TO ev_evaluations_v39;
CREATE TABLE ev_evaluations (
  evaluation_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  mode TEXT NOT NULL CHECK (mode IN ('OFFLINE', 'SHADOW')),
  intent TEXT NOT NULL CHECK (intent IN ('NEW_CANDIDATE', 'RENEW_ACTIVE', 'REQUALIFY_SUSPENDED')),
  target TEXT NOT NULL CHECK (target IN ('CONTEXT_SELECTION_V1', 'COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1')),
  candidate_id TEXT REFERENCES ev_candidates (candidate_id),
  baseline_candidate_id TEXT REFERENCES ev_candidates (candidate_id),
  state TEXT NOT NULL CHECK (state IN (
    'PROPOSING', 'NO_CANDIDATE', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT',
    'PASS', 'FAIL', 'INSUFFICIENT', 'INVALIDATED', 'CANCELLED'
  )),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  metric_version TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  validity_generation INTEGER NOT NULL DEFAULT 1 CHECK (validity_generation >= 1),
  valid_until_ms INTEGER NOT NULL,
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  activation_precondition_json TEXT NOT NULL CHECK (json_valid(activation_precondition_json)),
  execution_binding_json TEXT NOT NULL CHECK (json_valid(execution_binding_json)),
  input_validity_json TEXT NOT NULL CHECK (json_valid(input_validity_json)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK (candidate_id IS NOT NULL OR state IN ('PROPOSING', 'NO_CANDIDATE', 'INSUFFICIENT', 'INVALIDATED', 'CANCELLED'))
);
INSERT INTO ev_evaluations SELECT * FROM ev_evaluations_v39;
DROP TABLE ev_evaluations_v39;
CREATE UNIQUE INDEX ev_one_offline_evaluation ON ev_evaluations (programme_id)
  WHERE mode = 'OFFLINE' AND state IN ('PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT');
CREATE UNIQUE INDEX ev_one_live_shadow ON ev_evaluations (programme_id)
  WHERE mode = 'SHADOW' AND state IN ('QUEUED', 'RUNNING', 'AWAITING_JUDGMENT');
CREATE INDEX ev_evaluations_programme_created ON ev_evaluations (programme_id, created_at_ms DESC, evaluation_id);

ALTER TABLE ev_work RENAME TO ev_work_v39;
CREATE TABLE ev_work (
  work_id TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES ev_evaluations (evaluation_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('PROPOSAL', 'EVALUATION')),
  state TEXT NOT NULL CHECK (state IN ('PENDING', 'CLAIMED', 'COMPLETED', 'FAILED', 'CANCELLED')),
  next_due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  lease_until_ms INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at_ms INTEGER NOT NULL,
  next_step TEXT NOT NULL DEFAULT 'LOCAL'
    CHECK (next_step IN ('LOCAL', 'SELECT', 'RERANK_BASELINE', 'RERANK_CANDIDATE',
      'QA_BASELINE', 'QA_CANDIDATE', 'QUALIFY_CANDIDATE', 'SETTLE',
      'PROPOSAL', 'CG_BASELINE', 'CG_CANDIDATE', 'CG_SETTLE')),
  current_unit_ordinal INTEGER NOT NULL DEFAULT 0 CHECK (current_unit_ordinal BETWEEN 0 AND 100),
  wait_reason TEXT CHECK (wait_reason IS NULL OR wait_reason IN ('WAIT_NEXT_DAY', 'BUDGET_CONFIGURATION_REQUIRED', 'PERMISSION_REQUIRED')),
  qualification_progress_json TEXT
    CHECK (qualification_progress_json IS NULL OR (json_valid(qualification_progress_json) AND length(CAST(qualification_progress_json AS BLOB)) <= 4096)),
  cg_round_no INTEGER NOT NULL DEFAULT 1 CHECK (cg_round_no BETWEEN 1 AND 3),
  UNIQUE (evaluation_id, kind)
);
INSERT INTO ev_work SELECT *, 1 FROM ev_work_v39;
DROP TABLE ev_work_v39;
CREATE INDEX ev_work_due ON ev_work (kind, state, next_due_at_ms, work_id);

ALTER TABLE ev_model_attempts RENAME TO ev_model_attempts_v39;
CREATE TABLE ev_model_attempts (
  attempt_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES ev_work (work_id) ON DELETE CASCADE,
  unit_key TEXT NOT NULL,
  arm TEXT NOT NULL CHECK (arm IN ('BASELINE', 'CANDIDATE', 'SHARED', 'QUALIFICATION', 'PROPOSAL')),
  call_kind TEXT NOT NULL CHECK (call_kind IN ('QUERY_EMBEDDING', 'RERANK', 'EVIDENCE_QA', 'QA_QUALIFICATION', 'GUIDANCE_PROPOSAL', 'CG_INTERPRETATION')),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  profile_id TEXT NOT NULL REFERENCES uc_cognition_model_profiles (profile_id),
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  destination_fingerprint TEXT NOT NULL,
  budget_revision INTEGER NOT NULL CHECK (budget_revision >= 0),
  budget_day TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('RESERVED', 'SENT', 'COMPLETED', 'FAILED', 'UNKNOWN')),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  latency_ms REAL CHECK (latency_ms IS NULL OR latency_ms >= 0),
  error_code TEXT,
  reserved_at_ms INTEGER NOT NULL,
  sent_at_ms INTEGER,
  settled_at_ms INTEGER,
  round_no INTEGER NOT NULL DEFAULT 1 CHECK (round_no BETWEEN 1 AND 3),
  UNIQUE (work_id, unit_key, arm, call_kind, round_no, ordinal),
  CHECK ((state = 'RESERVED' AND sent_at_ms IS NULL AND settled_at_ms IS NULL)
    OR (state = 'SENT' AND sent_at_ms IS NOT NULL AND settled_at_ms IS NULL)
    OR (state IN ('COMPLETED', 'FAILED', 'UNKNOWN') AND settled_at_ms IS NOT NULL))
);
INSERT INTO ev_model_attempts SELECT *, 1 FROM ev_model_attempts_v39;
DROP TABLE ev_model_attempts_v39;
CREATE INDEX ev_model_attempts_work_state ON ev_model_attempts (work_id, state, attempt_id);

PRAGMA legacy_alter_table = OFF;

UPDATE sl_schema_metadata SET schema_version = 40
WHERE metadata_id = 1 AND schema_version = 39;
