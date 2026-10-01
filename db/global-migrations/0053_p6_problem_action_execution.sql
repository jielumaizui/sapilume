-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P6-01: one local capability-execution use and the first real Workshop
-- problem/Action owners. No generated capability or second job scheduler.
PRAGMA legacy_alter_table = ON;
ALTER TABLE dl_data_use_generations RENAME TO dl_data_use_generations_v52;
CREATE TABLE dl_data_use_generations (
  use_kind TEXT PRIMARY KEY CHECK (use_kind IN (
    'NEW_CONVERSATION_CAPTURE', 'CONVERSATION_HISTORY_READ', 'NEW_FILE_IMPORT',
    'MODEL_PROCESSING', 'CONTEXT_DELIVERY', 'DIRECTORY_SYNC',
    'USER_COMMAND_CAPTURE', 'EVOLUTION_ANALYSIS',
    'EXTERNAL_SEARCH_QUERY', 'EXTERNAL_PUBLIC_FETCH', 'CAPABILITY_EXECUTION'
  )),
  current_generation INTEGER NOT NULL CHECK (current_generation >= 0),
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
SELECT use_kind, current_generation, updated_at_ms FROM dl_data_use_generations_v52;
INSERT INTO dl_data_use_generations VALUES ('CAPABILITY_EXECUTION', 0, 0);

ALTER TABLE dl_data_use_grants RENAME TO dl_data_use_grants_v52;
CREATE TABLE dl_data_use_grants (
  permission_id TEXT PRIMARY KEY,
  use_kind TEXT NOT NULL REFERENCES dl_data_use_generations (use_kind),
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  scope_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('granted', 'revoked')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  retention_policy TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO dl_data_use_grants (
  permission_id, use_kind, user_id, scope_json, state,
  generation, retention_policy, created_at_ms, updated_at_ms
)
SELECT permission_id, use_kind, user_id, scope_json, state,
       generation, retention_policy, created_at_ms, updated_at_ms
FROM dl_data_use_grants_v52;
DROP TABLE dl_data_use_grants_v52;
DROP TABLE dl_data_use_generations_v52;
PRAGMA legacy_alter_table = OFF;
CREATE INDEX dl_data_use_grants_matching ON dl_data_use_grants (use_kind, state, user_id);

-- P6-01 SOURCE/CONTEXT UNION: new Source kinds and exact USER commands.
PRAGMA legacy_alter_table = ON;
ALTER TABLE se_sources RENAME TO se_sources_v52;
CREATE TABLE se_sources (
  source_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  source_kind TEXT NOT NULL CHECK (
    source_kind IN ('AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB', 'CAPABILITY_OUTPUT')
  ),
  stable_origin_key BLOB NOT NULL,
  origin_agent_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT,
  native_session_id TEXT,
  portable_origin_id TEXT REFERENCES se_portable_origins (portable_origin_id),
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('ACTIVE', 'DELETE_PENDING', 'CONTENT_REMOVED')),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (user_id, source_kind, stable_origin_key),
  CHECK (portable_origin_id IS NULL OR (
    origin_agent_id IS NULL AND connector_installation_id IS NULL AND native_session_id IS NULL
  )),
  CHECK (source_kind <> 'WEB' OR (
    origin_agent_id IS NULL AND connector_installation_id IS NULL AND native_session_id IS NULL
  ))
);
INSERT INTO se_sources (
  source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
  connector_installation_id, native_session_id, portable_origin_id,
  source_generation, lifecycle_state, created_at_ms
)
SELECT source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
       connector_installation_id, native_session_id, portable_origin_id,
       source_generation, lifecycle_state, created_at_ms
FROM se_sources_v52;

ALTER TABLE se_source_revisions RENAME TO se_source_revisions_v52;
CREATE TABLE se_source_revisions (
  source_revision_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  parent_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  revision_seq INTEGER NOT NULL CHECK (revision_seq >= 1),
  revision_kind TEXT NOT NULL CHECK (revision_kind IN (
    'USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED', 'FILE_IMPORTED',
    'VERIFIED_OBSERVATION_RECORDED', 'USER_COMMAND_RECORDED', 'WEB_FETCH_V1', 'CAPABILITY_OUTPUT_V1'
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
    OR (origin <> 'PORTABLE_RESTORE' AND portable_origin_id IS NULL)
  ),
  CHECK (revision_kind <> 'WEB_FETCH_V1' OR (
    cwd_hint IS NULL AND native_turn_id IS NULL
  ))
);
INSERT INTO se_source_revisions (
  source_revision_id, source_id, parent_source_revision_id, revision_seq,
  revision_kind, completeness, content_id, cwd_hint, native_turn_id,
  portable_origin_id, permission_generation_observed, deletion_generation_observed,
  occurred_at_ms, captured_at_ms, committed_at_ms, origin
)
SELECT source_revision_id, source_id, parent_source_revision_id, revision_seq,
       revision_kind, completeness, content_id, cwd_hint, native_turn_id,
       portable_origin_id, permission_generation_observed, deletion_generation_observed,
       occurred_at_ms, captured_at_ms, committed_at_ms, origin
FROM se_source_revisions_v52;
DROP TABLE se_source_revisions_v52;
DROP TABLE se_sources_v52;
PRAGMA legacy_alter_table = OFF;


PRAGMA legacy_alter_table = ON;
ALTER TABLE se_user_command_receipts RENAME TO se_user_command_receipts_v52;
CREATE TABLE se_user_command_receipts (
  accepted_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL UNIQUE,
  feedback_id TEXT,
  typed_kind TEXT NOT NULL CHECK (typed_kind IN (
    'PLAIN', 'TASK_OUTCOME_V1', 'PAIRED_COMPARISON_V1', 'ACCEPTABILITY_V1',
    'NUDGE_FEEDBACK_V1', 'CONTROLLED_CONTEXT_INPUT',
    'COGNITION_CORRECTION_V1', 'JUDGMENT_STANDARD_COMMAND_V1',
    'JUDGMENT_REVIEW_ANSWER_V1', 'EXTERNAL_SEARCH_APPROVAL_V1',
    'EXTERNAL_SEARCH_REQUEST_V1', 'PROBLEM_GOAL_V1',
    'PROBLEM_OBSERVATION_V1', 'PROBLEM_OUTCOME_V1'
  )),
  source_id TEXT NOT NULL REFERENCES se_sources (source_id) ON DELETE CASCADE,
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id) ON DELETE CASCADE,
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id) ON DELETE CASCADE,
  command_fingerprint TEXT,
  created_at_ms INTEGER NOT NULL,
  origin_run_id TEXT CHECK (origin_run_id IS NULL OR typed_kind IN ('PLAIN', 'TASK_OUTCOME_V1'))
);
INSERT INTO se_user_command_receipts (
  accepted_seq, command_id, feedback_id, typed_kind, source_id, source_revision_id,
  evidence_span_id, command_fingerprint, created_at_ms, origin_run_id
)
SELECT accepted_seq, command_id, feedback_id, typed_kind, source_id, source_revision_id,
       evidence_span_id, command_fingerprint, created_at_ms, origin_run_id
