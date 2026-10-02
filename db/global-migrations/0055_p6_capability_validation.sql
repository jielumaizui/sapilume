-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P6-02B: preserve legacy choices and extend the existing EV activation owner.
PRAGMA legacy_alter_table = ON;

CREATE TABLE uc_autonomy_upgrade_check (
  value_json TEXT NOT NULL CHECK (value_json IN ('0', '1'))
);
INSERT INTO uc_autonomy_upgrade_check
SELECT value_json FROM app_configuration_values WHERE key = 'evolution.enabled';
DROP TABLE uc_autonomy_upgrade_check;

INSERT INTO app_configuration_values (key, value_json, revision, updated_at_ms)
SELECT 'uc.autonomy.policy',
  CASE value_json WHEN '1' THEN '{"mode":"BOUNDED_AUTO","validatedUse":true}'
    ELSE '{"mode":"ARRANGE_ONLY","validatedUse":false}' END,
  revision, updated_at_ms
FROM app_configuration_values WHERE key = 'evolution.enabled';
DELETE FROM app_configuration_values WHERE key = 'evolution.enabled';

ALTER TABLE ev_evaluations RENAME TO ev_evaluations_v54;
CREATE TABLE ev_evaluations (
  evaluation_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  mode TEXT NOT NULL CHECK (mode IN ('OFFLINE', 'SHADOW')),
  intent TEXT NOT NULL CHECK (intent IN ('NEW_CANDIDATE', 'RENEW_ACTIVE', 'REQUALIFY_SUSPENDED')),
  target TEXT NOT NULL CHECK (target IN ('CONTEXT_SELECTION_V1', 'COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1', 'SAPILUME_LLM_ROUTE_V1', 'IMPROVEMENT_NUDGE_V1', 'DECISION_SUPPORT_DELIVERY_V1', 'TASK_CAPABILITY_V1')),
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
  retention_class TEXT NOT NULL DEFAULT 'MATERIALIZED' CHECK (retention_class IN ('MATERIALIZED', 'IDENTITY_ONLY')),
  CHECK (retention_class = 'MATERIALIZED' OR (state = 'INVALIDATED' AND candidate_id IS NULL)),
  CHECK (candidate_id IS NOT NULL OR state IN ('PROPOSING', 'NO_CANDIDATE', 'INSUFFICIENT', 'INVALIDATED', 'CANCELLED'))
);
INSERT INTO ev_evaluations SELECT *, 'MATERIALIZED' FROM ev_evaluations_v54;
DROP TABLE ev_evaluations_v54;
CREATE UNIQUE INDEX ev_one_offline_evaluation ON ev_evaluations (programme_id)
  WHERE mode = 'OFFLINE' AND state IN ('PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT');
CREATE UNIQUE INDEX ev_one_live_shadow ON ev_evaluations (programme_id)
  WHERE mode = 'SHADOW' AND state IN ('QUEUED', 'RUNNING', 'AWAITING_JUDGMENT');
CREATE INDEX ev_evaluations_programme_created ON ev_evaluations (programme_id, created_at_ms DESC, evaluation_id);


