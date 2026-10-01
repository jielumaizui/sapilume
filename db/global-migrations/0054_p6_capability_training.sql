-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P6-02A: first generated capability, explicit learning and internal training execution.
PRAGMA legacy_alter_table = ON;

ALTER TABLE ev_candidates RENAME TO ev_candidates_v53;

CREATE TABLE ev_candidates (
  candidate_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  parent_candidate_id TEXT REFERENCES ev_candidates (candidate_id),
  target TEXT NOT NULL CHECK (target IN ('CONTEXT_SELECTION_V1', 'COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1', 'SAPILUME_LLM_ROUTE_V1', 'IMPROVEMENT_NUDGE_V1', 'DECISION_SUPPORT_DELIVERY_V1', 'TASK_CAPABILITY_V1')),
  bundle_json TEXT NOT NULL CHECK (json_valid(bundle_json) AND length(CAST(bundle_json AS BLOB)) <= 8192),
  payload_digest TEXT NOT NULL,
  training_evaluation_id TEXT,
  learning_attempt_id TEXT REFERENCES ev_learning_attempts (learning_attempt_id),
  prediction_json TEXT NOT NULL CHECK (json_valid(prediction_json)),
  rationale_code TEXT NOT NULL CHECK (length(rationale_code) <= 512),
  binding_json TEXT NOT NULL CHECK (json_valid(binding_json)),
  producer_version TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  proposal_expires_at_ms INTEGER NOT NULL CHECK (proposal_expires_at_ms > created_at_ms),
  CHECK ((target = 'TASK_CAPABILITY_V1' AND training_evaluation_id IS NULL AND learning_attempt_id IS NOT NULL)
    OR (target != 'TASK_CAPABILITY_V1' AND training_evaluation_id IS NOT NULL AND learning_attempt_id IS NULL))
);

INSERT INTO ev_candidates (candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest, training_evaluation_id, prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms, learning_attempt_id)
SELECT candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest, training_evaluation_id, prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms, NULL FROM ev_candidates_v53;

DROP TABLE ev_candidates_v53;

CREATE INDEX ev_candidates_target_created ON ev_candidates (target, created_at_ms DESC, candidate_id);

ALTER TABLE ev_work RENAME TO ev_work_v53;

CREATE TABLE ev_work (
  work_id TEXT PRIMARY KEY,
  evaluation_id TEXT REFERENCES ev_evaluations (evaluation_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('PROPOSAL', 'EVALUATION', 'CAPABILITY_BUILD')),
  state TEXT NOT NULL CHECK (state IN ('PENDING', 'CLAIMED', 'COMPLETED', 'FAILED', 'CANCELLED')),
  next_due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  lease_until_ms INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at_ms INTEGER NOT NULL,
  next_step TEXT NOT NULL DEFAULT 'LOCAL'
    CHECK (next_step IN ('LOCAL', 'SELECT', 'RERANK_BASELINE', 'RERANK_CANDIDATE',
      'QA_BASELINE', 'QA_CANDIDATE', 'QUALIFY_CANDIDATE', 'SETTLE',
      'PROPOSAL', 'CG_BASELINE', 'CG_CANDIDATE', 'CG_SETTLE', 'CAPABILITY_BUILD')),
  current_unit_ordinal INTEGER NOT NULL DEFAULT 0 CHECK (current_unit_ordinal BETWEEN 0 AND 100),
  wait_reason TEXT CHECK (wait_reason IS NULL OR wait_reason IN ('WAIT_NEXT_DAY', 'BUDGET_CONFIGURATION_REQUIRED', 'PERMISSION_REQUIRED')),
  qualification_progress_json TEXT
    CHECK (qualification_progress_json IS NULL OR (json_valid(qualification_progress_json) AND length(CAST(qualification_progress_json AS BLOB)) <= 4096)),
  cg_round_no INTEGER NOT NULL DEFAULT 1 CHECK (cg_round_no BETWEEN 1 AND 3),
  learning_attempt_id TEXT REFERENCES ev_learning_attempts (learning_attempt_id) ON DELETE CASCADE,
  UNIQUE (evaluation_id, kind),
  CHECK ((kind = 'CAPABILITY_BUILD' AND evaluation_id IS NULL AND learning_attempt_id IS NOT NULL AND next_step = 'CAPABILITY_BUILD')
    OR (kind != 'CAPABILITY_BUILD' AND evaluation_id IS NOT NULL AND learning_attempt_id IS NULL))
);