FROM se_user_command_receipts_v52;
DROP TABLE se_user_command_receipts_v52;
PRAGMA legacy_alter_table = OFF;
CREATE INDEX se_user_command_receipts_source ON se_user_command_receipts (source_id, accepted_seq);


CREATE TABLE se_portable_origins_v53 (
  portable_origin_id TEXT PRIMARY KEY CHECK (
    length(portable_origin_id) = 43 AND portable_origin_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  origin_class TEXT NOT NULL CHECK (origin_class IN (
    'AGENT', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB', 'CAPABILITY_OUTPUT', 'COGNITION_DERIVATION'
  )),
  source_kind TEXT CHECK (source_kind IN (
    'AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB', 'CAPABILITY_OUTPUT'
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
    (origin_class IN ('FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB', 'CAPABILITY_OUTPUT')
      AND source_kind = origin_class AND agent_type IS NULL AND surface IS NULL
      AND reader_version IS NULL AND capture_origin IS NULL)
    OR
    (origin_class = 'COGNITION_DERIVATION' AND source_kind IS NULL
      AND agent_type IS NULL AND surface IS NULL AND reader_version IS NULL AND capture_origin IS NULL)
  )
);
INSERT INTO se_portable_origins_v53 SELECT * FROM se_portable_origins;
DROP TABLE se_portable_origins;
ALTER TABLE se_portable_origins_v53 RENAME TO se_portable_origins;

CREATE TABLE cg_problem_threads (
  problem_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  command_id TEXT NOT NULL UNIQUE REFERENCES se_user_command_receipts (command_id),
  question TEXT CHECK (question IS NULL OR length(CAST(question AS BLOB)) BETWEEN 1 AND 16384),
  goal_source_id TEXT REFERENCES se_sources (source_id),
  goal_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  goal_evidence_span_id TEXT REFERENCES se_evidence_spans (evidence_span_id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'WAITING_EVIDENCE', 'RESOLVED', 'PAUSED', 'CLOSED')),
  latest_episode_id TEXT,
  open_variables_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(open_variables_json) AND json_type(open_variables_json) = 'array'
    AND length(CAST(open_variables_json AS BLOB)) <= 8192
  ),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK ((goal_source_id IS NULL) = (goal_source_revision_id IS NULL)
    AND (goal_source_id IS NULL) = (goal_evidence_span_id IS NULL))
);
CREATE INDEX cg_problem_threads_user_updated ON cg_problem_threads (user_id, updated_at_ms DESC, problem_id);
CREATE INDEX cg_problem_threads_goal_source ON cg_problem_threads (goal_source_id, problem_id);