ALTER TABLE ev_policy_state RENAME TO ev_policy_state_v54;
CREATE TABLE ev_policy_state (
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id) ON DELETE CASCADE,
  slot_kind TEXT NOT NULL CHECK (slot_kind IN ('BEHAVIOR_POLICY', 'TASK_CAPABILITY')),
  slot_id TEXT NOT NULL CHECK (length(slot_id) BETWEEN 1 AND 128),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  state TEXT NOT NULL DEFAULT 'BASELINE' CHECK (state IN ('BASELINE', 'ACTIVE', 'SUSPENDED')),
  active_candidate_id TEXT REFERENCES ev_candidates (candidate_id),
  active_evaluation_id TEXT REFERENCES ev_evaluations (evaluation_id),
  active_approval_id TEXT,
  previous_candidate_id TEXT REFERENCES ev_candidates (candidate_id),
  previous_evaluation_id TEXT REFERENCES ev_evaluations (evaluation_id),
  previous_approval_id TEXT,
  owner_commit_refs_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(owner_commit_refs_json)),
  reason_code TEXT,
  last_safety_command_id TEXT,
  last_safety_fingerprint TEXT,
  last_safety_result_json TEXT CHECK (last_safety_result_json IS NULL OR json_valid(last_safety_result_json)),
  updated_at_ms INTEGER NOT NULL,
  active_authorization_id TEXT,
  previous_authorization_id TEXT,
  PRIMARY KEY (programme_id, slot_kind, slot_id),
  CHECK ((slot_kind = 'BEHAVIOR_POLICY' AND slot_id = 'default') OR slot_kind = 'TASK_CAPABILITY'),
  CHECK ((state = 'BASELINE' AND active_candidate_id IS NULL AND active_evaluation_id IS NULL
      AND active_approval_id IS NULL AND active_authorization_id IS NULL)
    OR (state IN ('ACTIVE', 'SUSPENDED') AND active_candidate_id IS NOT NULL
      AND active_evaluation_id IS NOT NULL AND (active_approval_id IS NOT NULL OR active_authorization_id IS NOT NULL)))
);
INSERT INTO ev_policy_state (
  programme_id, slot_kind, slot_id, revision, state, active_candidate_id, active_evaluation_id,
  active_approval_id, previous_candidate_id, previous_evaluation_id, previous_approval_id,
  owner_commit_refs_json, reason_code, last_safety_command_id, last_safety_fingerprint,
  last_safety_result_json, updated_at_ms, active_authorization_id, previous_authorization_id
)
SELECT programme_id, 'BEHAVIOR_POLICY', 'default', revision, state, active_candidate_id, active_evaluation_id,
  active_approval_id, previous_candidate_id, previous_evaluation_id, previous_approval_id,
  owner_commit_refs_json, reason_code, last_safety_command_id, last_safety_fingerprint,
  last_safety_result_json, updated_at_ms, active_authorization_id, previous_authorization_id
FROM ev_policy_state_v54;
DROP TABLE ev_policy_state_v54;
CREATE INDEX ev_policy_active_evaluation ON ev_policy_state (active_evaluation_id, programme_id, slot_kind, slot_id);
CREATE INDEX ev_policy_previous_evaluation ON ev_policy_state (previous_evaluation_id, programme_id, slot_kind, slot_id);
CREATE UNIQUE INDEX ev_task_capability_primary_class ON ev_policy_state
  (programme_id, json_extract(owner_commit_refs_json,'$.problemClass'))
  WHERE slot_kind = 'TASK_CAPABILITY' AND state = 'ACTIVE';

ALTER TABLE cg_problem_threads ADD COLUMN change_seq INTEGER NOT NULL DEFAULT 0 CHECK (change_seq >= 0);
ALTER TABLE cg_problem_episodes ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1);
WITH ordered AS (SELECT problem_id, ROW_NUMBER() OVER (ORDER BY created_at_ms, problem_id) AS seq FROM cg_problem_threads)
UPDATE cg_problem_threads SET change_seq = (SELECT seq FROM ordered WHERE ordered.problem_id = cg_problem_threads.problem_id);
CREATE INDEX cg_problem_revision_scan ON cg_problem_threads (user_id, change_seq, problem_id);
CREATE INDEX cg_problem_change_highwater ON cg_problem_threads (change_seq);
ALTER TABLE ev_programme ADD COLUMN capability_problem_seq INTEGER NOT NULL DEFAULT 0 CHECK (capability_problem_seq >= 0);
ALTER TABLE ev_programme ADD COLUMN capability_problem_id TEXT NOT NULL DEFAULT '';
ALTER TABLE ev_programme ADD COLUMN capability_action_seq INTEGER NOT NULL DEFAULT 0 CHECK (capability_action_seq >= 0);
ALTER TABLE ev_programme ADD COLUMN capability_action_id TEXT NOT NULL DEFAULT '';

