-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P6-06: finite learner execution and protected outer comparison in existing EV owners.
PRAGMA legacy_alter_table = ON;
ALTER TABLE ev_capability_gaps ADD COLUMN orchestrator_evaluation_id TEXT REFERENCES ev_evaluations (evaluation_id);

-- P6-06: pin the producer method before the first build effect.
ALTER TABLE ev_learning_attempts ADD COLUMN method_ref_json TEXT
  CHECK (method_ref_json IS NULL OR (json_valid(method_ref_json) AND length(CAST(method_ref_json AS BLOB)) <= 512));

CREATE TRIGGER ev_learning_method_ref_immutable BEFORE UPDATE OF method_ref_json ON ev_learning_attempts
WHEN OLD.method_ref_json IS NOT NEW.method_ref_json
BEGIN SELECT RAISE(ABORT, 'LEARNING_METHOD_REF_IMMUTABLE'); END;


-- ev_candidates: preserve historical rows and their original identity constraints.
ALTER TABLE ev_candidates RENAME TO ev_candidates_v58;
CREATE TABLE ev_candidates (
  candidate_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  parent_candidate_id TEXT REFERENCES ev_candidates (candidate_id),
  target TEXT NOT NULL CHECK (target IN ('CONTEXT_SELECTION_V1', 'COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1', 'SAPILUME_LLM_ROUTE_V1', 'IMPROVEMENT_NUDGE_V1', 'DECISION_SUPPORT_DELIVERY_V1', 'TASK_CAPABILITY_V1', 'LEARNING_METHOD_V1')),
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
  CHECK ((target IN ('TASK_CAPABILITY_V1', 'LEARNING_METHOD_V1') AND training_evaluation_id IS NULL AND learning_attempt_id IS NOT NULL)
    OR (target NOT IN ('TASK_CAPABILITY_V1', 'LEARNING_METHOD_V1') AND training_evaluation_id IS NOT NULL AND learning_attempt_id IS NULL))
);
INSERT INTO ev_candidates (candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest, training_evaluation_id, learning_attempt_id, prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms) SELECT candidate_id, programme_id, parent_candidate_id, target, bundle_json, payload_digest, training_evaluation_id, learning_attempt_id, prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms FROM ev_candidates_v58;
DROP TABLE ev_candidates_v58;
CREATE INDEX ev_candidates_target_created ON ev_candidates (target, created_at_ms DESC, candidate_id);