CREATE TABLE cg_problem_source_refs (
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id),
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 19),
  PRIMARY KEY (problem_id, ordinal),
  UNIQUE (problem_id, evidence_span_id)
);
CREATE INDEX cg_problem_source_refs_source ON cg_problem_source_refs (source_id, problem_id);

CREATE TABLE ac_executions (
  execution_id TEXT PRIMARY KEY,
  invocation_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id),
  caller_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*'),
  origin_kind TEXT NOT NULL CHECK (origin_kind = 'WORKSHOP'),
  method_kind TEXT NOT NULL CHECK (method_kind = 'BUILTIN_BASELINE'),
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
  step_cursor INTEGER NOT NULL CHECK (step_cursor BETWEEN 1 AND 6),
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
  CHECK ((claim_token IS NULL) = (lease_until_ms IS NULL)),
  UNIQUE (caller_key, request_id),
  CHECK ((output_source_id IS NULL) = (output_source_revision_id IS NULL)),
  CHECK ((state = 'WAITING_OBSERVATION') = (observation_request_ref IS NOT NULL)),
  CHECK ((state IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'INVALIDATED')) = (terminal_at_ms IS NOT NULL))
);
CREATE INDEX ac_executions_problem_created ON ac_executions (problem_id, created_at_ms DESC, execution_id);
CREATE INDEX ac_executions_due ON ac_executions (state, step_cursor, due_at_ms, execution_id);
CREATE INDEX ac_executions_output_source ON ac_executions (output_source_id, execution_id);

CREATE UNIQUE INDEX ac_one_open_problem ON ac_executions (problem_id) WHERE state IN ('ACCEPTED','RUNNING','WAITING_OBSERVATION','INTERRUPTED_UNKNOWN');

CREATE TABLE cg_problem_episodes (
  episode_id TEXT PRIMARY KEY,
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id) ON DELETE CASCADE,
  origin_kind TEXT NOT NULL CHECK (origin_kind = 'WORKSHOP'),
  origin_key TEXT NOT NULL,
  input_cut_digest TEXT NOT NULL CHECK (length(input_cut_digest) = 64 AND input_cut_digest NOT GLOB '*[^0-9a-f]*'),
  execution_id TEXT NOT NULL UNIQUE REFERENCES ac_executions (execution_id),
  independence_group TEXT NOT NULL,
  output_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  outcome_state TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (outcome_state IN ('SATISFIED', 'UNSATISFIED', 'UNKNOWN')),
  observability TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (observability IN ('OBSERVED', 'PARTIAL', 'UNKNOWN')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (origin_kind, origin_key)
);
CREATE INDEX cg_problem_episodes_problem_created ON cg_problem_episodes (problem_id, created_at_ms DESC, episode_id);
CREATE INDEX cg_problem_episodes_output_source ON cg_problem_episodes (output_source_revision_id, episode_id);

CREATE TABLE cg_problem_outcomes (
  command_id TEXT PRIMARY KEY REFERENCES se_user_command_receipts (command_id),
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id),
  episode_id TEXT NOT NULL REFERENCES cg_problem_episodes (episode_id),
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id),
  outcome_state TEXT NOT NULL CHECK (outcome_state IN ('SATISFIED', 'UNSATISFIED', 'UNKNOWN')),
  evidence_source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id),
  accepted_revision INTEGER NOT NULL CHECK (accepted_revision >= 1),
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX cg_problem_outcomes_episode_created ON cg_problem_outcomes (episode_id, created_at_ms DESC);

CREATE TABLE ac_execution_steps (
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id) ON DELETE CASCADE,
  node_id INTEGER NOT NULL CHECK (node_id BETWEEN 1 AND 6),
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
CREATE INDEX ac_execution_steps_effect ON ac_execution_steps (effect_ref, execution_id);

CREATE TABLE ac_continuation_cuts (
  cut_id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence = 1),
  parent_cut_id TEXT REFERENCES ac_continuation_cuts (cut_id),
  parent_cut_digest TEXT NOT NULL CHECK (length(parent_cut_digest) = 64 AND parent_cut_digest NOT GLOB '*[^0-9a-f]*'),
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*'),
  permission_id TEXT NOT NULL,
  permission_generation INTEGER NOT NULL CHECK (permission_generation >= 1),
  request_id TEXT NOT NULL,
  request_ref TEXT NOT NULL,
  source_refs_json TEXT NOT NULL CHECK (json_valid(source_refs_json) AND length(CAST(source_refs_json AS BLOB)) <= 16384),
  cut_digest TEXT NOT NULL CHECK (length(cut_digest) = 64 AND cut_digest NOT GLOB '*[^0-9a-f]*'),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (execution_id, sequence),
  UNIQUE (execution_id, request_id),
  UNIQUE (execution_id, request_ref)
);