INSERT INTO ev_work (work_id, evaluation_id, kind, state, next_due_at_ms, claim_token, lease_until_ms, attempts, created_at_ms, next_step, current_unit_ordinal, wait_reason, qualification_progress_json, cg_round_no, learning_attempt_id)
SELECT work_id, evaluation_id, kind, state, next_due_at_ms, claim_token, lease_until_ms, attempts, created_at_ms, next_step, current_unit_ordinal, wait_reason, qualification_progress_json, cg_round_no, NULL FROM ev_work_v53;

DROP TABLE ev_work_v53;

CREATE INDEX ev_work_due ON ev_work (kind, state, next_due_at_ms, work_id);

ALTER TABLE ev_model_attempts RENAME TO ev_model_attempts_v53;

CREATE TABLE ev_model_attempts (
  attempt_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES ev_work (work_id) ON DELETE CASCADE,
  unit_key TEXT NOT NULL,
  arm TEXT NOT NULL CHECK (arm IN ('BASELINE', 'CANDIDATE', 'SHARED', 'QUALIFICATION', 'PROPOSAL')),
  call_kind TEXT NOT NULL CHECK (call_kind IN ('QUERY_EMBEDDING', 'RERANK', 'EVIDENCE_QA', 'QA_QUALIFICATION', 'GUIDANCE_PROPOSAL', 'CG_INTERPRETATION', 'CG_CONSOLIDATION', 'CAPABILITY_BUILD')),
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

INSERT INTO ev_model_attempts (attempt_id, work_id, unit_key, arm, call_kind, ordinal, profile_id, profile_generation, destination_fingerprint, budget_revision, budget_day, state, input_tokens, output_tokens, latency_ms, error_code, reserved_at_ms, sent_at_ms, settled_at_ms, round_no)
SELECT attempt_id, work_id, unit_key, arm, call_kind, ordinal, profile_id, profile_generation, destination_fingerprint, budget_revision, budget_day, state, input_tokens, output_tokens, latency_ms, error_code, reserved_at_ms, sent_at_ms, settled_at_ms, round_no FROM ev_model_attempts_v53;

DROP TABLE ev_model_attempts_v53;

CREATE INDEX ev_model_attempts_work_state ON ev_model_attempts (work_id, state, attempt_id);

ALTER TABLE ac_executions RENAME TO ac_executions_v53;

CREATE TABLE ac_executions (
  execution_id TEXT PRIMARY KEY,
  invocation_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id),
  caller_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*'),
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('WORKSHOP', 'EV_TRAINING')),
  method_kind TEXT NOT NULL CHECK (method_kind IN ('BUILTIN_BASELINE', 'LEARNED')),
  method_version TEXT NOT NULL,
  method_digest TEXT NOT NULL CHECK (length(method_digest) = 64 AND method_digest NOT GLOB '*[^0-9a-f]*'),
  graph_json TEXT NOT NULL CHECK (json_valid(graph_json) AND json_type(graph_json) = 'array' AND length(CAST(graph_json AS BLOB)) <= 4096),
  budget_json TEXT NOT NULL CHECK (json_valid(budget_json) AND json_type(budget_json) = 'object' AND length(CAST(budget_json AS BLOB)) <= 4096),
  input_cut_json TEXT NOT NULL CHECK (json_valid(input_cut_json) AND length(CAST(input_cut_json AS BLOB)) <= 32768),
  input_cut_digest TEXT NOT NULL CHECK (length(input_cut_digest) = 64 AND input_cut_digest NOT GLOB '*[^0-9a-f]*'),
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  model_snapshot_json TEXT CHECK (model_snapshot_json IS NULL OR (json_valid(model_snapshot_json) AND length(CAST(model_snapshot_json AS BLOB)) <= 8192)),
  claim_token TEXT,
  lease_until_ms INTEGER,
  due_at_ms INTEGER NOT NULL,
  permission_id TEXT NOT NULL,
  permission_generation INTEGER NOT NULL CHECK (permission_generation >= 1),
  deletion_generation INTEGER NOT NULL CHECK (deletion_generation >= 0),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  state TEXT NOT NULL CHECK (state IN (
    'ACCEPTED', 'RUNNING', 'WAITING_OBSERVATION', 'SUCCEEDED', 'FAILED',
    'CANCELLED', 'INVALIDATED', 'INTERRUPTED_UNKNOWN'
  )),
  step_cursor INTEGER NOT NULL CHECK (step_cursor BETWEEN 1 AND 12),
  outcome_state TEXT NOT NULL CHECK (outcome_state IN ('SATISFIED', 'UNSATISFIED', 'UNKNOWN')),
  outcome_evidence_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  outcome_evidence_span_id TEXT REFERENCES se_evidence_spans (evidence_span_id),
  output_source_id TEXT REFERENCES se_sources (source_id),
  output_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  observation_request_ref TEXT,
  failure_code TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  terminal_at_ms INTEGER,
  purpose TEXT NOT NULL DEFAULT 'TASK' CHECK (purpose IN ('TASK','TRAIN')),
  capability_revision_id TEXT REFERENCES ev_capability_bodies (revision_id),
  training_permit_id TEXT REFERENCES ev_training_permits (permit_id) DEFERRABLE INITIALLY DEFERRED,
  output_artifact_ref TEXT REFERENCES ev_training_artifacts (artifact_id),
  CHECK ((claim_token IS NULL) = (lease_until_ms IS NULL)),
  UNIQUE (caller_key, request_id),
  CHECK ((output_source_id IS NULL) = (output_source_revision_id IS NULL)),
  CHECK ((state = 'WAITING_OBSERVATION') = (observation_request_ref IS NOT NULL)),
  CHECK ((state IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'INVALIDATED')) = (terminal_at_ms IS NOT NULL)),
  CHECK ((purpose = 'TASK' AND origin_kind = 'WORKSHOP' AND method_kind = 'BUILTIN_BASELINE' AND capability_revision_id IS NULL AND training_permit_id IS NULL AND output_artifact_ref IS NULL)
    OR (purpose = 'TRAIN' AND origin_kind = 'EV_TRAINING' AND method_kind = 'LEARNED' AND capability_revision_id IS NOT NULL AND training_permit_id IS NOT NULL
        AND output_source_id IS NULL AND observation_request_ref IS NULL AND outcome_state = 'UNKNOWN'))
);