-- ev_capability_bodies: preserve historical rows and their original identity constraints.
ALTER TABLE ev_capability_bodies RENAME TO ev_capability_bodies_v58;
CREATE TABLE ev_capability_bodies (
  candidate_id TEXT PRIMARY KEY REFERENCES ev_candidates (candidate_id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  revision_id TEXT NOT NULL UNIQUE,
  parent_revision_id TEXT REFERENCES ev_capability_bodies (revision_id),
  role TEXT NOT NULL CHECK (role IN ('TASK_METHOD', 'LEARNING_METHOD')),
  manifest_json TEXT CHECK (manifest_json IS NULL OR (json_valid(manifest_json) AND length(CAST(manifest_json AS BLOB)) <= 270336)),
  manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
  content_state TEXT NOT NULL CHECK (content_state IN ('AVAILABLE','CLEARED')),
  created_at_ms INTEGER NOT NULL,
  CHECK ((content_state = 'AVAILABLE') = (manifest_json IS NOT NULL))
);
INSERT INTO ev_capability_bodies (candidate_id, capability_id, revision_id, parent_revision_id, role, manifest_json, manifest_digest, content_state, created_at_ms) SELECT candidate_id, capability_id, revision_id, parent_revision_id, role, manifest_json, manifest_digest, content_state, created_at_ms FROM ev_capability_bodies_v58;
DROP TABLE ev_capability_bodies_v58;
CREATE TRIGGER ev_capability_bodies_identity_immutable BEFORE UPDATE OF candidate_id, capability_id, revision_id, parent_revision_id, role, manifest_digest, created_at_ms ON ev_capability_bodies
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_REVISION_IMMUTABLE'); END;
CREATE TRIGGER ev_capability_bodies_content_immutable BEFORE UPDATE OF manifest_json, content_state ON ev_capability_bodies
WHEN NOT (OLD.content_state = 'AVAILABLE' AND NEW.content_state = 'CLEARED' AND NEW.manifest_json IS NULL)
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_REVISION_IMMUTABLE'); END;

-- ev_training_permits: preserve historical rows and their original identity constraints.
ALTER TABLE ev_training_permits RENAME TO ev_training_permits_v58;
CREATE TABLE ev_training_permits (
  permit_id TEXT PRIMARY KEY,
  learning_attempt_id TEXT NOT NULL REFERENCES ev_learning_attempts (learning_attempt_id),
  capability_revision_id TEXT NOT NULL REFERENCES ev_capability_bodies (revision_id),
  input_cut_digest TEXT NOT NULL CHECK (length(input_cut_digest) = 64),
  purpose TEXT NOT NULL CHECK (purpose = 'TRAIN'),
  execution_id TEXT NOT NULL UNIQUE REFERENCES ac_executions (execution_id) DEFERRABLE INITIALLY DEFERRED,
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  created_at_ms INTEGER NOT NULL
,
  permit_kind TEXT NOT NULL DEFAULT 'CANDIDATE' CHECK (permit_kind IN ('CANDIDATE','LEARNER')),
  parent_execution_id TEXT REFERENCES ac_executions (execution_id),
  parent_node_id INTEGER CHECK (parent_node_id BETWEEN 1 AND 12),
  case_id TEXT REFERENCES ev_capability_cases (case_id),
  case_ordinal INTEGER CHECK (case_ordinal BETWEEN 0 AND 7),
  input_json TEXT CHECK (input_json IS NULL OR (json_valid(input_json) AND length(CAST(input_json AS BLOB)) <= 1048576)),
  CHECK ((parent_execution_id IS NULL) = (parent_node_id IS NULL)),
  CHECK (permit_kind = 'CANDIDATE' OR (parent_execution_id IS NULL AND case_id IS NULL AND input_json IS NULL))
);
INSERT INTO ev_training_permits (permit_id, learning_attempt_id, capability_revision_id, input_cut_digest, purpose, execution_id, restore_epoch, created_at_ms) SELECT permit_id, learning_attempt_id, capability_revision_id, input_cut_digest, purpose, execution_id, restore_epoch, created_at_ms FROM ev_training_permits_v58;
DROP TABLE ev_training_permits_v58;
CREATE TRIGGER ev_training_permits_immutable BEFORE UPDATE OF permit_id,learning_attempt_id,capability_revision_id,input_cut_digest,purpose,execution_id,restore_epoch,created_at_ms,permit_kind,parent_execution_id,parent_node_id,case_id,case_ordinal ON ev_training_permits
BEGIN SELECT RAISE(ABORT, 'TRAINING_PERMIT_IMMUTABLE'); END;
CREATE TRIGGER ev_training_input_immutable BEFORE UPDATE OF input_json ON ev_training_permits
WHEN NOT (OLD.input_json IS NOT NULL AND NEW.input_json IS NULL)
BEGIN SELECT RAISE(ABORT, 'TRAINING_INPUT_IMMUTABLE'); END;
CREATE UNIQUE INDEX ev_one_learner_execution ON ev_training_permits (learning_attempt_id) WHERE permit_kind = 'LEARNER';
CREATE UNIQUE INDEX ev_learning_child_case ON ev_training_permits (parent_execution_id,parent_node_id,case_ordinal) WHERE parent_execution_id IS NOT NULL;
CREATE INDEX ev_learning_child_parent ON ev_training_permits (parent_execution_id,parent_node_id,execution_id);

-- ev_learning_attempts: preserve historical rows and their original identity constraints.
ALTER TABLE ev_learning_attempts RENAME TO ev_learning_attempts_v58;
CREATE TABLE ev_learning_attempts (
  output_role TEXT NOT NULL DEFAULT 'TASK_METHOD' CHECK (output_role IN ('TASK_METHOD','LEARNING_METHOD')),
  orchestrator_evaluation_id TEXT REFERENCES ev_evaluations (evaluation_id),
  comparison_phase TEXT CHECK (comparison_phase IN ('TRAINING','VERIFICATION')),
  comparison_ordinal INTEGER CHECK (comparison_ordinal BETWEEN 0 AND 23),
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
  updated_at_ms INTEGER NOT NULL, gap_id TEXT REFERENCES ev_capability_gaps (gap_id), evaluation_id TEXT REFERENCES ev_evaluations (evaluation_id), root_learning_attempt_id TEXT REFERENCES ev_learning_attempts (learning_attempt_id) DEFERRABLE INITIALLY DEFERRED, authorization_operation_id TEXT, retry_of_learning_attempt_id TEXT REFERENCES ev_learning_attempts (learning_attempt_id), gap_generation INTEGER NOT NULL DEFAULT 1 CHECK (gap_generation >= 1), method_ref_json TEXT
  CHECK (method_ref_json IS NULL OR (json_valid(method_ref_json) AND length(CAST(method_ref_json AS BLOB)) <= 512)),
  UNIQUE (user_id, caller_key, request_id),
  CHECK ((model_permission_id IS NULL) = (model_permission_generation IS NULL)),
  CHECK (execution_id IS NULL OR candidate_id IS NOT NULL OR json_extract(method_ref_json,'$.kind') = 'LEARNED'),
  CHECK ((orchestrator_evaluation_id IS NULL AND comparison_phase IS NULL AND comparison_ordinal IS NULL)
    OR (output_role = 'TASK_METHOD' AND orchestrator_evaluation_id IS NOT NULL AND comparison_phase IS NOT NULL
      AND comparison_ordinal IS NOT NULL AND caller_key = 'L3_EVALUATOR'))
);
INSERT INTO ev_learning_attempts (learning_attempt_id, programme_id, user_id, problem_id, caller_key, request_id, payload_digest, input_cut_json, input_cut_digest, lineage_refs_json, model_snapshot_json, permission_id, permission_generation, model_permission_id, model_permission_generation, restore_epoch, candidate_id, execution_id, state, reason_code, explanation, revision, created_at_ms, updated_at_ms, gap_id, evaluation_id, root_learning_attempt_id, authorization_operation_id, retry_of_learning_attempt_id, gap_generation, method_ref_json) SELECT learning_attempt_id, programme_id, user_id, problem_id, caller_key, request_id, payload_digest, input_cut_json, input_cut_digest, lineage_refs_json, model_snapshot_json, permission_id, permission_generation, model_permission_id, model_permission_generation, restore_epoch, candidate_id, execution_id, state, reason_code, explanation, revision, created_at_ms, updated_at_ms, gap_id, evaluation_id, root_learning_attempt_id, authorization_operation_id, retry_of_learning_attempt_id, gap_generation, method_ref_json FROM ev_learning_attempts_v58;
DROP TABLE ev_learning_attempts_v58;
CREATE INDEX ev_learning_attempts_state_created ON ev_learning_attempts (state, created_at_ms, learning_attempt_id);
CREATE INDEX ev_learning_attempts_problem ON ev_learning_attempts (problem_id, created_at_ms DESC, learning_attempt_id);
CREATE UNIQUE INDEX ev_one_open_learning_attempt ON ev_learning_attempts (user_id)
  WHERE output_role = 'TASK_METHOD' AND state IN ('BUILDING','TRAINING','INTERRUPTED_UNKNOWN');
CREATE UNIQUE INDEX ev_one_open_learning_method ON ev_learning_attempts (user_id)
  WHERE output_role = 'LEARNING_METHOD' AND state IN ('BUILDING','TRAINING','INTERRUPTED_UNKNOWN');
CREATE TRIGGER ev_learning_comparison_identity_immutable
BEFORE UPDATE OF output_role,orchestrator_evaluation_id,comparison_phase,comparison_ordinal ON ev_learning_attempts
BEGIN SELECT RAISE(ABORT,'LEARNING_COMPARISON_IDENTITY_IMMUTABLE'); END;
CREATE INDEX ev_learning_root ON ev_learning_attempts (root_learning_attempt_id, gap_generation, created_at_ms);
CREATE UNIQUE INDEX ev_learning_single_successor ON ev_learning_attempts (retry_of_learning_attempt_id) WHERE retry_of_learning_attempt_id IS NOT NULL;
CREATE TRIGGER ev_learning_root_required BEFORE INSERT ON ev_learning_attempts
WHEN NEW.root_learning_attempt_id IS NULL OR NEW.authorization_operation_id IS NULL
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_LEARNING_ROOT_REQUIRED'); END;
CREATE TRIGGER ev_learning_root_immutable BEFORE UPDATE OF root_learning_attempt_id, authorization_operation_id, retry_of_learning_attempt_id, gap_generation ON ev_learning_attempts
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_LEARNING_ROOT_IMMUTABLE'); END;
CREATE TRIGGER ev_learning_method_ref_immutable BEFORE UPDATE OF method_ref_json ON ev_learning_attempts
WHEN OLD.method_ref_json IS NOT NEW.method_ref_json
BEGIN SELECT RAISE(ABORT, 'LEARNING_METHOD_REF_IMMUTABLE'); END;
CREATE INDEX ev_learning_outer_comparison ON ev_learning_attempts (orchestrator_evaluation_id,learning_attempt_id);
CREATE UNIQUE INDEX ev_learning_comparison_member ON ev_learning_attempts
  (orchestrator_evaluation_id,comparison_phase,comparison_ordinal) WHERE orchestrator_evaluation_id IS NOT NULL AND retry_of_learning_attempt_id IS NULL;

-- ev_policy_state: preserve historical rows and their original identity constraints.
ALTER TABLE ev_policy_state RENAME TO ev_policy_state_v58;
CREATE TABLE ev_policy_state (
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id) ON DELETE CASCADE,
  slot_kind TEXT NOT NULL CHECK (slot_kind IN ('BEHAVIOR_POLICY', 'TASK_CAPABILITY', 'LEARNING_METHOD')),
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
  CHECK ((slot_kind IN ('BEHAVIOR_POLICY','LEARNING_METHOD') AND slot_id = 'default') OR slot_kind = 'TASK_CAPABILITY'),
  CHECK ((state = 'BASELINE' AND active_candidate_id IS NULL AND active_evaluation_id IS NULL
      AND active_approval_id IS NULL AND active_authorization_id IS NULL)
    OR (state IN ('ACTIVE', 'SUSPENDED') AND active_candidate_id IS NOT NULL
      AND active_evaluation_id IS NOT NULL AND (active_approval_id IS NOT NULL OR active_authorization_id IS NOT NULL)))
);
INSERT INTO ev_policy_state (programme_id, slot_kind, slot_id, revision, state, active_candidate_id, active_evaluation_id, active_approval_id, previous_candidate_id, previous_evaluation_id, previous_approval_id, owner_commit_refs_json, reason_code, last_safety_command_id, last_safety_fingerprint, last_safety_result_json, updated_at_ms, active_authorization_id, previous_authorization_id) SELECT programme_id, slot_kind, slot_id, revision, state, active_candidate_id, active_evaluation_id, active_approval_id, previous_candidate_id, previous_evaluation_id, previous_approval_id, owner_commit_refs_json, reason_code, last_safety_command_id, last_safety_fingerprint, last_safety_result_json, updated_at_ms, active_authorization_id, previous_authorization_id FROM ev_policy_state_v58;
DROP TABLE ev_policy_state_v58;
CREATE INDEX ev_policy_active_evaluation ON ev_policy_state (active_evaluation_id, programme_id, slot_kind, slot_id);
INSERT INTO ev_policy_state (programme_id,slot_kind,slot_id,updated_at_ms)
  SELECT programme_id,'LEARNING_METHOD','default',updated_at_ms FROM ev_policy_state WHERE slot_kind = 'BEHAVIOR_POLICY';