CREATE TABLE ac_model_attempts (
  attempt_id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id) ON DELETE CASCADE,
  node_id INTEGER NOT NULL CHECK (node_id IN (3, 5)),
  attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
  input_digest TEXT NOT NULL CHECK (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
  profile_id TEXT NOT NULL,
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  permission_id TEXT NOT NULL,
  permission_generation INTEGER NOT NULL CHECK (permission_generation >= 1),
  state TEXT NOT NULL CHECK (state IN ('RESERVED', 'SENT', 'RESULT_COMMITTED', 'SENT_RESULT_UNKNOWN', 'FAILED')),
  usage_json TEXT CHECK (usage_json IS NULL OR (json_valid(usage_json) AND length(CAST(usage_json AS BLOB)) <= 4096)),
  result_json TEXT CHECK (result_json IS NULL OR (json_valid(result_json) AND length(CAST(result_json AS BLOB)) <= 1048576)),
  failure_code TEXT,
  sent_at_ms INTEGER,
  settled_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (execution_id, node_id, attempt_no),
  CHECK (state <> 'RESULT_COMMITTED' OR settled_at_ms IS NOT NULL)
);
CREATE INDEX ac_model_attempts_state ON ac_model_attempts (state, created_at_ms, attempt_id);

CREATE TABLE se_capability_output_receipts (
  source_id TEXT PRIMARY KEY REFERENCES se_sources (source_id),
  source_revision_id TEXT NOT NULL UNIQUE REFERENCES se_source_revisions (source_revision_id),
  evidence_span_id TEXT NOT NULL UNIQUE REFERENCES se_evidence_spans (evidence_span_id),
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id),
  node_id INTEGER NOT NULL CHECK (node_id IN (4, 6)),
  method_version TEXT NOT NULL,
  method_digest TEXT NOT NULL CHECK (length(method_digest) = 64 AND method_digest NOT GLOB '*[^0-9a-f]*'),
  input_cut_digest TEXT NOT NULL CHECK (length(input_cut_digest) = 64 AND input_cut_digest NOT GLOB '*[^0-9a-f]*'),
  input_refs_json TEXT NOT NULL CHECK (json_valid(input_refs_json) AND length(CAST(input_refs_json AS BLOB)) <= 16384),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (execution_id, node_id)
);
CREATE TABLE cg_problem_observation_requests (
  request_ref TEXT PRIMARY KEY REFERENCES se_evidence_spans (evidence_span_id),
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id),
  execution_id TEXT NOT NULL UNIQUE REFERENCES ac_executions (execution_id),
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'ANSWERED', 'INVALIDATED')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE se_portable_capability_outputs (
  source_id TEXT PRIMARY KEY REFERENCES se_sources (source_id),
  method_version TEXT NOT NULL CHECK (length(method_version) BETWEEN 1 AND 128),
  method_digest TEXT NOT NULL CHECK (length(method_digest) = 64 AND method_digest NOT GLOB '*[^0-9a-f]*'),
  input_refs_json TEXT NOT NULL CHECK (json_valid(input_refs_json) AND json_type(input_refs_json) = 'array'
    AND json_array_length(input_refs_json) BETWEEN 1 AND 64 AND length(CAST(input_refs_json AS BLOB)) <= 16384)
);

