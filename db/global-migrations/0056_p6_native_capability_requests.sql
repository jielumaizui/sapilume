-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF

-- P6-03: native request identity; execution and outcomes remain in their original owners.

PRAGMA legacy_alter_table = ON;

ALTER TABLE ac_executions RENAME TO ac_executions_v55;

CREATE TABLE ac_executions (
  execution_id TEXT PRIMARY KEY,
  invocation_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id),
  caller_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*'),
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('WORKSHOP', 'AGENT_TURN', 'EV_TRAINING', 'EV_EVALUATION')),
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
  experiment_permit_id TEXT REFERENCES ev_capability_trial_results (permit_id) DEFERRABLE INITIALLY DEFERRED, change_seq INTEGER NOT NULL DEFAULT 0 CHECK (change_seq >= 0),
  CHECK ((claim_token IS NULL) = (lease_until_ms IS NULL)),
  UNIQUE (caller_key, request_id),
  CHECK ((output_source_id IS NULL) = (output_source_revision_id IS NULL)),
  CHECK ((state = 'WAITING_OBSERVATION') = (observation_request_ref IS NOT NULL)),
  CHECK ((state IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'INVALIDATED')) = (terminal_at_ms IS NOT NULL)),
  CHECK ((purpose = 'TASK' AND origin_kind IN ('WORKSHOP', 'AGENT_TURN') AND training_permit_id IS NULL AND experiment_permit_id IS NULL AND output_artifact_ref IS NULL
      AND ((method_kind = 'BUILTIN_BASELINE' AND capability_revision_id IS NULL) OR (method_kind = 'LEARNED' AND capability_revision_id IS NOT NULL)))
    OR (purpose = 'TRAIN' AND origin_kind = 'EV_TRAINING' AND method_kind = 'LEARNED' AND capability_revision_id IS NOT NULL
      AND ((training_permit_id IS NOT NULL AND experiment_permit_id IS NULL) OR (training_permit_id IS NULL AND experiment_permit_id IS NOT NULL))
        AND output_source_id IS NULL AND observation_request_ref IS NULL AND outcome_state = 'UNKNOWN')
    OR (purpose = 'EVALUATE' AND origin_kind = 'EV_EVALUATION' AND training_permit_id IS NULL AND experiment_permit_id IS NOT NULL
      AND output_source_id IS NULL AND observation_request_ref IS NULL AND outcome_state = 'UNKNOWN'
      AND ((method_kind IN ('BUILTIN_BASELINE','TEMPORARY') AND capability_revision_id IS NULL) OR (method_kind = 'LEARNED' AND capability_revision_id IS NOT NULL))))
);

INSERT INTO ac_executions SELECT * FROM ac_executions_v55;

DROP TABLE ac_executions_v55;

CREATE INDEX ac_execution_revision_scan ON ac_executions (user_id, purpose, change_seq, execution_id);

CREATE INDEX ac_execution_change_highwater ON ac_executions (change_seq);

CREATE INDEX ac_executions_problem_created ON ac_executions (problem_id, created_at_ms DESC, execution_id);

CREATE INDEX ac_executions_due ON ac_executions (state, step_cursor, due_at_ms, execution_id);

CREATE INDEX ac_executions_output_source ON ac_executions (output_source_id, execution_id);

CREATE UNIQUE INDEX ac_one_open_problem ON ac_executions (problem_id) WHERE purpose = 'TASK' AND state IN ('ACCEPTED','RUNNING','WAITING_OBSERVATION','INTERRUPTED_UNKNOWN');

CREATE UNIQUE INDEX ac_experiment_permit ON ac_executions (experiment_permit_id) WHERE experiment_permit_id IS NOT NULL;

