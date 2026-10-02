-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF

-- Quota coordinates stay in the original programme and model-attempt owners.
ALTER TABLE ev_programme ADD COLUMN budget_tokens INTEGER DEFAULT 0 CHECK (budget_tokens IS NULL OR budget_tokens >= 0);
ALTER TABLE ev_model_attempts ADD COLUMN reserved_tokens INTEGER CHECK (reserved_tokens IS NULL OR reserved_tokens >= 0);
ALTER TABLE ev_programme ADD COLUMN compute_budget_day TEXT;
ALTER TABLE ev_programme ADD COLUMN budget_compute_ms INTEGER NOT NULL DEFAULT 0 CHECK (budget_compute_ms >= 0);
ALTER TABLE ac_execution_steps ADD COLUMN compute_budget_day TEXT;
ALTER TABLE ac_execution_steps ADD COLUMN reserved_compute_ms INTEGER CHECK (reserved_compute_ms IS NULL OR reserved_compute_ms >= 0);
ALTER TABLE ac_execution_steps ADD COLUMN compute_elapsed_ms REAL CHECK (compute_elapsed_ms IS NULL OR compute_elapsed_ms >= 0);
ALTER TABLE cg_problem_threads ADD COLUMN problem_class TEXT NOT NULL DEFAULT 'GENERAL'
  CHECK (problem_class IN ('GENERAL','CHANGE_EXPLANATION_V1'));
ALTER TABLE cg_owner_state ADD COLUMN readiness_scan_json TEXT CHECK (readiness_scan_json IS NULL OR json_valid(readiness_scan_json));
ALTER TABLE se_connector_turns ADD COLUMN history_range_id TEXT REFERENCES se_conversation_history_ranges(history_range_id) ON DELETE SET NULL;
ALTER TABLE se_connector_turns ADD COLUMN history_range_fidelity TEXT
  CHECK (history_range_fidelity IS NULL OR history_range_fidelity IN ('ORIGINAL_COMPLETE','ORIGINAL_PARTIAL','COMPRESSED'));
ALTER TABLE se_connector_turns ADD COLUMN live_observed_at_ms INTEGER CHECK (live_observed_at_ms IS NULL OR live_observed_at_ms >= 0);
ALTER TABLE cg_external_evidence_relation_attempts ADD COLUMN input_permissions_json TEXT
  CHECK (input_permissions_json IS NULL OR (json_valid(input_permissions_json) AND json_type(input_permissions_json) = 'array'
    AND json_array_length(input_permissions_json) BETWEEN 1 AND 256 AND length(CAST(input_permissions_json AS BLOB)) <= 32768));
ALTER TABLE cg_triggers ADD COLUMN readiness_ref_json TEXT CHECK (readiness_ref_json IS NULL OR json_valid(readiness_ref_json));
CREATE UNIQUE INDEX cg_triggers_readiness_generation ON cg_triggers (subject_key, request_id_fingerprint) WHERE readiness_ref_json IS NOT NULL;

-- Recover physical computation facts, including failed attempts and nested nodes.
CREATE TEMP TABLE p6_legacy_computation (
  execution_id TEXT NOT NULL, node_id INTEGER NOT NULL, attempt_no INTEGER NOT NULL,
  measured_at_ms INTEGER NOT NULL, elapsed_ms REAL,
  PRIMARY KEY (execution_id,node_id,attempt_no)
);
INSERT INTO p6_legacy_computation
WITH methods AS (
  SELECT execution.execution_id, COALESCE(body.manifest_json,trial.temporary_method_json) AS manifest
  FROM ac_executions AS execution
  LEFT JOIN ev_capability_bodies AS body ON body.revision_id = execution.capability_revision_id
  LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id = execution.execution_id
), compute_nodes AS (
  SELECT methods.execution_id,json_extract(node.value,'$.nodeId') AS node_id
  FROM methods,json_each(methods.manifest,'$.specification.workflow') AS node
  WHERE json_extract(node.value,'$.kind') = 'compute'
  UNION
  SELECT methods.execution_id,12+(json_extract(parent.value,'$.nodeId')-1)*12+json_extract(child.value,'$.nodeId')
  FROM methods,json_each(methods.manifest,'$.specification.workflow') AS parent
  JOIN ev_capability_bodies AS dependency ON dependency.revision_id = json_extract(parent.value,'$.dependencyRevisionId')
  JOIN json_each(dependency.manifest_json,'$.specification.workflow') AS child
  WHERE json_extract(parent.value,'$.kind') = 'invoke_capability' AND json_extract(child.value,'$.kind') = 'compute'
), measurements AS (
  SELECT step.execution_id,step.node_id,step.attempt_no,step.state,
    COALESCE(training.created_at_ms,trial.created_at_ms,step.updated_at_ms) AS measured_at_ms,
    COALESCE(training.measurements_json,trial.measurements_json,step.measurements_json) AS measurement
  FROM ac_execution_steps AS step
  LEFT JOIN ev_training_artifacts AS training ON training.execution_id = step.execution_id
    AND training.node_id = step.node_id AND training.step_attempt = step.attempt_no
  LEFT JOIN ev_capability_trial_artifacts AS trial ON trial.execution_id = step.execution_id
    AND trial.node_id = step.node_id AND trial.step_attempt = step.attempt_no
)
SELECT measurement.execution_id,measurement.node_id,measurement.attempt_no,measurement.measured_at_ms,
  CASE WHEN json_type(measurement.measurement,'$.elapsedMs') IN ('integer','real')
    AND json_extract(measurement.measurement,'$.elapsedMs') >= 0 THEN json_extract(measurement.measurement,'$.elapsedMs') END