-- Context pack consumer union; pre-existing rows keep their exact AGENT_RUN identity.
CREATE TABLE ct_context_packs_next (
  pack_id TEXT PRIMARY KEY,
  pack_identity TEXT NOT NULL UNIQUE,
  request_identity TEXT NOT NULL UNIQUE,
  consumer_kind TEXT NOT NULL DEFAULT 'AGENT_RUN' CHECK (consumer_kind IN ('AGENT_RUN', 'WORKSHOP_ANALYSIS')),
  command_id TEXT REFERENCES se_user_command_receipts (command_id),
  problem_id TEXT REFERENCES cg_problem_threads (problem_id),
  execution_id TEXT REFERENCES ac_executions (execution_id),
  run_id TEXT,
  exposure_id TEXT UNIQUE,
  agent_registration_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT,
  agent_session_generation INTEGER CHECK (agent_session_generation >= 1),
  native_session_id TEXT,
  native_turn_id TEXT,
  context_permission_generation INTEGER CHECK (context_permission_generation >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  cognition_watermark INTEGER NOT NULL CHECK (cognition_watermark >= 0),
  renderer_version TEXT NOT NULL,
  rendered_content TEXT NOT NULL,
  truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
  evaluated_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  invalidated_at_ms INTEGER,
  invalidation_reason TEXT,
  legacy INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0, 1)),
  evidence_answer_state TEXT NOT NULL DEFAULT 'UNAVAILABLE_HISTORICAL' CHECK (evidence_answer_state IN (
    'ANSWER', 'ABSTAIN', 'EVIDENCE_LIST_ONLY', 'UNAVAILABLE_HISTORICAL'
  )),
  evidence_answer_reason_code TEXT CHECK (evidence_answer_reason_code IS NULL OR evidence_answer_reason_code IN (
    'INSUFFICIENT_EVIDENCE', 'NO_EVIDENCE', 'QUESTION_UNAVAILABLE',
    'PROFILE_UNAVAILABLE', 'PERMISSION_REQUIRED', 'QUALIFICATION_REQUIRED',
    'QUALIFICATION_EXPIRED', 'OWNER_STALE', 'OUTPUT_BUDGET', 'MODEL_FAILURE'
  )),
  evidence_qualification_id TEXT,
  evidence_binding_digest TEXT CHECK (evidence_binding_digest IS NULL OR (
    length(evidence_binding_digest) = 64 AND evidence_binding_digest NOT GLOB '*[^0-9a-f]*'
  )),
  evidence_retrieval_mode TEXT CHECK (evidence_retrieval_mode IS NULL OR (
    evidence_retrieval_mode GLOB 'L[01]V[01]N[01]R[01]' AND length(evidence_retrieval_mode) = 8
  )),
  evidence_permission_id TEXT,
  evidence_permission_generation INTEGER CHECK (evidence_permission_generation IS NULL OR evidence_permission_generation >= 1)
, expires_at_ms INTEGER,
  CHECK (
    (consumer_kind = 'AGENT_RUN' AND command_id IS NULL AND problem_id IS NULL AND execution_id IS NULL
      AND run_id IS NOT NULL AND exposure_id IS NOT NULL AND agent_registration_id IS NOT NULL
      AND connector_installation_id IS NOT NULL AND agent_session_generation IS NOT NULL
      AND native_session_id IS NOT NULL AND native_turn_id IS NOT NULL
      AND context_permission_generation IS NOT NULL)
    OR
    (consumer_kind = 'WORKSHOP_ANALYSIS' AND command_id IS NOT NULL AND problem_id IS NOT NULL
      AND execution_id IS NOT NULL AND run_id IS NULL AND exposure_id IS NULL
      AND agent_registration_id IS NULL AND connector_installation_id IS NULL
      AND agent_session_generation IS NULL AND native_session_id IS NULL
      AND native_turn_id IS NULL AND context_permission_generation IS NULL)
  )
);
DROP TRIGGER ct_context_evidence_answer_claims_exact_insert;
DROP TRIGGER ct_p5_render_receipt_current;
INSERT INTO ct_context_packs_next (pack_id, pack_identity, request_identity, run_id, exposure_id, agent_registration_id, connector_installation_id, agent_session_generation, native_session_id, native_turn_id, context_permission_generation, deletion_generation_observed, cognition_watermark, renderer_version, rendered_content, truncated, evaluated_at_ms, created_at_ms, invalidated_at_ms, invalidation_reason, legacy, evidence_answer_state, evidence_answer_reason_code, evidence_qualification_id, evidence_binding_digest, evidence_retrieval_mode, evidence_permission_id, evidence_permission_generation, expires_at_ms) SELECT pack_id, pack_identity, request_identity, run_id, exposure_id, agent_registration_id, connector_installation_id, agent_session_generation, native_session_id, native_turn_id, context_permission_generation, deletion_generation_observed, cognition_watermark, renderer_version, rendered_content, truncated, evaluated_at_ms, created_at_ms, invalidated_at_ms, invalidation_reason, legacy, evidence_answer_state, evidence_answer_reason_code, evidence_qualification_id, evidence_binding_digest, evidence_retrieval_mode, evidence_permission_id, evidence_permission_generation, expires_at_ms FROM ct_context_packs;
DROP TABLE ct_context_packs;
ALTER TABLE ct_context_packs_next RENAME TO ct_context_packs;
CREATE INDEX ct_context_packs_expiry ON ct_context_packs (expires_at_ms, pack_id);
CREATE INDEX ct_context_packs_retention ON ct_context_packs (created_at_ms, pack_id);
CREATE INDEX ct_context_packs_run_idx ON ct_context_packs (run_id, created_at_ms, pack_id);
CREATE TRIGGER ct_context_packs_evidence_answer_immutable
BEFORE UPDATE OF evidence_answer_state, evidence_answer_reason_code,
  evidence_qualification_id, evidence_binding_digest, evidence_retrieval_mode,
  evidence_permission_id, evidence_permission_generation ON ct_context_packs
