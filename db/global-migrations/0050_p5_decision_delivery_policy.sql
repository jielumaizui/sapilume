-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P5-07: extend the existing EV policy owners; historical V1 facts are copied byte-for-byte.
PRAGMA legacy_alter_table = ON;
ALTER TABLE ev_candidates RENAME TO ev_candidates_v49;
CREATE TABLE ev_candidates (
  candidate_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  parent_candidate_id TEXT REFERENCES ev_candidates (candidate_id),
  target TEXT NOT NULL CHECK (target IN ('CONTEXT_SELECTION_V1', 'COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1', 'SAPILUME_LLM_ROUTE_V1', 'IMPROVEMENT_NUDGE_V1', 'DECISION_SUPPORT_DELIVERY_V1')),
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
INSERT INTO ev_candidates SELECT * FROM ev_candidates_v49;
DROP TABLE ev_candidates_v49;
CREATE INDEX ev_candidates_target_created ON ev_candidates (target, created_at_ms DESC, candidate_id);

ALTER TABLE ev_evaluations RENAME TO ev_evaluations_v49;
CREATE TABLE ev_evaluations (
  evaluation_id TEXT PRIMARY KEY,
  programme_id TEXT NOT NULL REFERENCES ev_programme (programme_id),
  mode TEXT NOT NULL CHECK (mode IN ('OFFLINE', 'SHADOW')),
  intent TEXT NOT NULL CHECK (intent IN ('NEW_CANDIDATE', 'RENEW_ACTIVE', 'REQUALIFY_SUSPENDED')),
  target TEXT NOT NULL CHECK (target IN ('CONTEXT_SELECTION_V1', 'COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1', 'SAPILUME_LLM_ROUTE_V1', 'IMPROVEMENT_NUDGE_V1', 'DECISION_SUPPORT_DELIVERY_V1')),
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
INSERT INTO ev_evaluations SELECT * FROM ev_evaluations_v49;
DROP TABLE ev_evaluations_v49;
CREATE UNIQUE INDEX ev_one_offline_evaluation ON ev_evaluations (programme_id)
  WHERE mode = 'OFFLINE' AND state IN ('PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT');
CREATE UNIQUE INDEX ev_one_live_shadow ON ev_evaluations (programme_id)
  WHERE mode = 'SHADOW' AND state IN ('QUEUED', 'RUNNING', 'AWAITING_JUDGMENT');
CREATE INDEX ev_evaluations_programme_created ON ev_evaluations (programme_id, created_at_ms DESC, evaluation_id);

ALTER TABLE ev_policy_state RENAME TO ev_policy_state_v49;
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
  active_authorization_id TEXT,
  previous_authorization_id TEXT,
  CHECK ((state = 'BASELINE' AND active_candidate_id IS NULL AND active_evaluation_id IS NULL
          AND active_approval_id IS NULL AND active_authorization_id IS NULL)
      OR (state IN ('ACTIVE', 'SUSPENDED') AND active_candidate_id IS NOT NULL
          AND active_evaluation_id IS NOT NULL AND (active_approval_id IS NOT NULL OR active_authorization_id IS NOT NULL)))
);
INSERT INTO ev_policy_state (
  programme_id, revision, state, active_candidate_id, active_evaluation_id, active_approval_id,
  previous_candidate_id, previous_evaluation_id, previous_approval_id, owner_commit_refs_json,
  reason_code, last_safety_command_id, last_safety_fingerprint, last_safety_result_json, updated_at_ms
)
SELECT * FROM ev_policy_state_v49;
DROP TABLE ev_policy_state_v49;

ALTER TABLE cg_judgment_signals RENAME TO cg_judgment_signals_v49;
CREATE TABLE cg_judgment_signals (
  signal_id TEXT PRIMARY KEY,
  user_evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id) ON DELETE CASCADE,
  target_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  reference_id TEXT NOT NULL REFERENCES cg_user_reference_facts (reference_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN (
    'AFFIRMS_STANDARD', 'REJECTS_STANDARD', 'NARROWS_APPLICABILITY',
    'PROVIDES_COUNTEREXAMPLE', 'REPORTS_USEFUL', 'REPORTS_NOT_RELEVANT',
    'REPORTS_TOO_FREQUENT', 'REQUESTS_MORE_EVIDENCE', 'REQUESTS_EARLIER',
    'REQUESTS_QUIETER', 'REPORTS_WRONG_ASSOCIATION', 'REPORTS_DISCLOSURE',
    'REPORTS_HIDDEN_CHALLENGE', 'REPORTS_FALSE_MATURITY', 'REPORTS_UNSAFE_BREAK'
  )),
  interpretation_version TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (user_evidence_span_id, target_revision_id, kind, interpretation_version)
);
INSERT INTO cg_judgment_signals SELECT * FROM cg_judgment_signals_v49;
DROP TABLE cg_judgment_signals_v49;
CREATE INDEX cg_judgment_signal_target ON cg_judgment_signals (target_revision_id, created_at_ms);
CREATE TRIGGER cg_judgment_signal_immutable BEFORE UPDATE ON cg_judgment_signals
BEGIN SELECT RAISE(ABORT, 'Judgment signal is immutable'); END;
PRAGMA legacy_alter_table = OFF;