CREATE INDEX ev_policy_previous_evaluation ON ev_policy_state (previous_evaluation_id, programme_id, slot_kind, slot_id);
CREATE UNIQUE INDEX ev_task_capability_primary_class ON ev_policy_state
  (programme_id, json_extract(owner_commit_refs_json,'$.problemClass'))
  WHERE slot_kind = 'TASK_CAPABILITY' AND state = 'ACTIVE';

-- ev_evaluations: preserve historical rows and their original identity constraints.
ALTER TABLE ev_evaluations RENAME TO ev_evaluations_v58;
CREATE TABLE ev_evaluations (
  execution_role TEXT NOT NULL DEFAULT 'LEAF' CHECK (execution_role IN ('LEAF','ORCHESTRATOR')),
  evaluation_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  mode TEXT NOT NULL CHECK (mode IN ('OFFLINE', 'SHADOW')),
  intent TEXT NOT NULL CHECK (intent IN ('NEW_CANDIDATE', 'RENEW_ACTIVE', 'REQUALIFY_SUSPENDED')),
  target TEXT NOT NULL CHECK (target IN ('CONTEXT_SELECTION_V1', 'COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1', 'SAPILUME_LLM_ROUTE_V1', 'IMPROVEMENT_NUDGE_V1', 'DECISION_SUPPORT_DELIVERY_V1', 'TASK_CAPABILITY_V1', 'LEARNING_METHOD_V1')),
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
  CHECK ((execution_role = 'ORCHESTRATOR') = (target = 'LEARNING_METHOD_V1')),
  CHECK (execution_role = 'LEAF' OR mode = 'OFFLINE'),
  CHECK (retention_class = 'MATERIALIZED' OR (state = 'INVALIDATED' AND candidate_id IS NULL)),
  CHECK (candidate_id IS NOT NULL OR state IN ('PROPOSING', 'NO_CANDIDATE', 'INSUFFICIENT', 'INVALIDATED', 'CANCELLED'))
);
INSERT INTO ev_evaluations (evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id, state, result_json, metric_version, revision, validity_generation, valid_until_ms, restore_epoch, activation_precondition_json, execution_binding_json, input_validity_json, created_at_ms, updated_at_ms, retention_class) SELECT evaluation_id, programme_id, mode, intent, target, candidate_id, baseline_candidate_id, state, result_json, metric_version, revision, validity_generation, valid_until_ms, restore_epoch, activation_precondition_json, execution_binding_json, input_validity_json, created_at_ms, updated_at_ms, retention_class FROM ev_evaluations_v58;
DROP TABLE ev_evaluations_v58;
CREATE UNIQUE INDEX ev_one_offline_evaluation ON ev_evaluations (programme_id)
  WHERE execution_role = 'LEAF' AND mode = 'OFFLINE' AND state IN ('PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT');
