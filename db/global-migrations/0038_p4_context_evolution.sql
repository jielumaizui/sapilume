-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P4-02: one disabled, local Evolution owner; no grant, candidate, or policy is inferred.
PRAGMA legacy_alter_table = ON;
ALTER TABLE dl_data_use_generations RENAME TO dl_data_use_generations_v37;
CREATE TABLE dl_data_use_generations (
  use_kind TEXT PRIMARY KEY CHECK (use_kind IN (
    'NEW_CONVERSATION_CAPTURE', 'CONVERSATION_HISTORY_READ', 'NEW_FILE_IMPORT',
    'MODEL_PROCESSING', 'CONTEXT_DELIVERY', 'DIRECTORY_SYNC',
    'USER_COMMAND_CAPTURE', 'EVOLUTION_ANALYSIS'
  )),
  current_generation INTEGER NOT NULL CHECK (current_generation >= 0),
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
SELECT use_kind, current_generation, updated_at_ms FROM dl_data_use_generations_v37;
INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
VALUES ('EVOLUTION_ANALYSIS', 0, 0);

ALTER TABLE dl_data_use_grants RENAME TO dl_data_use_grants_v37;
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
FROM dl_data_use_grants_v37;
DROP TABLE dl_data_use_grants_v37;
DROP TABLE dl_data_use_generations_v37;
PRAGMA legacy_alter_table = OFF;
CREATE INDEX dl_data_use_grants_matching ON dl_data_use_grants (use_kind, state, user_id);

PRAGMA legacy_alter_table = ON;
ALTER TABLE se_user_command_receipts RENAME TO se_user_command_receipts_v37;
CREATE TABLE se_user_command_receipts (
  accepted_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL UNIQUE,
  feedback_id TEXT,
  typed_kind TEXT NOT NULL CHECK (typed_kind IN ('PLAIN', 'TASK_OUTCOME_V1', 'PAIRED_COMPARISON_V1', 'ACCEPTABILITY_V1', 'NUDGE_FEEDBACK_V1')),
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
FROM se_user_command_receipts_v37;
DROP TABLE se_user_command_receipts_v37;
PRAGMA legacy_alter_table = OFF;
CREATE INDEX se_user_command_receipts_source ON se_user_command_receipts (source_id, accepted_seq);

CREATE TABLE ev_programme (
  user_id TEXT PRIMARY KEY REFERENCES uc_users (user_id),
  programme_id TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  scan_se_seq INTEGER NOT NULL DEFAULT 0 CHECK (scan_se_seq >= 0),
  scan_ar_seq INTEGER NOT NULL DEFAULT 0 CHECK (scan_ar_seq >= 0),
  scan_ct_seq INTEGER NOT NULL DEFAULT 0 CHECK (scan_ct_seq >= 0),
  scan_grant_digest TEXT NOT NULL DEFAULT '',
  command_generation INTEGER NOT NULL DEFAULT 0 CHECK (command_generation >= 0),
  last_analysis_day TEXT,
  last_analysis_unit_count INTEGER NOT NULL DEFAULT 0 CHECK (last_analysis_unit_count >= 0),
  budget_day TEXT,
  budget_attempts INTEGER NOT NULL DEFAULT 0 CHECK (budget_attempts >= 0),
  next_due_at_ms INTEGER,
  scan_claim_token TEXT,
  scan_lease_until_ms INTEGER,
  scan_failures INTEGER NOT NULL DEFAULT 0 CHECK (scan_failures BETWEEN 0 AND 3),
  scan_error_code TEXT,
  last_safety_command_id TEXT,
  last_safety_fingerprint TEXT,
  last_safety_result_revision INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK ((scan_claim_token IS NULL) = (scan_lease_until_ms IS NULL)),
  CHECK ((last_safety_command_id IS NULL) = (last_safety_fingerprint IS NULL)
    AND (last_safety_command_id IS NULL) = (last_safety_result_revision IS NULL))
);

CREATE TABLE ev_signals (
  signal_id INTEGER PRIMARY KEY AUTOINCREMENT,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id) ON DELETE CASCADE,
  source_owner TEXT NOT NULL CHECK (source_owner IN ('SE', 'AR', 'CT', 'CG')),
  source_id TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  source_version TEXT NOT NULL,
  kind TEXT NOT NULL,
  feedback_id TEXT NOT NULL,
  policy_ref TEXT,
  observed_at_ms INTEGER NOT NULL,
  received_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  UNIQUE (source_owner, source_ref, source_version, kind)
);
CREATE INDEX ev_signals_policy_observed ON ev_signals (policy_ref, observed_at_ms, signal_id);
CREATE INDEX ev_signals_expiry ON ev_signals (expires_at_ms, signal_id);
CREATE INDEX ev_signals_programme_feedback ON ev_signals (programme_id, feedback_id, signal_id);
CREATE INDEX ev_signals_source ON ev_signals (source_id, signal_id);

CREATE TABLE ev_candidates (
  candidate_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  parent_candidate_id TEXT REFERENCES ev_candidates (candidate_id),
  target TEXT NOT NULL CHECK (target IN ('CONTEXT_SELECTION_V1')),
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
CREATE INDEX ev_candidates_target_created ON ev_candidates (target, created_at_ms DESC, candidate_id);

CREATE TABLE ev_evaluations (
  evaluation_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  mode TEXT NOT NULL CHECK (mode IN ('OFFLINE', 'SHADOW')),
  intent TEXT NOT NULL CHECK (intent IN ('NEW_CANDIDATE', 'RENEW_ACTIVE', 'REQUALIFY_SUSPENDED')),
  target TEXT NOT NULL CHECK (target IN ('CONTEXT_SELECTION_V1')),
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
CREATE UNIQUE INDEX ev_one_offline_evaluation ON ev_evaluations (programme_id)
  WHERE mode = 'OFFLINE' AND state IN ('PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT');
CREATE UNIQUE INDEX ev_one_live_shadow ON ev_evaluations (programme_id)
  WHERE mode = 'SHADOW' AND state IN ('QUEUED', 'RUNNING', 'AWAITING_JUDGMENT');
CREATE INDEX ev_evaluations_programme_created ON ev_evaluations (programme_id, created_at_ms DESC, evaluation_id);

CREATE TABLE ev_evaluation_units (
  evaluation_id TEXT NOT NULL REFERENCES ev_evaluations (evaluation_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 99),
  unit_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  split TEXT NOT NULL CHECK (split IN ('TRAINING', 'VERIFICATION')),
  refs_json TEXT NOT NULL CHECK (json_valid(refs_json)),
  baseline_result_json TEXT CHECK (baseline_result_json IS NULL OR (json_valid(baseline_result_json) AND length(CAST(baseline_result_json AS BLOB)) <= 32768)),
  candidate_result_json TEXT CHECK (candidate_result_json IS NULL OR (json_valid(candidate_result_json) AND length(CAST(candidate_result_json AS BLOB)) <= 32768)),
  blind_left_arm TEXT CHECK (blind_left_arm IS NULL OR blind_left_arm IN ('BASELINE', 'CANDIDATE')),
  judgment_ref TEXT,
  judgment_kind TEXT,
  invalidation_reason TEXT,
  PRIMARY KEY (evaluation_id, ordinal),
  UNIQUE (evaluation_id, unit_id)
);
CREATE INDEX ev_units_group ON ev_evaluation_units (evaluation_id, split, group_id, ordinal);

CREATE TABLE ev_dependencies (
  evaluation_id TEXT NOT NULL REFERENCES ev_evaluations (evaluation_id) ON DELETE CASCADE,
  owner TEXT NOT NULL CHECK (owner IN ('SE', 'AR', 'CT', 'CG', 'DL', 'UC')),
  ref_kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  ref_generation TEXT NOT NULL,
  PRIMARY KEY (evaluation_id, owner, ref_kind, ref_id, ref_generation)
);
CREATE INDEX ev_dependencies_reverse ON ev_dependencies (owner, ref_kind, ref_id, evaluation_id);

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
  UNIQUE (evaluation_id, kind)
);
CREATE INDEX ev_work_due ON ev_work (kind, state, next_due_at_ms, work_id);

CREATE TABLE ev_policy_state (
  programme_id TEXT PRIMARY KEY REFERENCES ev_programme (programme_id) ON DELETE CASCADE,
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
  CHECK ((state = 'BASELINE' AND active_candidate_id IS NULL AND active_evaluation_id IS NULL AND active_approval_id IS NULL)
      OR (state IN ('ACTIVE', 'SUSPENDED') AND active_candidate_id IS NOT NULL
          AND active_evaluation_id IS NOT NULL AND active_approval_id IS NOT NULL))
);

CREATE TABLE ev_observations (
  observation_id TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES ev_evaluations (evaluation_id),
  candidate_id TEXT NOT NULL REFERENCES ev_candidates (candidate_id),
  kind TEXT NOT NULL CHECK (kind IN ('ACTIVE', 'SHADOW')),
  baseline_candidate_id TEXT REFERENCES ev_candidates (candidate_id),
  baseline_evaluation_id TEXT REFERENCES ev_evaluations (evaluation_id),
  baseline_policy_revision INTEGER CHECK (baseline_policy_revision IS NULL OR baseline_policy_revision >= 0),
  source_evaluation_id TEXT REFERENCES ev_evaluations (evaluation_id),
  observed_unit_count INTEGER NOT NULL DEFAULT 0 CHECK (observed_unit_count BETWEEN 0 AND 50),
  state TEXT NOT NULL CHECK (state IN ('OBSERVING', 'HELPFUL', 'REGRESSED', 'INCONCLUSIVE', 'INVALIDATED')),
  started_at_ms INTEGER NOT NULL,
  ends_at_ms INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  last_processed_cursor TEXT,
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  CHECK (ends_at_ms > started_at_ms)
);
CREATE INDEX ev_observations_candidate ON ev_observations (candidate_id, started_at_ms DESC, observation_id);
CREATE TABLE ev_observation_units (
  observation_id TEXT NOT NULL REFERENCES ev_observations (observation_id) ON DELETE CASCADE,
  unit_id TEXT NOT NULL,
  feedback_ref TEXT,
  result TEXT NOT NULL,
  baseline_ordinary_chars INTEGER CHECK (baseline_ordinary_chars IS NULL OR baseline_ordinary_chars >= 0),
  actual_ordinary_chars INTEGER CHECK (actual_ordinary_chars IS NULL OR actual_ordinary_chars >= 0),
  observed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (observation_id, unit_id)
);

CREATE TABLE ev_nudge_presentations (
  presentation_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  candidate_id TEXT NOT NULL REFERENCES ev_candidates (candidate_id),
  prompt_revision INTEGER NOT NULL CHECK (prompt_revision >= 1),
  mode TEXT NOT NULL CHECK (mode IN ('NORMAL', 'QUIET')),
  command_id TEXT NOT NULL UNIQUE,
  feedback_ref TEXT,
  presented_at_ms INTEGER NOT NULL,
  UNIQUE (candidate_id, prompt_revision)
);

CREATE TABLE ev_command_receipts (
  command_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  kind TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result_ref TEXT,
  command_generation INTEGER NOT NULL CHECK (command_generation >= 0),
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX ev_command_receipts_programme_created ON ev_command_receipts (programme_id, created_at_ms, command_id);

CREATE TABLE uc_behavior_approvals (
  approval_id TEXT PRIMARY KEY,
  command_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  candidate_id TEXT NOT NULL REFERENCES ev_candidates (candidate_id),
  evaluation_id TEXT NOT NULL REFERENCES ev_evaluations (evaluation_id),
  payload_digest TEXT NOT NULL,
  expected_revisions_json TEXT NOT NULL CHECK (json_valid(expected_revisions_json)),
  previous_ref_json TEXT NOT NULL CHECK (json_valid(previous_ref_json)),
  approved_at_ms INTEGER NOT NULL
);

ALTER TABLE ar_run_coordination_records ADD COLUMN policy_candidate_id TEXT;
ALTER TABLE ar_run_coordination_records ADD COLUMN policy_evaluation_id TEXT;
ALTER TABLE ar_run_coordination_records ADD COLUMN policy_validity_generation INTEGER;
ALTER TABLE ar_run_coordination_records ADD COLUMN policy_payload_digest TEXT;
ALTER TABLE ar_run_coordination_records ADD COLUMN policy_expires_at_ms INTEGER;
CREATE INDEX ar_p4_policy_evaluation ON ar_run_coordination_records (policy_evaluation_id, run_id);

UPDATE sl_schema_metadata SET schema_version = 38
WHERE metadata_id = 1 AND schema_version = 37;