CREATE TABLE ev_capability_gaps (
  gap_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  problem_class TEXT NOT NULL CHECK (problem_class = 'CHANGE_EXPLANATION_V1'),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  candidate_count INTEGER NOT NULL CHECK (candidate_count BETWEEN 0 AND 3),
  state TEXT NOT NULL CHECK (state IN ('DIAGNOSING','READY','BLOCKED','EXHAUSTED','INVALIDATED')),
  diagnosis_json TEXT CHECK (diagnosis_json IS NULL OR (json_valid(diagnosis_json) AND length(CAST(diagnosis_json AS BLOB)) <= 32768)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX ev_capability_gap_programme ON ev_capability_gaps (programme_id, state, gap_id);
CREATE TABLE ev_capability_gap_sources (
  gap_id TEXT NOT NULL REFERENCES ev_capability_gaps (gap_id) ON DELETE CASCADE,
  source_hash TEXT NOT NULL CHECK (length(source_hash) = 64),
  PRIMARY KEY (gap_id, source_hash)
);
CREATE INDEX ev_capability_gap_source_reverse ON ev_capability_gap_sources (source_hash, gap_id);

ALTER TABLE ev_learning_attempts ADD COLUMN gap_id TEXT REFERENCES ev_capability_gaps (gap_id);
ALTER TABLE ev_learning_attempts ADD COLUMN evaluation_id TEXT REFERENCES ev_evaluations (evaluation_id);
ALTER TABLE ev_learning_attempts ADD COLUMN root_learning_attempt_id TEXT REFERENCES ev_learning_attempts (learning_attempt_id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE ev_learning_attempts ADD COLUMN authorization_operation_id TEXT;
ALTER TABLE ev_learning_attempts ADD COLUMN retry_of_learning_attempt_id TEXT REFERENCES ev_learning_attempts (learning_attempt_id);
ALTER TABLE ev_learning_attempts ADD COLUMN gap_generation INTEGER NOT NULL DEFAULT 1 CHECK (gap_generation >= 1);
UPDATE ev_learning_attempts SET root_learning_attempt_id = learning_attempt_id, authorization_operation_id = learning_attempt_id;
CREATE INDEX ev_learning_root ON ev_learning_attempts (root_learning_attempt_id, gap_generation, created_at_ms);
CREATE UNIQUE INDEX ev_learning_single_successor ON ev_learning_attempts (retry_of_learning_attempt_id) WHERE retry_of_learning_attempt_id IS NOT NULL;
CREATE TRIGGER ev_learning_root_required BEFORE INSERT ON ev_learning_attempts
WHEN NEW.root_learning_attempt_id IS NULL OR NEW.authorization_operation_id IS NULL
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_LEARNING_ROOT_REQUIRED'); END;
CREATE TRIGGER ev_learning_root_immutable BEFORE UPDATE OF root_learning_attempt_id, authorization_operation_id, retry_of_learning_attempt_id, gap_generation ON ev_learning_attempts
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_LEARNING_ROOT_IMMUTABLE'); END;

CREATE TABLE ev_capability_protocols (
  evaluation_id TEXT PRIMARY KEY REFERENCES ev_evaluations (evaluation_id),
  gap_id TEXT NOT NULL REFERENCES ev_capability_gaps (gap_id),
  gap_generation INTEGER NOT NULL CHECK (gap_generation >= 1),
  candidate_ordinal INTEGER NOT NULL CHECK (candidate_ordinal BETWEEN 1 AND 3),
  protocol_json TEXT CHECK (protocol_json IS NULL OR (json_valid(protocol_json) AND length(CAST(protocol_json AS BLOB)) <= 16384)),
  protocol_digest TEXT NOT NULL CHECK (length(protocol_digest) = 64),
  content_state TEXT NOT NULL CHECK (content_state IN ('AVAILABLE', 'CLEARED')),
  CHECK ((content_state = 'AVAILABLE') = (protocol_json IS NOT NULL)),
  UNIQUE (gap_id, gap_generation, candidate_ordinal)
);
CREATE TRIGGER ev_capability_protocol_immutable BEFORE UPDATE OF protocol_json, protocol_digest ON ev_capability_protocols
WHEN NEW.protocol_digest != OLD.protocol_digest OR (NEW.protocol_json IS NOT NULL AND NEW.protocol_json != OLD.protocol_json)
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_PROTOCOL_IMMUTABLE'); END;

CREATE TABLE ev_capability_cases (
  case_id TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES ev_capability_protocols (evaluation_id),
  dataset_id TEXT NOT NULL CHECK (length(dataset_id) BETWEEN 1 AND 128),
  root_group_id TEXT NOT NULL CHECK (length(root_group_id) BETWEEN 1 AND 128),
  root_lineage_hashes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(root_lineage_hashes_json) AND json_type(root_lineage_hashes_json) = 'array' AND length(CAST(root_lineage_hashes_json AS BLOB)) <= 8192),
  family TEXT NOT NULL CHECK (family IN ('TIME_ALIGNMENT', 'UNIT_CONVERSION', 'GROUP_MIXTURE', 'INCOMPARABLE')),
  condition_key TEXT NOT NULL CHECK (length(condition_key) BETWEEN 1 AND 128),
  split TEXT NOT NULL CHECK (split IN ('TRAINING', 'VERIFICATION', 'CONFIRMATION')),
  input_kind TEXT NOT NULL CHECK (input_kind IN ('SYNTHETIC_PAYLOAD', 'SOURCE_EVIDENCE_REF')),
  input_json TEXT CHECK (input_json IS NULL OR (json_valid(input_json) AND length(CAST(input_json AS BLOB)) <= 1048576)),
  input_refs_json TEXT CHECK (input_refs_json IS NULL OR (json_valid(input_refs_json) AND length(CAST(input_refs_json AS BLOB)) <= 8192)),
  lineage_refs_json TEXT CHECK (lineage_refs_json IS NULL OR (json_valid(lineage_refs_json) AND length(CAST(lineage_refs_json AS BLOB)) <= 16384)),
  cut_at_ms INTEGER CHECK (cut_at_ms IS NULL OR cut_at_ms >= 0),
  oracle_json TEXT CHECK (oracle_json IS NULL OR (json_valid(oracle_json) AND length(CAST(oracle_json AS BLOB)) <= 16384)),
  oracle_digest TEXT CHECK (oracle_digest IS NULL OR length(oracle_digest) = 64),
  label_ref_json TEXT CHECK (label_ref_json IS NULL OR (json_valid(label_ref_json) AND length(CAST(label_ref_json AS BLOB)) <= 2048)),
  content_state TEXT NOT NULL CHECK (content_state IN ('AVAILABLE', 'CLEARED')),
  consumption_state TEXT NOT NULL DEFAULT 'UNSEEN' CHECK (consumption_state IN ('UNSEEN', 'CONSUMED')),
  first_consumed_at_ms INTEGER,
  CHECK ((consumption_state = 'CONSUMED') = (first_consumed_at_ms IS NOT NULL)),
  CHECK ((content_state = 'CLEARED' AND input_json IS NULL AND input_refs_json IS NULL AND lineage_refs_json IS NULL
      AND oracle_json IS NULL AND label_ref_json IS NULL AND cut_at_ms IS NULL)
    OR (content_state = 'AVAILABLE' AND input_kind = 'SYNTHETIC_PAYLOAD' AND input_json IS NOT NULL AND oracle_json IS NOT NULL
      AND oracle_digest IS NOT NULL AND input_refs_json IS NULL AND lineage_refs_json IS NULL AND label_ref_json IS NULL AND cut_at_ms IS NULL)
    OR (content_state = 'AVAILABLE' AND input_kind = 'SOURCE_EVIDENCE_REF' AND input_json IS NULL AND oracle_json IS NULL
      AND oracle_digest IS NULL AND input_refs_json IS NOT NULL AND lineage_refs_json IS NOT NULL AND label_ref_json IS NOT NULL AND cut_at_ms IS NOT NULL))
);
CREATE INDEX ev_capability_case_protocol_split ON ev_capability_cases (evaluation_id, split, case_id);
CREATE INDEX ev_capability_case_group ON ev_capability_cases (dataset_id, root_group_id, split);
CREATE UNIQUE INDEX ev_capability_hidden_group ON ev_capability_cases (dataset_id, root_group_id) WHERE split != 'TRAINING';
CREATE TRIGGER ev_capability_case_seen_group BEFORE INSERT ON ev_capability_cases
WHEN EXISTS (SELECT 1 FROM ev_capability_cases AS prior WHERE prior.dataset_id = NEW.dataset_id AND prior.root_group_id = NEW.root_group_id
  AND (prior.split != 'TRAINING' OR NEW.split != 'TRAINING')) OR EXISTS (
    SELECT 1 FROM ev_capability_cases AS prior, json_each(prior.root_lineage_hashes_json) AS old_root,
      json_each(NEW.root_lineage_hashes_json) AS new_root
    WHERE old_root.value = new_root.value AND (prior.split != 'TRAINING' OR NEW.split != 'TRAINING'))
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_CASE_GROUP_ALREADY_SEEN'); END;
CREATE TRIGGER ev_capability_case_identity_immutable BEFORE UPDATE OF evaluation_id, dataset_id, root_group_id, root_lineage_hashes_json, split, input_kind ON ev_capability_cases
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_CASE_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER ev_capability_case_consumption_monotonic BEFORE UPDATE OF consumption_state, first_consumed_at_ms ON ev_capability_cases
WHEN OLD.consumption_state = 'CONSUMED' AND (NEW.consumption_state != 'CONSUMED' OR NEW.first_consumed_at_ms != OLD.first_consumed_at_ms)
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_CASE_CONSUMPTION_IMMUTABLE'); END;
CREATE TRIGGER ev_capability_case_content_immutable BEFORE UPDATE OF input_json, input_refs_json, lineage_refs_json, cut_at_ms, oracle_json, oracle_digest, label_ref_json ON ev_capability_cases
WHEN (NEW.input_json IS NOT NULL AND NEW.input_json IS NOT OLD.input_json)
  OR (NEW.input_refs_json IS NOT NULL AND NEW.input_refs_json IS NOT OLD.input_refs_json)
  OR (NEW.lineage_refs_json IS NOT NULL AND NEW.lineage_refs_json IS NOT OLD.lineage_refs_json)
  OR (NEW.cut_at_ms IS NOT NULL AND NEW.cut_at_ms IS NOT OLD.cut_at_ms)
  OR (NEW.oracle_json IS NOT NULL AND NEW.oracle_json IS NOT OLD.oracle_json)
  OR (NEW.oracle_digest IS NOT NULL AND NEW.oracle_digest IS NOT OLD.oracle_digest)
  OR (NEW.label_ref_json IS NOT NULL AND NEW.label_ref_json IS NOT OLD.label_ref_json)
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_CASE_CONTENT_IMMUTABLE'); END;

CREATE TABLE ev_capability_trial_results (
  trial_id TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES ev_capability_protocols (evaluation_id),
  case_id TEXT NOT NULL REFERENCES ev_capability_cases (case_id),
  arm TEXT NOT NULL CHECK (arm IN ('A', 'B', 'C', 'ABLATION')),
  repeat_index INTEGER NOT NULL CHECK (repeat_index BETWEEN 0 AND 2),
  permit_id TEXT NOT NULL UNIQUE,
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  execution_id TEXT UNIQUE REFERENCES ac_executions (execution_id),
  method_revision_id TEXT REFERENCES ev_capability_bodies (revision_id),
  temporary_method_json TEXT CHECK (temporary_method_json IS NULL OR (json_valid(temporary_method_json) AND length(CAST(temporary_method_json AS BLOB)) <= 262144)),
  model_snapshot_json TEXT NOT NULL CHECK (json_valid(model_snapshot_json) AND length(CAST(model_snapshot_json AS BLOB)) <= 4096),
  result_json TEXT CHECK (result_json IS NULL OR (json_valid(result_json) AND length(CAST(result_json AS BLOB)) <= 1048576)),
  score_json TEXT CHECK (score_json IS NULL OR (json_valid(score_json) AND length(CAST(score_json AS BLOB)) <= 4096)),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (evaluation_id, case_id, arm, repeat_index)
);
CREATE INDEX ev_capability_trial_protocol ON ev_capability_trial_results (evaluation_id, case_id, arm, repeat_index);
CREATE TRIGGER ev_capability_trial_case_scope BEFORE INSERT ON ev_capability_trial_results
WHEN NOT EXISTS (SELECT 1 FROM ev_capability_cases WHERE case_id = NEW.case_id AND evaluation_id = NEW.evaluation_id)
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_TRIAL_CASE_SCOPE_INVALID'); END;

CREATE TRIGGER ev_capability_trial_identity_immutable BEFORE UPDATE OF
  trial_id, evaluation_id, case_id, arm, repeat_index, permit_id, restore_epoch, method_revision_id, model_snapshot_json, created_at_ms
  ON ev_capability_trial_results
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_TRIAL_IDENTITY_IMMUTABLE'); END;
CREATE TRIGGER ev_capability_trial_execution_immutable BEFORE UPDATE OF execution_id ON ev_capability_trial_results
WHEN OLD.execution_id IS NOT NULL OR NEW.execution_id IS NULL
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_TRIAL_EXECUTION_IMMUTABLE'); END;

CREATE TRIGGER ev_capability_trial_method_immutable BEFORE UPDATE OF temporary_method_json ON ev_capability_trial_results
WHEN NEW.temporary_method_json IS NOT NULL AND (OLD.temporary_method_json IS NOT NULL OR NEW.arm <> 'B')
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_TEMPORARY_METHOD_IMMUTABLE'); END;
CREATE TRIGGER ev_capability_trial_settlement_immutable BEFORE UPDATE OF result_json, score_json ON ev_capability_trial_results
WHEN (NEW.result_json IS NOT NULL AND ((OLD.result_json IS NOT NULL AND NEW.result_json <> OLD.result_json)
    OR NOT EXISTS (SELECT 1 FROM ev_capability_protocols WHERE evaluation_id = NEW.evaluation_id AND content_state = 'AVAILABLE')))
  OR (NEW.score_json IS NOT NULL AND ((OLD.score_json IS NOT NULL AND NEW.score_json <> OLD.score_json)
    OR NOT EXISTS (SELECT 1 FROM ev_capability_protocols WHERE evaluation_id = NEW.evaluation_id AND content_state = 'AVAILABLE')))
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_TRIAL_SETTLEMENT_IMMUTABLE'); END;

ALTER TABLE ac_executions RENAME TO ac_executions_v54;
CREATE TABLE ac_executions (
  execution_id TEXT PRIMARY KEY,
  invocation_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id),
  caller_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*'),
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('WORKSHOP', 'EV_TRAINING', 'EV_EVALUATION')),
  method_kind TEXT NOT NULL CHECK (method_kind IN ('BUILTIN_BASELINE', 'LEARNED', 'TEMPORARY')),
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
  step_cursor INTEGER NOT NULL CHECK (step_cursor BETWEEN 0 AND 156),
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
  purpose TEXT NOT NULL DEFAULT 'TASK' CHECK (purpose IN ('TASK','TRAIN','EVALUATE')),
  capability_revision_id TEXT REFERENCES ev_capability_bodies (revision_id),
  training_permit_id TEXT REFERENCES ev_training_permits (permit_id) DEFERRABLE INITIALLY DEFERRED,
  output_artifact_ref TEXT,
  experiment_permit_id TEXT REFERENCES ev_capability_trial_results (permit_id) DEFERRABLE INITIALLY DEFERRED,
  CHECK ((claim_token IS NULL) = (lease_until_ms IS NULL)),
  UNIQUE (caller_key, request_id),
  CHECK ((output_source_id IS NULL) = (output_source_revision_id IS NULL)),
  CHECK ((state = 'WAITING_OBSERVATION') = (observation_request_ref IS NOT NULL)),
  CHECK ((state IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'INVALIDATED')) = (terminal_at_ms IS NOT NULL)),
  CHECK ((purpose = 'TASK' AND origin_kind = 'WORKSHOP' AND training_permit_id IS NULL AND experiment_permit_id IS NULL AND output_artifact_ref IS NULL
      AND ((method_kind = 'BUILTIN_BASELINE' AND capability_revision_id IS NULL) OR (method_kind = 'LEARNED' AND capability_revision_id IS NOT NULL)))
    OR (purpose = 'TRAIN' AND origin_kind = 'EV_TRAINING' AND method_kind = 'LEARNED' AND capability_revision_id IS NOT NULL
      AND ((training_permit_id IS NOT NULL AND experiment_permit_id IS NULL) OR (training_permit_id IS NULL AND experiment_permit_id IS NOT NULL))
        AND output_source_id IS NULL AND observation_request_ref IS NULL AND outcome_state = 'UNKNOWN')
    OR (purpose = 'EVALUATE' AND origin_kind = 'EV_EVALUATION' AND training_permit_id IS NULL AND experiment_permit_id IS NOT NULL
      AND output_source_id IS NULL AND observation_request_ref IS NULL AND outcome_state = 'UNKNOWN'
      AND ((method_kind IN ('BUILTIN_BASELINE','TEMPORARY') AND capability_revision_id IS NULL) OR (method_kind = 'LEARNED' AND capability_revision_id IS NOT NULL))))
);

