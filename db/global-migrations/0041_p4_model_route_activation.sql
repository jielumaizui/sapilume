-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P4-05: UserControl owns LLM activation provenance, not a second active pointer.
CREATE TABLE uc_model_role_activation (
  model_role TEXT PRIMARY KEY CHECK (model_role = 'LLM'),
  activation_revision INTEGER NOT NULL CHECK (activation_revision >= 0),
  switch_revision INTEGER NOT NULL DEFAULT 0 CHECK (switch_revision >= 0),
  origin TEXT NOT NULL CHECK (origin IN ('MANUAL', 'EVOLUTION')),
  origin_activation_id TEXT,
  manual_base_profile_id TEXT REFERENCES uc_cognition_model_profiles (profile_id),
  manual_base_generation INTEGER CHECK (manual_base_generation IS NULL OR manual_base_generation >= 1),
  CHECK ((origin = 'MANUAL') = (origin_activation_id IS NULL)),
  CHECK ((manual_base_profile_id IS NULL) = (manual_base_generation IS NULL))
);
INSERT INTO uc_model_role_activation (
  model_role, activation_revision, origin, origin_activation_id,
  manual_base_profile_id, manual_base_generation
)
SELECT 'LLM', 0, 'MANUAL', NULL,
  (SELECT profile_id FROM uc_cognition_model_profiles WHERE model_role = 'LLM' AND state = 'active'),
  (SELECT generation FROM uc_cognition_model_profiles WHERE model_role = 'LLM' AND state = 'active');

-- Context owns only the interval from prepare start through commit/cancel.
CREATE TABLE ct_model_route_inflight (
  exposure_id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES uc_cognition_model_profiles (profile_id),
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  started_at_ms INTEGER NOT NULL
);

-- A Run freezes physical LLM switches, while Context-only approval rebinds
-- leave this counter unchanged so its existing token remains usable.
ALTER TABLE ar_run_coordination_records
  ADD COLUMN model_switch_revision INTEGER NOT NULL DEFAULT 0 CHECK (model_switch_revision >= 0);

-- Older single-card clients could leave hidden pending profiles. Keep the two
-- newest visible backups and retire the inaccessible excess through UC's
-- existing credential cleanup owner.
CREATE TEMP TABLE p405_excess_llm_profiles AS
SELECT profile_id, credential_ref, updated_at_ms FROM (
  SELECT profile_id, credential_ref, updated_at_ms,
         row_number() OVER (ORDER BY updated_at_ms DESC, profile_id) AS position
  FROM uc_cognition_model_profiles
  WHERE model_role = 'LLM' AND state IN ('candidate', 'verified')
) WHERE position > 2;
INSERT INTO uc_credential_cleanup_operations (
  cleanup_id, service, account, owner_kind, owner_id, status, due_at_ms, created_at_ms
)
SELECT lower(hex(randomblob(16))), 'com.sapilume.cognition-model.llm', credential_ref,
       'MODEL_PROFILE', profile_id, 'PENDING', updated_at_ms, updated_at_ms
FROM p405_excess_llm_profiles WHERE credential_ref IS NOT NULL
ON CONFLICT(service, account) DO NOTHING;
UPDATE uc_cognition_model_profiles
SET state = 'retired', generation = generation + 1,
    capability_fingerprint = NULL, credential_ref = NULL, credential_fingerprint = NULL
WHERE profile_id IN (SELECT profile_id FROM p405_excess_llm_profiles);
DROP TABLE p405_excess_llm_profiles;

-- EV keeps its existing candidate, evaluation and MODEL lane owners.
PRAGMA legacy_alter_table = ON;
ALTER TABLE ev_candidates RENAME TO ev_candidates_v40;
CREATE TABLE ev_candidates (
  candidate_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  parent_candidate_id TEXT REFERENCES ev_candidates (candidate_id),
  target TEXT NOT NULL CHECK (target IN ('CONTEXT_SELECTION_V1', 'COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1', 'SAPILUME_LLM_ROUTE_V1')),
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
INSERT INTO ev_candidates SELECT * FROM ev_candidates_v40;
DROP TABLE ev_candidates_v40;
CREATE INDEX ev_candidates_target_created ON ev_candidates (target, created_at_ms DESC, candidate_id);

ALTER TABLE ev_evaluations RENAME TO ev_evaluations_v40;
CREATE TABLE ev_evaluations (
  evaluation_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  mode TEXT NOT NULL CHECK (mode IN ('OFFLINE', 'SHADOW')),
  intent TEXT NOT NULL CHECK (intent IN ('NEW_CANDIDATE', 'RENEW_ACTIVE', 'REQUALIFY_SUSPENDED')),
  target TEXT NOT NULL CHECK (target IN ('CONTEXT_SELECTION_V1', 'COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1', 'SAPILUME_LLM_ROUTE_V1')),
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
INSERT INTO ev_evaluations SELECT * FROM ev_evaluations_v40;
DROP TABLE ev_evaluations_v40;
CREATE UNIQUE INDEX ev_one_offline_evaluation ON ev_evaluations (programme_id)
  WHERE mode = 'OFFLINE' AND state IN ('PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT');
CREATE UNIQUE INDEX ev_one_live_shadow ON ev_evaluations (programme_id)
  WHERE mode = 'SHADOW' AND state IN ('QUEUED', 'RUNNING', 'AWAITING_JUDGMENT');
CREATE INDEX ev_evaluations_programme_created ON ev_evaluations (programme_id, created_at_ms DESC, evaluation_id);

ALTER TABLE ev_work RENAME TO ev_work_v40;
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
INSERT INTO ev_work SELECT * FROM ev_work_v40;
DROP TABLE ev_work_v40;
CREATE INDEX ev_work_due ON ev_work (kind, state, next_due_at_ms, work_id);

ALTER TABLE ev_model_attempts RENAME TO ev_model_attempts_v40;
CREATE TABLE ev_model_attempts (
  attempt_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES ev_work (work_id) ON DELETE CASCADE,
  unit_key TEXT NOT NULL,
  arm TEXT NOT NULL CHECK (arm IN ('BASELINE', 'CANDIDATE', 'SHARED', 'QUALIFICATION', 'PROPOSAL')),
  call_kind TEXT NOT NULL CHECK (call_kind IN ('QUERY_EMBEDDING', 'RERANK', 'EVIDENCE_QA', 'QA_QUALIFICATION', 'GUIDANCE_PROPOSAL', 'CG_INTERPRETATION', 'CG_CONSOLIDATION')),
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
INSERT INTO ev_model_attempts SELECT * FROM ev_model_attempts_v40;
DROP TABLE ev_model_attempts_v40;
CREATE INDEX ev_model_attempts_work_state ON ev_model_attempts (work_id, state, attempt_id);

PRAGMA legacy_alter_table = OFF;

UPDATE sl_schema_metadata SET schema_version = 41
WHERE metadata_id = 1 AND schema_version = 40;