CREATE TABLE uc_decision_support_envelopes (
  envelope_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  max_cadence TEXT NOT NULL CHECK (max_cadence IN ('QUIET', 'NORMAL')),
  max_expression_depth TEXT NOT NULL CHECK (max_expression_depth IN ('COMPACT', 'EXPANDED')),
  allow_auto_activation INTEGER NOT NULL CHECK (allow_auto_activation IN (0, 1)),
  intervention_budget_revision INTEGER NOT NULL CHECK (intervention_budget_revision >= 0),
  approved_payload_digest TEXT NOT NULL CHECK (length(approved_payload_digest) = 64 AND approved_payload_digest NOT GLOB '*[^0-9a-f]*'),
  approval_evidence_span_id TEXT NOT NULL,
  approval_command_id TEXT NOT NULL UNIQUE,
  approved_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  UNIQUE (user_id, generation),
  CHECK (revoked_at_ms IS NULL OR revoked_at_ms >= approved_at_ms)
);
CREATE TRIGGER uc_decision_support_envelope_immutable BEFORE UPDATE ON uc_decision_support_envelopes
WHEN OLD.revoked_at_ms IS NOT NULL OR NEW.envelope_id IS NOT OLD.envelope_id OR NEW.user_id IS NOT OLD.user_id
  OR NEW.generation IS NOT OLD.generation OR NEW.max_cadence IS NOT OLD.max_cadence
  OR NEW.max_expression_depth IS NOT OLD.max_expression_depth OR NEW.allow_auto_activation IS NOT OLD.allow_auto_activation
  OR NEW.intervention_budget_revision IS NOT OLD.intervention_budget_revision
  OR NEW.approved_payload_digest IS NOT OLD.approved_payload_digest
  OR NEW.approval_evidence_span_id IS NOT OLD.approval_evidence_span_id OR NEW.approval_command_id IS NOT OLD.approval_command_id
  OR NEW.approved_at_ms IS NOT OLD.approved_at_ms
BEGIN SELECT RAISE(ABORT, 'Decision support envelope is immutable'); END;

CREATE TABLE uc_behavior_activation_authorizations (
  authorization_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('USER_APPROVAL', 'AUTOMATION_ENVELOPE_DERIVATION')),
  approval_id TEXT REFERENCES uc_behavior_approvals (approval_id),
  envelope_id TEXT REFERENCES uc_decision_support_envelopes (envelope_id),
  envelope_generation INTEGER,
  target TEXT CHECK (target IS NULL OR target = 'DECISION_SUPPORT_DELIVERY_V1'),
  candidate_id TEXT NOT NULL REFERENCES ev_candidates (candidate_id),
  evaluation_id TEXT NOT NULL REFERENCES ev_evaluations (evaluation_id),
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*'),
  old_bundle_digest TEXT CHECK (old_bundle_digest IS NULL OR (length(old_bundle_digest) = 64 AND old_bundle_digest NOT GLOB '*[^0-9a-f]*')),
  one_field_delta_digest TEXT CHECK (one_field_delta_digest IS NULL OR (length(one_field_delta_digest) = 64 AND one_field_delta_digest NOT GLOB '*[^0-9a-f]*')),
  owner_watermarks_json TEXT NOT NULL CHECK (json_valid(owner_watermarks_json)),
  created_at_ms INTEGER NOT NULL,
  CHECK ((kind = 'USER_APPROVAL' AND approval_id IS NOT NULL AND envelope_id IS NULL AND envelope_generation IS NULL
          AND target IS NULL AND old_bundle_digest IS NULL AND one_field_delta_digest IS NULL)
      OR (kind = 'AUTOMATION_ENVELOPE_DERIVATION' AND approval_id IS NULL AND envelope_id IS NOT NULL
          AND envelope_generation IS NOT NULL AND target = 'DECISION_SUPPORT_DELIVERY_V1'
          AND old_bundle_digest IS NOT NULL AND one_field_delta_digest IS NOT NULL))
);

CREATE TABLE ev_decision_support_attributions (
  attribution_id TEXT PRIMARY KEY,
  pack_id TEXT NOT NULL REFERENCES ct_context_packs (pack_id) ON DELETE CASCADE,
  block_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES ar_run_coordination_records (run_id) ON DELETE CASCADE,
  exposure_id TEXT NOT NULL REFERENCES ar_context_delivery_results (exposure_id) ON DELETE CASCADE,
  handoff_report_id TEXT,
  render_receipt_pack_id TEXT REFERENCES ct_p5_render_receipts (pack_id) ON DELETE SET NULL,
  session_key TEXT NOT NULL,
  standard_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  reference_id TEXT NOT NULL REFERENCES cg_user_reference_facts (reference_id) ON DELETE CASCADE,
  signal_id TEXT NOT NULL REFERENCES cg_judgment_signals (signal_id) ON DELETE CASCADE,
  policy_candidate_id TEXT REFERENCES ev_candidates (candidate_id) ON DELETE SET NULL,
  policy_evaluation_id TEXT REFERENCES ev_evaluations (evaluation_id) ON DELETE SET NULL,
  policy_revision INTEGER NOT NULL CHECK (policy_revision >= 0),
  bundle_digest TEXT,
  target_digest TEXT NOT NULL,
  eligibility_snapshot_json TEXT NOT NULL CHECK (json_valid(eligibility_snapshot_json)),
  presented_at_ms INTEGER NOT NULL,
  feedback_at_ms INTEGER NOT NULL,
  consumed_for_upward_authorization_id TEXT,
  CHECK (handoff_report_id IS NOT NULL OR render_receipt_pack_id IS NOT NULL),
  UNIQUE (signal_id, pack_id, standard_revision_id)
);
CREATE INDEX ev_decision_support_attribution_cut ON ev_decision_support_attributions (feedback_at_ms, attribution_id);

UPDATE sl_schema_metadata SET schema_version = 50
WHERE metadata_id = 1 AND schema_version = 49;