INSERT INTO ac_executions (execution_id, invocation_id, user_id, problem_id, caller_key, request_id, payload_digest, origin_kind, method_kind, method_version, method_digest, graph_json, budget_json, input_cut_json, input_cut_digest, restore_epoch, model_snapshot_json, claim_token, lease_until_ms, due_at_ms, permission_id, permission_generation, deletion_generation, revision, state, step_cursor, outcome_state, outcome_evidence_source_revision_id, outcome_evidence_span_id, output_source_id, output_source_revision_id, observation_request_ref, failure_code, created_at_ms, updated_at_ms, terminal_at_ms, purpose, capability_revision_id, training_permit_id, output_artifact_ref, experiment_permit_id)
SELECT execution_id, invocation_id, user_id, problem_id, caller_key, request_id, payload_digest, origin_kind, method_kind, method_version, method_digest, graph_json, budget_json, input_cut_json, input_cut_digest, restore_epoch, model_snapshot_json, claim_token, lease_until_ms, due_at_ms, permission_id, permission_generation, deletion_generation, revision, state, step_cursor, outcome_state, outcome_evidence_source_revision_id, outcome_evidence_span_id, output_source_id, output_source_revision_id, observation_request_ref, failure_code, created_at_ms, updated_at_ms, terminal_at_ms, purpose, capability_revision_id, training_permit_id, output_artifact_ref, NULL FROM ac_executions_v54;
DROP TABLE ac_executions_v54;
ALTER TABLE ac_executions ADD COLUMN change_seq INTEGER NOT NULL DEFAULT 0 CHECK (change_seq >= 0);
WITH ordered AS (SELECT execution_id, ROW_NUMBER() OVER (ORDER BY created_at_ms, execution_id) AS seq FROM ac_executions)
UPDATE ac_executions SET change_seq = (SELECT seq FROM ordered WHERE ordered.execution_id = ac_executions.execution_id);
CREATE INDEX ac_execution_revision_scan ON ac_executions (user_id, purpose, change_seq, execution_id);
CREATE INDEX ac_execution_change_highwater ON ac_executions (change_seq);