INSERT INTO ac_executions (execution_id, invocation_id, user_id, problem_id, caller_key, request_id, payload_digest, origin_kind, method_kind, method_version, method_digest, graph_json, budget_json, input_cut_json, input_cut_digest, restore_epoch, model_snapshot_json, claim_token, lease_until_ms, due_at_ms, permission_id, permission_generation, deletion_generation, revision, state, step_cursor, outcome_state, outcome_evidence_source_revision_id, outcome_evidence_span_id, output_source_id, output_source_revision_id, observation_request_ref, failure_code, created_at_ms, updated_at_ms, terminal_at_ms, purpose, capability_revision_id, training_permit_id, output_artifact_ref)
SELECT execution_id, invocation_id, user_id, problem_id, caller_key, request_id, payload_digest, origin_kind, method_kind, method_version, method_digest, graph_json, budget_json, input_cut_json, input_cut_digest, restore_epoch, model_snapshot_json, claim_token, lease_until_ms, due_at_ms, permission_id, permission_generation, deletion_generation, revision, state, step_cursor, outcome_state, outcome_evidence_source_revision_id, outcome_evidence_span_id, output_source_id, output_source_revision_id, observation_request_ref, failure_code, created_at_ms, updated_at_ms, terminal_at_ms, 'TASK', NULL, NULL, NULL FROM ac_executions_v53;

DROP TABLE ac_executions_v53;

CREATE INDEX ac_executions_problem_created ON ac_executions (problem_id, created_at_ms DESC, execution_id);

CREATE INDEX ac_executions_due ON ac_executions (state, step_cursor, due_at_ms, execution_id);

CREATE INDEX ac_executions_output_source ON ac_executions (output_source_id, execution_id);