CREATE UNIQUE INDEX ev_one_live_shadow ON ev_evaluations (programme_id)
  WHERE mode = 'SHADOW' AND state IN ('QUEUED', 'RUNNING', 'AWAITING_JUDGMENT');
CREATE INDEX ev_evaluations_programme_created ON ev_evaluations (programme_id, created_at_ms DESC, evaluation_id);
CREATE UNIQUE INDEX ev_one_learning_orchestrator ON ev_evaluations (programme_id) WHERE execution_role = 'ORCHESTRATOR' AND state IN ('PROPOSING','QUEUED','RUNNING','AWAITING_JUDGMENT');


CREATE TRIGGER ev_learning_outer_protocol_immutable BEFORE UPDATE OF execution_binding_json ON ev_evaluations
WHEN OLD.target = 'LEARNING_METHOD_V1' AND OLD.execution_binding_json IS NOT NEW.execution_binding_json
  AND NOT (NEW.execution_binding_json = '{}' AND NEW.state IN ('INVALIDATED','CANCELLED'))
BEGIN SELECT RAISE(ABORT,'LEARNING_METHOD_PROTOCOL_IMMUTABLE'); END;

-- Extend the existing UC authorization owner for a qualified learner.
ALTER TABLE uc_behavior_activation_authorizations RENAME TO uc_behavior_activation_authorizations_v58;
CREATE TABLE uc_behavior_activation_authorizations (
  authorization_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('USER_APPROVAL','AUTOMATION_ENVELOPE_DERIVATION','AUTONOMY_ENVELOPE_DERIVATION')),
  approval_id TEXT REFERENCES uc_behavior_approvals (approval_id),
  envelope_id TEXT REFERENCES uc_decision_support_envelopes (envelope_id),
  envelope_generation INTEGER,
  target TEXT CHECK (target IS NULL OR target IN ('DECISION_SUPPORT_DELIVERY_V1','TASK_CAPABILITY_V1','LEARNING_METHOD_V1')),
  candidate_id TEXT NOT NULL REFERENCES ev_candidates (candidate_id),
  evaluation_id TEXT NOT NULL REFERENCES ev_evaluations (evaluation_id),
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*'),
  old_bundle_digest TEXT CHECK (old_bundle_digest IS NULL OR (length(old_bundle_digest) = 64 AND old_bundle_digest NOT GLOB '*[^0-9a-f]*')),
  one_field_delta_digest TEXT CHECK (one_field_delta_digest IS NULL OR (length(one_field_delta_digest) = 64 AND one_field_delta_digest NOT GLOB '*[^0-9a-f]*')),
  owner_watermarks_json TEXT NOT NULL CHECK (json_valid(owner_watermarks_json)),
  created_at_ms INTEGER NOT NULL,
  autonomy_revision INTEGER CHECK (autonomy_revision IS NULL OR autonomy_revision > 0),
  autonomy_envelope_digest TEXT CHECK (autonomy_envelope_digest IS NULL OR
    (length(autonomy_envelope_digest) = 64 AND autonomy_envelope_digest NOT GLOB '*[^0-9a-f]*')),
  CHECK ((kind = 'USER_APPROVAL' AND approval_id IS NOT NULL AND envelope_id IS NULL AND envelope_generation IS NULL
          AND target IS NULL AND old_bundle_digest IS NULL AND one_field_delta_digest IS NULL
          AND autonomy_revision IS NULL AND autonomy_envelope_digest IS NULL)
      OR (kind = 'AUTOMATION_ENVELOPE_DERIVATION' AND approval_id IS NULL AND envelope_id IS NOT NULL
          AND envelope_generation IS NOT NULL AND target = 'DECISION_SUPPORT_DELIVERY_V1'
          AND old_bundle_digest IS NOT NULL AND one_field_delta_digest IS NOT NULL
          AND autonomy_revision IS NULL AND autonomy_envelope_digest IS NULL)
      OR (kind = 'AUTONOMY_ENVELOPE_DERIVATION' AND approval_id IS NULL AND envelope_id IS NULL AND envelope_generation IS NULL
          AND target IN ('TASK_CAPABILITY_V1','LEARNING_METHOD_V1') AND old_bundle_digest IS NULL AND one_field_delta_digest IS NULL
          AND autonomy_revision IS NOT NULL AND autonomy_envelope_digest IS NOT NULL))
);
INSERT INTO uc_behavior_activation_authorizations (authorization_id,kind,approval_id,envelope_id,envelope_generation,target,candidate_id,evaluation_id,payload_digest,old_bundle_digest,one_field_delta_digest,owner_watermarks_json,created_at_ms,autonomy_revision,autonomy_envelope_digest) SELECT authorization_id,kind,approval_id,envelope_id,envelope_generation,target,candidate_id,evaluation_id,payload_digest,old_bundle_digest,one_field_delta_digest,owner_watermarks_json,created_at_ms,autonomy_revision,autonomy_envelope_digest FROM uc_behavior_activation_authorizations_v58;
DROP TABLE uc_behavior_activation_authorizations_v58;

UPDATE sl_schema_metadata SET schema_version = 59 WHERE metadata_id = 1;
PRAGMA legacy_alter_table = OFF;