BEGIN
  SELECT RAISE(ABORT, 'Context Evidence Answer state is immutable');
END;
CREATE TRIGGER ct_context_packs_exact_evidence_qualification
BEFORE INSERT ON ct_context_packs
WHEN NEW.evidence_answer_state IN ('ANSWER', 'ABSTAIN') AND NOT EXISTS (
  SELECT 1 FROM ct_evidence_qa_qualifications AS qualification
  WHERE qualification.qualification_id = NEW.evidence_qualification_id
    AND qualification.binding_digest = NEW.evidence_binding_digest
    AND qualification.retrieval_mode = NEW.evidence_retrieval_mode
)
BEGIN
  SELECT RAISE(ABORT, 'Context Evidence Answer qualification does not match');
END;
CREATE TRIGGER ct_context_packs_fixed_expiry
BEFORE INSERT ON ct_context_packs
WHEN NEW.expires_at_ms IS NULL OR NEW.expires_at_ms <= NEW.created_at_ms
BEGIN SELECT RAISE(ABORT, 'Context Pack requires a fixed expiry'); END;
CREATE TRIGGER ct_context_packs_live_evidence_answer
BEFORE INSERT ON ct_context_packs
WHEN NEW.evidence_answer_state = 'UNAVAILABLE_HISTORICAL' OR NOT (
  (NEW.evidence_answer_state = 'ANSWER'
    AND NEW.evidence_answer_reason_code IS NULL
    AND NEW.evidence_qualification_id IS NOT NULL
    AND NEW.evidence_binding_digest IS NOT NULL
    AND NEW.evidence_retrieval_mode IS NOT NULL
    AND NEW.evidence_permission_id IS NOT NULL
    AND NEW.evidence_permission_generation IS NOT NULL)
  OR
  (NEW.evidence_answer_state = 'ABSTAIN'
    AND NEW.evidence_answer_reason_code = 'INSUFFICIENT_EVIDENCE'
    AND NEW.evidence_qualification_id IS NOT NULL
    AND NEW.evidence_binding_digest IS NOT NULL
    AND NEW.evidence_retrieval_mode IS NOT NULL
    AND NEW.evidence_permission_id IS NOT NULL
    AND NEW.evidence_permission_generation IS NOT NULL)
  OR
  (NEW.evidence_answer_state = 'EVIDENCE_LIST_ONLY'
    AND NEW.evidence_answer_reason_code IS NOT NULL
    AND NEW.evidence_answer_reason_code <> 'INSUFFICIENT_EVIDENCE'
    AND NEW.evidence_qualification_id IS NULL
    AND NEW.evidence_binding_digest IS NULL
    AND NEW.evidence_retrieval_mode IS NULL
    AND NEW.evidence_permission_id IS NULL
    AND NEW.evidence_permission_generation IS NULL)
)
BEGIN
  SELECT RAISE(ABORT, 'invalid live Context Evidence Answer state');
END;
CREATE TRIGGER ct_p5_decision_binding_invalidated AFTER UPDATE OF invalidated_at_ms ON ct_context_packs
WHEN NEW.invalidated_at_ms IS NOT NULL
BEGIN
  UPDATE ct_p5_decision_pack_bindings SET invalidated_at_ms = NEW.invalidated_at_ms WHERE pack_id = NEW.pack_id;
END;
CREATE INDEX ct_context_packs_workshop ON ct_context_packs (execution_id, created_at_ms DESC, pack_id) WHERE consumer_kind = 'WORKSHOP_ANALYSIS';
ALTER TABLE ct_context_selection_frames ADD COLUMN consumer_kind TEXT NOT NULL DEFAULT 'AGENT_RUN' CHECK (
  (consumer_kind = 'AGENT_RUN' AND json_extract(query_binding_json, '$.kind') IN ('EXACT_SOURCE', 'UNAVAILABLE'))
  OR (consumer_kind = 'WORKSHOP_ANALYSIS' AND json_extract(query_binding_json, '$.kind') = 'WORKSHOP_EXACT_SOURCE')
);
CREATE TRIGGER ct_selection_frame_consumer_matches BEFORE INSERT ON ct_context_selection_frames
WHEN NOT EXISTS (SELECT 1 FROM ct_context_packs AS pack WHERE pack.pack_id = NEW.pack_id AND pack.consumer_kind = NEW.consumer_kind)
BEGIN SELECT RAISE(ABORT, 'Context selection frame consumer mismatch'); END;