FROM measurements AS measurement
LEFT JOIN compute_nodes AS node ON node.execution_id = measurement.execution_id AND node.node_id = measurement.node_id
WHERE (node.node_id IS NOT NULL AND measurement.state NOT IN ('READY','SKIPPED'))
  OR json_extract(measurement.measurement,'$.kind') = 'COMPUTE'
  OR json_extract(measurement.measurement,'$.elapsedMs') > 0;
UPDATE ac_execution_steps SET
  compute_budget_day = (SELECT strftime('%Y-%m-%d',measured_at_ms/1000.0,'unixepoch') FROM p6_legacy_computation AS cost
    WHERE cost.execution_id = ac_execution_steps.execution_id AND cost.node_id = ac_execution_steps.node_id AND cost.attempt_no = ac_execution_steps.attempt_no),
  compute_elapsed_ms = (SELECT elapsed_ms FROM p6_legacy_computation AS cost
    WHERE cost.execution_id = ac_execution_steps.execution_id AND cost.node_id = ac_execution_steps.node_id AND cost.attempt_no = ac_execution_steps.attempt_no),
  reserved_compute_ms = (SELECT CASE WHEN elapsed_ms IS NULL THEN 10000
    ELSE CAST(elapsed_ms AS INTEGER)+(elapsed_ms>CAST(elapsed_ms AS INTEGER)) END FROM p6_legacy_computation AS cost
    WHERE cost.execution_id = ac_execution_steps.execution_id AND cost.node_id = ac_execution_steps.node_id AND cost.attempt_no = ac_execution_steps.attempt_no)
WHERE EXISTS (SELECT 1 FROM p6_legacy_computation AS cost WHERE cost.execution_id = ac_execution_steps.execution_id
  AND cost.node_id = ac_execution_steps.node_id AND cost.attempt_no = ac_execution_steps.attempt_no);
UPDATE ev_programme SET compute_budget_day = strftime('%Y-%m-%d','now'), budget_compute_ms = (
  SELECT COALESCE(SUM(step.reserved_compute_ms),0) FROM ac_execution_steps AS step
  JOIN ac_executions AS execution ON execution.execution_id = step.execution_id
  LEFT JOIN ev_training_permits AS permit ON permit.execution_id = step.execution_id
  LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = permit.learning_attempt_id
  LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id = step.execution_id
  LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = trial.evaluation_id
  WHERE execution.purpose != 'TASK' AND COALESCE(learning.programme_id,evaluation.programme_id) = ev_programme.programme_id
    AND step.compute_budget_day = strftime('%Y-%m-%d','now')
);
DROP TABLE p6_legacy_computation;

-- Older provider facts remain actual/unknown; an unknown current-day cost is not zero.
UPDATE ev_programme SET budget_tokens = (
  SELECT CASE WHEN COUNT(*) != COUNT(attempt.input_tokens + attempt.output_tokens) THEN NULL
    ELSE COALESCE(SUM(attempt.input_tokens + attempt.output_tokens), 0) END
  FROM ev_model_attempts AS attempt
  LEFT JOIN ev_work AS work ON work.work_id = attempt.work_id
  LEFT JOIN ev_learning_attempts AS learning ON learning.learning_attempt_id = work.learning_attempt_id
  LEFT JOIN ev_capability_trial_results AS trial ON trial.execution_id = attempt.action_execution_id
  LEFT JOIN ev_evaluations AS evaluation ON evaluation.evaluation_id = COALESCE(work.evaluation_id, trial.evaluation_id)
  WHERE COALESCE(evaluation.programme_id, learning.programme_id) = ev_programme.programme_id
    AND attempt.budget_day = ev_programme.budget_day
);