CREATE UNIQUE INDEX ac_one_open_problem ON ac_executions (problem_id) WHERE purpose = 'TASK' AND state IN ('ACCEPTED','RUNNING','WAITING_OBSERVATION','INTERRUPTED_UNKNOWN');

ALTER TABLE ac_execution_steps RENAME TO ac_execution_steps_v53;

CREATE TABLE ac_execution_steps (
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id) ON DELETE CASCADE,
  node_id INTEGER NOT NULL CHECK (node_id BETWEEN 1 AND 12),
  attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
  state TEXT NOT NULL CHECK (state IN (
    'READY', 'RESERVED', 'SENT', 'RESULT_COMMITTED', 'FAILED', 'SENT_RESULT_UNKNOWN', 'SKIPPED'
  )),
  input_digest TEXT CHECK (input_digest IS NULL OR (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*')),
  claim_token TEXT,
  effect_ref TEXT,
  result_ref TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (execution_id, node_id, attempt_no)
);

INSERT INTO ac_execution_steps (execution_id, node_id, attempt_no, state, input_digest, claim_token, effect_ref, result_ref, created_at_ms, updated_at_ms)
SELECT execution_id, node_id, attempt_no, state, input_digest, claim_token, effect_ref, result_ref, created_at_ms, updated_at_ms FROM ac_execution_steps_v53;

DROP TABLE ac_execution_steps_v53;

CREATE INDEX ac_execution_steps_effect ON ac_execution_steps (effect_ref, execution_id);

CREATE UNIQUE INDEX ev_work_learning_attempt ON ev_work (learning_attempt_id) WHERE learning_attempt_id IS NOT NULL;

CREATE TABLE ev_learning_attempts (
  learning_attempt_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id),
  caller_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64),
  input_cut_json TEXT NOT NULL CHECK (json_valid(input_cut_json) AND length(CAST(input_cut_json AS BLOB)) <= 32768),
  input_cut_digest TEXT NOT NULL CHECK (length(input_cut_digest) = 64),
  lineage_refs_json TEXT NOT NULL CHECK (json_valid(lineage_refs_json) AND length(CAST(lineage_refs_json AS BLOB)) <= 32768),
  model_snapshot_json TEXT NOT NULL CHECK (json_valid(model_snapshot_json) AND length(CAST(model_snapshot_json AS BLOB)) <= 8192),
  permission_id TEXT NOT NULL,
  permission_generation INTEGER NOT NULL CHECK (permission_generation >= 1),
  model_permission_id TEXT,
  model_permission_generation INTEGER,
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  candidate_id TEXT REFERENCES ev_candidates (candidate_id),
  execution_id TEXT UNIQUE REFERENCES ac_executions (execution_id),
  state TEXT NOT NULL CHECK (state IN ('BUILDING','TRAINING','PREVIEW_READY','REJECTED','FAILED','INVALIDATED','CANCELLED','INTERRUPTED_UNKNOWN')),
  reason_code TEXT CHECK (reason_code IS NULL OR length(reason_code) <= 64),
  explanation TEXT CHECK (explanation IS NULL OR length(explanation) <= 2401),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (user_id, caller_key, request_id),
  CHECK ((model_permission_id IS NULL) = (model_permission_generation IS NULL)),
  CHECK (execution_id IS NULL OR candidate_id IS NOT NULL)
);
CREATE INDEX ev_learning_attempts_state_created ON ev_learning_attempts (state, created_at_ms, learning_attempt_id);
CREATE INDEX ev_learning_attempts_problem ON ev_learning_attempts (problem_id, created_at_ms DESC, learning_attempt_id);
CREATE UNIQUE INDEX ev_one_open_learning_attempt ON ev_learning_attempts (user_id) WHERE state IN ('BUILDING','TRAINING','INTERRUPTED_UNKNOWN');

CREATE TABLE ev_learning_source_refs (
  learning_attempt_id TEXT NOT NULL REFERENCES ev_learning_attempts (learning_attempt_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id),
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 63),
  PRIMARY KEY (learning_attempt_id, ordinal),
  UNIQUE (learning_attempt_id, evidence_span_id)
);
CREATE INDEX ev_learning_source_refs_source ON ev_learning_source_refs (source_id, learning_attempt_id);

