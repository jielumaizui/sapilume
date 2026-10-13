-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF

-- P6 generated task DAG: preserve existing facts while admitting bounded node identities.

PRAGMA legacy_alter_table = ON;

ALTER TABLE ac_continuation_cuts RENAME TO ac_continuation_cuts_v60;

CREATE TABLE ac_continuation_cuts (
  cut_id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 156),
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
  native_request_json TEXT CHECK (native_request_json IS NULL OR (json_valid(native_request_json) AND length(CAST(native_request_json AS BLOB)) <= 1024)),
  UNIQUE (execution_id, sequence),
  UNIQUE (execution_id, request_id),
  UNIQUE (execution_id, request_ref)
);

INSERT INTO ac_continuation_cuts (cut_id, execution_id, sequence, parent_cut_id, parent_cut_digest, payload_digest, permission_id, permission_generation, request_id, request_ref, source_refs_json, cut_digest, created_at_ms, native_request_json) SELECT cut_id, execution_id, sequence, parent_cut_id, parent_cut_digest, payload_digest, permission_id, permission_generation, request_id, request_ref, source_refs_json, cut_digest, created_at_ms, native_request_json FROM ac_continuation_cuts_v60;

DROP TABLE ac_continuation_cuts_v60;

ALTER TABLE ac_model_attempts RENAME TO ac_model_attempts_v60;

CREATE TABLE ac_model_attempts (
  attempt_id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id) ON DELETE CASCADE,
  node_id INTEGER NOT NULL CHECK (node_id BETWEEN 1 AND 156),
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

INSERT INTO ac_model_attempts (attempt_id, execution_id, node_id, attempt_no, input_digest, profile_id, profile_generation, permission_id, permission_generation, state, usage_json, result_json, failure_code, sent_at_ms, settled_at_ms, created_at_ms) SELECT attempt_id, execution_id, node_id, attempt_no, input_digest, profile_id, profile_generation, permission_id, permission_generation, state, usage_json, result_json, failure_code, sent_at_ms, settled_at_ms, created_at_ms FROM ac_model_attempts_v60;

DROP TABLE ac_model_attempts_v60;

ALTER TABLE se_capability_output_receipts RENAME TO se_capability_output_receipts_v60;

CREATE TABLE se_capability_output_receipts (
  source_id TEXT PRIMARY KEY REFERENCES se_sources (source_id),
  source_revision_id TEXT NOT NULL UNIQUE REFERENCES se_source_revisions (source_revision_id),
  evidence_span_id TEXT NOT NULL UNIQUE REFERENCES se_evidence_spans (evidence_span_id),
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id),
  node_id INTEGER NOT NULL CHECK (node_id BETWEEN 1 AND 156),
  method_version TEXT NOT NULL,
  method_digest TEXT NOT NULL CHECK (length(method_digest) = 64 AND method_digest NOT GLOB '*[^0-9a-f]*'),
  input_cut_digest TEXT NOT NULL CHECK (length(input_cut_digest) = 64 AND input_cut_digest NOT GLOB '*[^0-9a-f]*'),
  input_refs_json TEXT NOT NULL CHECK (json_valid(input_refs_json) AND length(CAST(input_refs_json AS BLOB)) <= 16384),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (execution_id, node_id)
);

INSERT INTO se_capability_output_receipts (source_id, source_revision_id, evidence_span_id, execution_id, node_id, method_version, method_digest, input_cut_digest, input_refs_json, created_at_ms) SELECT source_id, source_revision_id, evidence_span_id, execution_id, node_id, method_version, method_digest, input_cut_digest, input_refs_json, created_at_ms FROM se_capability_output_receipts_v60;

DROP TABLE se_capability_output_receipts_v60;

CREATE INDEX ac_model_attempts_state ON ac_model_attempts (state, created_at_ms, attempt_id);

-- A forward task graph can ask more than one question; only one may be open at a time.
ALTER TABLE cg_problem_observation_requests RENAME TO cg_problem_observation_requests_v60;
CREATE TABLE cg_problem_observation_requests (
  request_ref TEXT PRIMARY KEY REFERENCES se_evidence_spans (evidence_span_id),
  problem_id TEXT NOT NULL REFERENCES cg_problem_threads (problem_id),
  execution_id TEXT NOT NULL REFERENCES ac_executions (execution_id),
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'ANSWERED', 'INVALIDATED')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO cg_problem_observation_requests SELECT * FROM cg_problem_observation_requests_v60;
DROP TABLE cg_problem_observation_requests_v60;
CREATE UNIQUE INDEX cg_problem_observation_open_execution ON cg_problem_observation_requests (execution_id) WHERE state = 'OPEN';

PRAGMA legacy_alter_table = OFF;

UPDATE sl_schema_metadata SET schema_version = 61 WHERE metadata_id = 1;