CREATE INDEX ac_executions_problem_created ON ac_executions (problem_id, created_at_ms DESC, execution_id);
CREATE INDEX ac_executions_due ON ac_executions (state, step_cursor, due_at_ms, execution_id);
CREATE INDEX ac_executions_output_source ON ac_executions (output_source_id, execution_id);
CREATE UNIQUE INDEX ac_one_open_problem ON ac_executions (problem_id) WHERE purpose = 'TASK' AND state IN ('ACCEPTED','RUNNING','WAITING_OBSERVATION','INTERRUPTED_UNKNOWN');
CREATE UNIQUE INDEX ac_experiment_permit ON ac_executions (experiment_permit_id) WHERE experiment_permit_id IS NOT NULL;
ALTER TABLE ac_execution_steps RENAME TO ac_execution_steps_v54;
CREATE TABLE ac_execution_steps (
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id) ON DELETE CASCADE,
  node_id INTEGER NOT NULL CHECK (node_id BETWEEN 0 AND 156),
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

INSERT INTO ac_execution_steps SELECT * FROM ac_execution_steps_v54;
DROP TABLE ac_execution_steps_v54;
CREATE INDEX ac_execution_steps_effect ON ac_execution_steps (effect_ref, execution_id);
ALTER TABLE ev_model_attempts RENAME TO ev_model_attempts_v54;
CREATE TABLE ev_model_attempts (
  attempt_id TEXT PRIMARY KEY,
  work_id TEXT REFERENCES ev_work (work_id) ON DELETE CASCADE,
  action_execution_id TEXT REFERENCES ac_executions (execution_id),
  unit_key TEXT NOT NULL,
  arm TEXT NOT NULL CHECK (arm IN ('BASELINE', 'CANDIDATE', 'SHARED', 'QUALIFICATION', 'PROPOSAL')),
  call_kind TEXT NOT NULL CHECK (call_kind IN ('QUERY_EMBEDDING', 'RERANK', 'EVIDENCE_QA', 'QA_QUALIFICATION', 'GUIDANCE_PROPOSAL', 'CG_INTERPRETATION', 'CG_CONSOLIDATION', 'CAPABILITY_BUILD', 'PROBLEM_ANALYSIS')),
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
  CHECK ((work_id IS NULL) != (action_execution_id IS NULL)),
  UNIQUE (action_execution_id, unit_key, arm, call_kind, round_no, ordinal),
  UNIQUE (work_id, unit_key, arm, call_kind, round_no, ordinal),
  CHECK ((state = 'RESERVED' AND sent_at_ms IS NULL AND settled_at_ms IS NULL)
    OR (state = 'SENT' AND sent_at_ms IS NOT NULL AND settled_at_ms IS NULL)
    OR (state IN ('COMPLETED', 'FAILED', 'UNKNOWN') AND settled_at_ms IS NOT NULL))
);