PRAGMA legacy_alter_table = ON;
ALTER TABLE uc_behavior_activation_authorizations RENAME TO uc_behavior_activation_authorizations_v57;
CREATE TABLE uc_behavior_activation_authorizations (
  authorization_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('USER_APPROVAL','AUTOMATION_ENVELOPE_DERIVATION','AUTONOMY_ENVELOPE_DERIVATION')),
  approval_id TEXT REFERENCES uc_behavior_approvals (approval_id),
  envelope_id TEXT REFERENCES uc_decision_support_envelopes (envelope_id),
  envelope_generation INTEGER,
  target TEXT CHECK (target IS NULL OR target IN ('DECISION_SUPPORT_DELIVERY_V1','TASK_CAPABILITY_V1')),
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
          AND target = 'TASK_CAPABILITY_V1' AND old_bundle_digest IS NULL AND one_field_delta_digest IS NULL
          AND autonomy_revision IS NOT NULL AND autonomy_envelope_digest IS NOT NULL))
);
INSERT INTO uc_behavior_activation_authorizations (
  authorization_id,kind,approval_id,envelope_id,envelope_generation,target,candidate_id,evaluation_id,payload_digest,
  old_bundle_digest,one_field_delta_digest,owner_watermarks_json,created_at_ms
) SELECT * FROM uc_behavior_activation_authorizations_v57;
DROP TABLE uc_behavior_activation_authorizations_v57;
PRAGMA legacy_alter_table = OFF;

UPDATE sl_schema_metadata SET schema_version = 58 WHERE metadata_id = 1;

ALTER TABLE ct_context_packs ADD COLUMN evidence_input_permissions_json TEXT
  CHECK (evidence_input_permissions_json IS NULL OR (json_valid(evidence_input_permissions_json) AND json_type(evidence_input_permissions_json) = 'array'));

CREATE INDEX se_external_search_operations_causal_root ON se_external_search_operations (user_id, causal_root_ref);

-- Historical episodes reference accepted native evidence without inventing Action or Run rows.
ALTER TABLE cg_owner_state ADD COLUMN history_episode_after_rowid INTEGER DEFAULT 0
  CHECK (history_episode_after_rowid IS NULL OR history_episode_after_rowid >= 0);
PRAGMA legacy_alter_table = ON;
ALTER TABLE cg_problem_episodes RENAME TO cg_problem_episodes_v57;
CREATE TABLE cg_problem_episodes (
  episode_id TEXT PRIMARY KEY,
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id) ON DELETE CASCADE,
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('WORKSHOP','AGENT_TURN','HISTORY_EVIDENCE')),
  origin_key TEXT NOT NULL,
  input_cut_digest TEXT NOT NULL CHECK (length(input_cut_digest) = 64 AND input_cut_digest NOT GLOB '*[^0-9a-f]*'),
  execution_id TEXT UNIQUE REFERENCES ac_executions (execution_id),
  independence_group TEXT NOT NULL,
  output_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  outcome_state TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (outcome_state IN ('SATISFIED','UNSATISFIED','UNKNOWN')),
  observability TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (observability IN ('OBSERVED','PARTIAL','UNKNOWN')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  history_origin_json TEXT CHECK (history_origin_json IS NULL OR
    (json_valid(history_origin_json) AND length(CAST(history_origin_json AS BLOB)) <= 16384)),
  CHECK ((origin_kind = 'HISTORY_EVIDENCE') = (execution_id IS NULL)),
  UNIQUE (origin_kind,origin_key)
);
INSERT INTO cg_problem_episodes SELECT *,NULL FROM cg_problem_episodes_v57;
DROP TABLE cg_problem_episodes_v57;
CREATE INDEX cg_problem_episodes_problem_created ON cg_problem_episodes (problem_id,created_at_ms DESC,episode_id);
CREATE INDEX cg_problem_episodes_output_source ON cg_problem_episodes (output_source_revision_id,episode_id);
ALTER TABLE cg_problem_outcomes RENAME TO cg_problem_outcomes_v57;
CREATE TABLE cg_problem_outcomes (
  command_id TEXT PRIMARY KEY REFERENCES se_user_command_receipts (command_id),
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id),
  episode_id TEXT NOT NULL REFERENCES cg_problem_episodes (episode_id),
  execution_id TEXT REFERENCES ac_executions (execution_id),
  outcome_state TEXT NOT NULL CHECK (outcome_state IN ('SATISFIED','UNSATISFIED','UNKNOWN')),
  evidence_source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id),
  accepted_revision INTEGER NOT NULL CHECK (accepted_revision >= 1),
  created_at_ms INTEGER NOT NULL
);
INSERT INTO cg_problem_outcomes SELECT * FROM cg_problem_outcomes_v57;
DROP TABLE cg_problem_outcomes_v57;
CREATE INDEX cg_problem_outcomes_episode_created ON cg_problem_outcomes (episode_id,created_at_ms DESC);
PRAGMA legacy_alter_table = OFF;