CREATE TRIGGER ac_experimental_result_owner BEFORE UPDATE OF output_artifact_ref ON ac_executions
WHEN NEW.output_artifact_ref IS NOT NULL AND NOT (
  (NEW.purpose = 'TRAIN' AND NEW.training_permit_id IS NOT NULL AND EXISTS (SELECT 1 FROM ev_training_artifacts WHERE artifact_id = NEW.output_artifact_ref AND execution_id = NEW.execution_id AND failure_code IS NULL))
  OR (NEW.experiment_permit_id IS NOT NULL AND NEW.purpose IN ('TRAIN','EVALUATE') AND EXISTS (SELECT 1 FROM ev_capability_trial_artifacts WHERE artifact_id = NEW.output_artifact_ref AND execution_id = NEW.execution_id AND failure_code IS NULL))
)
BEGIN SELECT RAISE(ABORT, 'EXPERIMENTAL_RESULT_OWNER_INVALID'); END;

ALTER TABLE cg_problem_episodes RENAME TO cg_problem_episodes_v55;

CREATE TABLE cg_problem_episodes (
  episode_id TEXT PRIMARY KEY,
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id) ON DELETE CASCADE,
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('WORKSHOP', 'AGENT_TURN')),
  origin_key TEXT NOT NULL,
  input_cut_digest TEXT NOT NULL CHECK (length(input_cut_digest) = 64 AND input_cut_digest NOT GLOB '*[^0-9a-f]*'),
  execution_id TEXT NOT NULL UNIQUE REFERENCES ac_executions (execution_id),
  independence_group TEXT NOT NULL,
  output_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  outcome_state TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (outcome_state IN ('SATISFIED', 'UNSATISFIED', 'UNKNOWN')),
  observability TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (observability IN ('OBSERVED', 'PARTIAL', 'UNKNOWN')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  UNIQUE (origin_kind, origin_key)
);

INSERT INTO cg_problem_episodes SELECT * FROM cg_problem_episodes_v55;

DROP TABLE cg_problem_episodes_v55;

CREATE INDEX cg_problem_episodes_problem_created ON cg_problem_episodes (problem_id, created_at_ms DESC, episode_id);

CREATE INDEX cg_problem_episodes_output_source ON cg_problem_episodes (output_source_revision_id, episode_id);

CREATE TABLE ar_capability_tool_requests (
  caller_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  run_id TEXT NOT NULL REFERENCES ar_run_coordination_records (run_id),
  identity_json TEXT NOT NULL CHECK (json_valid(identity_json) AND length(CAST(identity_json AS BLOB)) <= 32768),
  request_json TEXT NOT NULL CHECK (json_valid(request_json) AND length(CAST(request_json AS BLOB)) <= 32768),
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*'),
  binding_digest TEXT NOT NULL CHECK (length(binding_digest) = 64),
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  permission_generation INTEGER NOT NULL CHECK (permission_generation >= 0),
  deletion_generation INTEGER NOT NULL CHECK (deletion_generation >= 0),
  revision INTEGER NOT NULL CHECK (revision > 0),
  state TEXT NOT NULL CHECK (state IN ('WAITING_SOURCE','ACCEPTED','INVALIDATED')),
  execution_id TEXT REFERENCES ac_executions (execution_id),
  reason_code TEXT,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > created_at_ms),
  due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  lease_until_ms INTEGER,
  PRIMARY KEY (caller_key, request_id),
  CHECK ((state = 'ACCEPTED') = (execution_id IS NOT NULL)),
  CHECK ((state = 'INVALIDATED') = (reason_code IS NOT NULL)),
  CHECK ((claim_token IS NULL) = (lease_until_ms IS NULL))
);
CREATE INDEX ar_capability_requests_due ON ar_capability_tool_requests (state, due_at_ms, expires_at_ms, caller_key, request_id);
CREATE INDEX ar_capability_requests_run ON ar_capability_tool_requests (run_id, state);
CREATE INDEX ar_capability_requests_epoch ON ar_capability_tool_requests (restore_epoch, state);
CREATE INDEX ar_capability_requests_execution ON ar_capability_tool_requests (execution_id) WHERE execution_id IS NOT NULL;
ALTER TABLE ac_continuation_cuts ADD COLUMN native_request_json TEXT CHECK (native_request_json IS NULL OR
  (json_valid(native_request_json) AND length(CAST(native_request_json AS BLOB)) <= 512));
PRAGMA legacy_alter_table = OFF;
UPDATE sl_schema_metadata SET schema_version = 56 WHERE metadata_id = 1;