INSERT INTO ev_model_attempts (attempt_id, work_id, unit_key, arm, call_kind, ordinal, profile_id, profile_generation, destination_fingerprint, budget_revision, budget_day, state, input_tokens, output_tokens, latency_ms, error_code, reserved_at_ms, sent_at_ms, settled_at_ms, round_no) SELECT attempt_id, work_id, unit_key, arm, call_kind, ordinal, profile_id, profile_generation, destination_fingerprint, budget_revision, budget_day, state, input_tokens, output_tokens, latency_ms, error_code, reserved_at_ms, sent_at_ms, settled_at_ms, round_no FROM ev_model_attempts_v54;
DROP TABLE ev_model_attempts_v54;
CREATE INDEX ev_model_attempts_work_state ON ev_model_attempts (work_id, state, attempt_id);
CREATE INDEX ev_model_attempts_action_state ON ev_model_attempts (action_execution_id, state, attempt_id);

CREATE TABLE ev_capability_trial_artifacts (
  artifact_id TEXT PRIMARY KEY,
  trial_id TEXT NOT NULL REFERENCES ev_capability_trial_results (trial_id),
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id),
  node_id INTEGER NOT NULL CHECK (node_id BETWEEN 0 AND 156),
  step_attempt INTEGER NOT NULL CHECK (step_attempt BETWEEN 1 AND 2),
  input_digest TEXT NOT NULL CHECK (length(input_digest) = 64),
  output_json TEXT CHECK (output_json IS NULL OR (json_valid(output_json) AND length(CAST(output_json AS BLOB)) <= 1048576)),
  failure_code TEXT CHECK (failure_code IS NULL OR length(failure_code) <= 64),
  measurements_json TEXT NOT NULL CHECK (json_valid(measurements_json) AND length(CAST(measurements_json AS BLOB)) <= 8192),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (execution_id, node_id, step_attempt),
  CHECK ((output_json IS NULL) != (failure_code IS NULL))
);
CREATE INDEX ev_capability_trial_artifacts_trial ON ev_capability_trial_artifacts (trial_id, node_id, step_attempt);
CREATE TRIGGER ac_experimental_result_owner BEFORE UPDATE OF output_artifact_ref ON ac_executions
WHEN NEW.output_artifact_ref IS NOT NULL AND NOT (
  (NEW.purpose = 'TRAIN' AND NEW.training_permit_id IS NOT NULL AND EXISTS (SELECT 1 FROM ev_training_artifacts WHERE artifact_id = NEW.output_artifact_ref AND execution_id = NEW.execution_id AND failure_code IS NULL))
  OR (NEW.experiment_permit_id IS NOT NULL AND NEW.purpose IN ('TRAIN','EVALUATE') AND EXISTS (SELECT 1 FROM ev_capability_trial_artifacts WHERE artifact_id = NEW.output_artifact_ref AND execution_id = NEW.execution_id AND failure_code IS NULL))
)
BEGIN SELECT RAISE(ABORT, 'EXPERIMENTAL_RESULT_OWNER_INVALID'); END;