-- Persist the policy-disabled routes used by the canonical Context selector.
DROP TRIGGER ct_context_retrieval_traces_live_insert;
CREATE TABLE ct_context_retrieval_traces_next (
  pack_id TEXT PRIMARY KEY REFERENCES ct_context_packs(pack_id) ON DELETE CASCADE,
  evaluated_at_ms INTEGER NOT NULL,
  cognition_watermark INTEGER NOT NULL CHECK (cognition_watermark >= 0),
  context_watermark INTEGER NOT NULL CHECK (context_watermark >= 0),
  eligibility_digest TEXT CHECK (eligibility_digest IS NULL OR (
    length(eligibility_digest) = 64 AND eligibility_digest NOT GLOB '*[^0-9a-f]*'
  )),
  deletion_generation INTEGER CHECK (deletion_generation IS NULL OR deletion_generation >= 0),
  eligible_count INTEGER NOT NULL CHECK (eligible_count >= 0),
  rejection_counts_json TEXT CHECK (
    rejection_counts_json IS NULL OR (
      json_valid(rejection_counts_json)
      AND json_type(rejection_counts_json) = 'object'
      AND json_remove(
        rejection_counts_json,
        '$.DELIVERY_DENIED', '$.INFLUENCE_NOT_RETRIEVAL',
        '$.NOT_YET_EFFECTIVE', '$.TEMPORALLY_EXPIRED'
      ) = '{}'
      AND COALESCE(json_type(rejection_counts_json, '$.DELIVERY_DENIED'), '') = 'integer'
      AND json_extract(rejection_counts_json, '$.DELIVERY_DENIED') >= 0
      AND COALESCE(json_type(rejection_counts_json, '$.INFLUENCE_NOT_RETRIEVAL'), '') = 'integer'
      AND json_extract(rejection_counts_json, '$.INFLUENCE_NOT_RETRIEVAL') >= 0
      AND COALESCE(json_type(rejection_counts_json, '$.NOT_YET_EFFECTIVE'), '') = 'integer'
      AND json_extract(rejection_counts_json, '$.NOT_YET_EFFECTIVE') >= 0
      AND COALESCE(json_type(rejection_counts_json, '$.TEMPORALLY_EXPIRED'), '') = 'integer'
      AND json_extract(rejection_counts_json, '$.TEMPORALLY_EXPIRED') >= 0
    )
  ),
  lexical_candidate_count INTEGER NOT NULL CHECK (lexical_candidate_count >= 0),
  lexical_state TEXT NOT NULL CHECK (
    lexical_state IN ('USED', 'NOT_USED_EMPTY_QUERY', 'UNAVAILABLE_HISTORICAL')
  ),
  vector_candidate_count INTEGER NOT NULL CHECK (vector_candidate_count >= 0),
  vector_state TEXT NOT NULL CHECK (vector_state IN (
    'USED', 'DISABLED_EMPTY_QUERY', 'DISABLED_PERMISSION', 'DISABLED_INDEX',
    'DISABLED_FAILURE', 'DISABLED_STALE', 'DISABLED_CAPACITY', 'DISABLED_POLICY', 'UNAVAILABLE_HISTORICAL'
  )),
  relation_candidate_count INTEGER NOT NULL CHECK (relation_candidate_count >= 0),
  relation_state TEXT NOT NULL CHECK (relation_state IN (
    'USED', 'NOT_USED_NO_SEEDS', 'NOT_USED_NO_MATCHES', 'UNAVAILABLE_HISTORICAL'
  )),
  rerank_candidate_count INTEGER NOT NULL CHECK (rerank_candidate_count >= 0),
  rerank_state TEXT NOT NULL CHECK (rerank_state IN (
    'USED', 'NOT_USED_NO_CANDIDATES', 'NOT_USED_EMPTY_QUERY',
    'DISABLED_PROFILE', 'DISABLED_PERMISSION',
    'DISABLED_PROVENANCE', 'DISABLED_DEADLINE',
    'DISABLED_FAILURE', 'DISABLED_STALE', 'DISABLED_POLICY', 'UNAVAILABLE_HISTORICAL'
  )),
  rerank_receipt_json TEXT CHECK (rerank_receipt_json IS NULL OR (
    json_valid(rerank_receipt_json)
    AND json_type(rerank_receipt_json) = 'object'
    AND json_remove(
      rerank_receipt_json,
      '$.profileId', '$.profileGeneration', '$.permissionId', '$.permissionGeneration',
      '$.destinationFingerprint', '$.capabilityFingerprint', '$.candidateDigest'
    ) = '{}'
    AND length(json_extract(rerank_receipt_json, '$.profileId')) > 0
    AND json_type(rerank_receipt_json, '$.profileGeneration') = 'integer'
    AND json_extract(rerank_receipt_json, '$.profileGeneration') > 0
    AND length(json_extract(rerank_receipt_json, '$.permissionId')) > 0
    AND json_type(rerank_receipt_json, '$.permissionGeneration') = 'integer'
    AND json_extract(rerank_receipt_json, '$.permissionGeneration') > 0
    AND length(json_extract(rerank_receipt_json, '$.destinationFingerprint')) = 71
    AND json_extract(rerank_receipt_json, '$.destinationFingerprint') GLOB 'sha256:[0-9a-f]*'
    AND substr(json_extract(rerank_receipt_json, '$.destinationFingerprint'), 8) NOT GLOB '*[^0-9a-f]*'
    AND length(json_extract(rerank_receipt_json, '$.capabilityFingerprint')) = 71
    AND json_extract(rerank_receipt_json, '$.capabilityFingerprint') GLOB 'sha256:[0-9a-f]*'
    AND substr(json_extract(rerank_receipt_json, '$.capabilityFingerprint'), 8) NOT GLOB '*[^0-9a-f]*'
    AND length(json_extract(rerank_receipt_json, '$.candidateDigest')) = 64
    AND json_extract(rerank_receipt_json, '$.candidateDigest') NOT GLOB '*[^0-9a-f]*'
  )),
  vector_receipt_json TEXT CHECK (vector_receipt_json IS NULL OR json_valid(vector_receipt_json)),
  CHECK (rerank_state <> 'USED' OR rerank_receipt_json IS NOT NULL)
);