CREATE TABLE ev_capability_bodies (
  candidate_id TEXT PRIMARY KEY REFERENCES ev_candidates (candidate_id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  revision_id TEXT NOT NULL UNIQUE,
  parent_revision_id TEXT REFERENCES ev_capability_bodies (revision_id),
  role TEXT NOT NULL CHECK (role = 'TASK_METHOD'),
  manifest_json TEXT CHECK (manifest_json IS NULL OR (json_valid(manifest_json) AND length(CAST(manifest_json AS BLOB)) <= 270336)),
  manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
  content_state TEXT NOT NULL CHECK (content_state IN ('AVAILABLE','CLEARED')),
  created_at_ms INTEGER NOT NULL,
  CHECK ((content_state = 'AVAILABLE') = (manifest_json IS NOT NULL))
);
CREATE TRIGGER ev_capability_bodies_identity_immutable BEFORE UPDATE OF candidate_id, capability_id, revision_id, parent_revision_id, role, manifest_digest, created_at_ms ON ev_capability_bodies
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_REVISION_IMMUTABLE'); END;
CREATE TRIGGER ev_capability_bodies_content_immutable BEFORE UPDATE OF manifest_json, content_state ON ev_capability_bodies
WHEN NOT (OLD.content_state = 'AVAILABLE' AND NEW.content_state = 'CLEARED' AND NEW.manifest_json IS NULL)
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_REVISION_IMMUTABLE'); END;

CREATE TABLE ev_training_permits (
  permit_id TEXT PRIMARY KEY,
  learning_attempt_id TEXT NOT NULL UNIQUE REFERENCES ev_learning_attempts (learning_attempt_id),
  capability_revision_id TEXT NOT NULL REFERENCES ev_capability_bodies (revision_id),
  input_cut_digest TEXT NOT NULL CHECK (length(input_cut_digest) = 64),
  purpose TEXT NOT NULL CHECK (purpose = 'TRAIN'),
  execution_id TEXT NOT NULL UNIQUE REFERENCES ac_executions (execution_id) DEFERRABLE INITIALLY DEFERRED,
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  created_at_ms INTEGER NOT NULL
);
CREATE TRIGGER ev_training_permits_immutable BEFORE UPDATE ON ev_training_permits
BEGIN SELECT RAISE(ABORT, 'TRAINING_PERMIT_IMMUTABLE'); END;

CREATE TABLE ev_training_artifacts (
  artifact_id TEXT PRIMARY KEY,
  learning_attempt_id TEXT NOT NULL REFERENCES ev_learning_attempts (learning_attempt_id),
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id),
  node_id INTEGER NOT NULL CHECK (node_id BETWEEN 1 AND 12),
  step_attempt INTEGER NOT NULL CHECK (step_attempt BETWEEN 1 AND 2),
  input_digest TEXT NOT NULL CHECK (length(input_digest) = 64),
  output_json TEXT CHECK (output_json IS NULL OR (json_valid(output_json) AND length(CAST(output_json AS BLOB)) <= 1048576)),
  failure_code TEXT CHECK (failure_code IS NULL OR length(failure_code) <= 64),
  measurements_json TEXT NOT NULL CHECK (json_valid(measurements_json) AND length(CAST(measurements_json AS BLOB)) <= 8192),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (execution_id, node_id, step_attempt),
  CHECK ((output_json IS NULL) != (failure_code IS NULL))
);
CREATE INDEX ev_training_artifacts_attempt ON ev_training_artifacts (learning_attempt_id, node_id, step_attempt);
CREATE TRIGGER ac_training_result_owner BEFORE UPDATE OF output_artifact_ref ON ac_executions
WHEN NEW.output_artifact_ref IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM ev_training_artifacts WHERE artifact_id = NEW.output_artifact_ref AND execution_id = NEW.execution_id AND failure_code IS NULL
)
BEGIN SELECT RAISE(ABORT, 'TRAINING_RESULT_OWNER_INVALID'); END;

UPDATE sl_schema_metadata SET schema_version = 54 WHERE metadata_id = 1;
PRAGMA legacy_alter_table = OFF;