ALTER TABLE ev_training_artifacts RENAME TO ev_training_artifacts_v54;
CREATE TABLE ev_training_artifacts (
  artifact_id TEXT PRIMARY KEY,
  learning_attempt_id TEXT NOT NULL REFERENCES ev_learning_attempts (learning_attempt_id),
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id),
  node_id INTEGER NOT NULL CHECK (node_id BETWEEN 1 AND 156),
  step_attempt INTEGER NOT NULL CHECK (step_attempt BETWEEN 1 AND 2),
  input_digest TEXT NOT NULL CHECK (length(input_digest) = 64),
  output_json TEXT CHECK (output_json IS NULL OR (json_valid(output_json) AND length(CAST(output_json AS BLOB)) <= 1048576)),
  failure_code TEXT CHECK (failure_code IS NULL OR length(failure_code) <= 64),
  measurements_json TEXT NOT NULL CHECK (json_valid(measurements_json) AND length(CAST(measurements_json AS BLOB)) <= 8192),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (execution_id, node_id, step_attempt),
  CHECK ((output_json IS NULL) != (failure_code IS NULL))
);
INSERT INTO ev_training_artifacts SELECT * FROM ev_training_artifacts_v54;
DROP TABLE ev_training_artifacts_v54;
CREATE INDEX ev_training_artifacts_attempt ON ev_training_artifacts (learning_attempt_id, node_id, step_attempt);

PRAGMA legacy_alter_table = OFF;
UPDATE sl_schema_metadata SET schema_version = 55 WHERE metadata_id = 1;

ALTER TABLE ac_execution_steps ADD COLUMN result_json TEXT CHECK (result_json IS NULL OR
  (json_valid(result_json) AND length(CAST(result_json AS BLOB)) <= 1048576));
ALTER TABLE ac_execution_steps ADD COLUMN measurements_json TEXT CHECK (measurements_json IS NULL OR
  (json_valid(measurements_json) AND length(CAST(measurements_json AS BLOB)) <= 4096));