INSERT INTO ct_context_retrieval_traces_next (pack_id, evaluated_at_ms, cognition_watermark, context_watermark, eligibility_digest, deletion_generation, eligible_count, rejection_counts_json, lexical_candidate_count, lexical_state, vector_candidate_count, vector_state, relation_candidate_count, relation_state, rerank_candidate_count, rerank_state, rerank_receipt_json, vector_receipt_json) SELECT pack_id, evaluated_at_ms, cognition_watermark, context_watermark, eligibility_digest, deletion_generation, eligible_count, rejection_counts_json, lexical_candidate_count, lexical_state, vector_candidate_count, vector_state, relation_candidate_count, relation_state, rerank_candidate_count, rerank_state, rerank_receipt_json, vector_receipt_json FROM ct_context_retrieval_traces;
DROP TABLE ct_context_retrieval_traces;
ALTER TABLE ct_context_retrieval_traces_next RENAME TO ct_context_retrieval_traces;
CREATE TRIGGER ct_context_retrieval_traces_live_insert
BEFORE INSERT ON ct_context_retrieval_traces
WHEN NEW.eligibility_digest IS NULL
  OR NEW.deletion_generation IS NULL
  OR NEW.rejection_counts_json IS NULL
  OR NEW.lexical_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.vector_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.relation_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.rerank_state = 'UNAVAILABLE_HISTORICAL'
  OR (NEW.vector_state = 'USED') <> (NEW.vector_receipt_json IS NOT NULL)
  OR (NEW.rerank_state = 'USED') <> (NEW.rerank_receipt_json IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'live retrieval snapshot and execution receipts must match their states');
END;

CREATE TRIGGER ct_context_retrieval_traces_immutable
BEFORE UPDATE ON ct_context_retrieval_traces
BEGIN
  SELECT RAISE(ABORT, 'retrieval trace is immutable');
END;

CREATE TRIGGER ct_context_evidence_answer_claims_exact_insert
BEFORE INSERT ON ct_context_evidence_answer_claims
WHEN NOT EXISTS (
  SELECT 1 FROM ct_context_packs AS pack
  WHERE pack.pack_id = NEW.pack_id AND pack.evidence_answer_state = 'ANSWER'
)
BEGIN SELECT RAISE(ABORT, 'Evidence Answer claims require an ANSWER pack'); END;

CREATE TRIGGER ct_p5_render_receipt_current BEFORE INSERT ON ct_p5_render_receipts
WHEN NOT EXISTS (
  SELECT 1 FROM ct_p5_decision_frames AS frame
  JOIN ct_context_packs AS pack ON pack.pack_id = frame.pack_id
  WHERE frame.pack_id = NEW.pack_id AND frame.block_id = NEW.block_id
    AND pack.invalidated_at_ms IS NULL AND pack.expires_at_ms > NEW.rendered_at_ms
)
BEGIN SELECT RAISE(ABORT, 'Decision render requires a current exact block'); END;

UPDATE sl_schema_metadata SET schema_version = 53
WHERE metadata_id = 1 AND schema_version = 52;
