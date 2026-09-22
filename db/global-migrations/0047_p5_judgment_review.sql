-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P5-05: Cognition-owned review opportunities and immutable findings.
-- The original answer stays in SourceEvidence; these rows hold only refs.
PRAGMA legacy_alter_table = ON;
ALTER TABLE se_user_command_receipts RENAME TO se_user_command_receipts_v46;
CREATE TABLE se_user_command_receipts (
  accepted_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL UNIQUE,
  feedback_id TEXT,
  typed_kind TEXT NOT NULL CHECK (typed_kind IN (
    'PLAIN', 'TASK_OUTCOME_V1', 'PAIRED_COMPARISON_V1', 'ACCEPTABILITY_V1',
    'NUDGE_FEEDBACK_V1', 'CONTROLLED_CONTEXT_INPUT',
    'COGNITION_CORRECTION_V1', 'JUDGMENT_STANDARD_COMMAND_V1', 'JUDGMENT_REVIEW_ANSWER_V1'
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
FROM se_user_command_receipts_v46;
DROP TABLE se_user_command_receipts_v46;
CREATE INDEX se_user_command_receipts_source ON se_user_command_receipts (source_id, accepted_seq);

ALTER TABLE uc_p5_intervention_reservations RENAME TO uc_p5_intervention_reservations_v46;
CREATE TABLE uc_p5_intervention_reservations (
  reservation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  session_key TEXT NOT NULL CHECK (length(session_key) = 64 AND session_key NOT GLOB '*[^0-9a-f]*'),
  subject_id TEXT NOT NULL UNIQUE,
  block_id TEXT NOT NULL CHECK (length(block_id) = 64 AND block_id NOT GLOB '*[^0-9a-f]*'),
  target TEXT NOT NULL CHECK (target IN ('DECISION_SUPPORT_DELIVERY_V1', 'JUDGMENT_REVIEW_V1')),
  reserved_at_ms INTEGER NOT NULL
);
INSERT INTO uc_p5_intervention_reservations
  (reservation_id, user_id, session_key, subject_id, block_id, target, reserved_at_ms)
SELECT reservation_id, user_id, session_key, pack_id, block_id, target, reserved_at_ms
FROM uc_p5_intervention_reservations_v46;
DROP TABLE uc_p5_intervention_reservations_v46;
PRAGMA legacy_alter_table = OFF;
CREATE INDEX uc_p5_interventions_window ON uc_p5_intervention_reservations (user_id, reserved_at_ms DESC);

CREATE TABLE cg_judgment_review_opportunities (
  opportunity_id TEXT PRIMARY KEY,
  identity_digest TEXT NOT NULL UNIQUE CHECK (length(identity_digest) = 64 AND identity_digest NOT GLOB '*[^0-9a-f]*'),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('JUDGMENT_REVISION', 'OUTCOME_REF')),
  judgment_revision_id TEXT REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  outcome_owner TEXT CHECK (outcome_owner = 'SOURCE_EVIDENCE'),
  outcome_ref TEXT,
  trigger_owner TEXT NOT NULL CHECK (trigger_owner IN ('SOURCE_EVIDENCE', 'COGNITION')),
  trigger_ref TEXT NOT NULL,
  trigger_generation INTEGER NOT NULL CHECK (trigger_generation >= 1),
  review_kind TEXT NOT NULL CHECK (review_kind IN ('MATERIAL_CHALLENGE', 'TASK_OUTCOME', 'TEMPORAL')),
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  applicability_digest TEXT NOT NULL CHECK (length(applicability_digest) = 64 AND applicability_digest NOT GLOB '*[^0-9a-f]*'),
  policy_version INTEGER NOT NULL CHECK (policy_version = 1),
  state TEXT NOT NULL CHECK (state IN ('PENDING', 'ELIGIBLE', 'DEFERRED', 'DELIVERY_UNCONFIRMED', 'OFFERED', 'ANSWERED', 'ANALYSIS_PENDING', 'COMPLETED', 'DISMISSED', 'EXPIRED', 'INVALIDATED')),
  reason TEXT,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  not_before_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  next_eligible_at_ms INTEGER,
  presentation_ref TEXT,
  answer_evidence_span_id TEXT,
  claim_token TEXT,
  lease_until_ms INTEGER,
  analysis_retry_at_ms INTEGER,
  model_attempt_state TEXT CHECK (model_attempt_state IN ('SEND_INTENT_DURABLE', 'SENT', 'SENT_UNKNOWN')),
  model_attempt_json TEXT CHECK (model_attempt_json IS NULL OR (json_valid(model_attempt_json) AND json_type(model_attempt_json) = 'object' AND length(CAST(model_attempt_json AS BLOB)) <= 8192)),
  model_settled_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK (expires_at_ms > not_before_ms),
  CHECK ((target_kind = 'JUDGMENT_REVISION' AND judgment_revision_id IS NOT NULL AND outcome_owner IS NULL AND outcome_ref IS NULL AND review_kind IN ('MATERIAL_CHALLENGE', 'TEMPORAL'))
      OR (target_kind = 'OUTCOME_REF' AND judgment_revision_id IS NULL AND outcome_owner = 'SOURCE_EVIDENCE' AND outcome_ref IS NOT NULL AND review_kind = 'TASK_OUTCOME')),
  CHECK ((review_kind = 'TEMPORAL' AND trigger_owner = 'COGNITION') OR (review_kind <> 'TEMPORAL' AND trigger_owner = 'SOURCE_EVIDENCE')),
  CHECK ((state = 'DEFERRED') = (next_eligible_at_ms IS NOT NULL)),
  CHECK ((claim_token IS NULL) = (lease_until_ms IS NULL)),
  CHECK (claim_token IS NULL OR state = 'ANALYSIS_PENDING'),
  CHECK ((model_attempt_state IS NULL) = (model_attempt_json IS NULL)),
  CHECK ((model_attempt_state IN ('SENT', 'SENT_UNKNOWN')) = (model_settled_at_ms IS NOT NULL)),
  CHECK (state NOT IN ('DELIVERY_UNCONFIRMED', 'OFFERED', 'ANSWERED', 'ANALYSIS_PENDING', 'COMPLETED') OR presentation_ref IS NOT NULL),
  CHECK (state NOT IN ('ANSWERED', 'ANALYSIS_PENDING', 'COMPLETED') OR answer_evidence_span_id IS NOT NULL)
);
CREATE INDEX cg_judgment_review_due ON cg_judgment_review_opportunities (state, next_eligible_at_ms, not_before_ms, expires_at_ms);
CREATE INDEX cg_judgment_review_target ON cg_judgment_review_opportunities (judgment_revision_id, state);

CREATE TABLE ct_p5_review_render_receipts (
  presentation_ref TEXT PRIMARY KEY,
  opportunity_id TEXT NOT NULL REFERENCES cg_judgment_review_opportunities (opportunity_id) ON DELETE CASCADE,
  surface_subject TEXT NOT NULL CHECK (surface_subject = 'WORKSHOP'),
  renderer_generation INTEGER NOT NULL CHECK (renderer_generation >= 1),
  rendered_at_ms INTEGER NOT NULL
);
CREATE INDEX ct_p5_review_opportunity ON ct_p5_review_render_receipts (opportunity_id, rendered_at_ms);

CREATE TABLE cg_judgment_review_findings (
  finding_id TEXT PRIMARY KEY,
  opportunity_id TEXT NOT NULL UNIQUE REFERENCES cg_judgment_review_opportunities (opportunity_id) ON DELETE CASCADE,
  answer_evidence_span_id TEXT NOT NULL,
  items_json TEXT NOT NULL CHECK (json_valid(items_json) AND json_type(items_json) = 'array' AND json_array_length(items_json) BETWEEN 1 AND 8 AND length(CAST(items_json AS BLOB)) <= 16384),
  reason TEXT,
  created_at_ms INTEGER NOT NULL
);

PRAGMA legacy_alter_table = ON;
ALTER TABLE cg_evidence_gaps RENAME TO cg_evidence_gaps_v46;
CREATE TABLE cg_evidence_gaps (
  gap_id TEXT PRIMARY KEY,
  gap_identity TEXT NOT NULL UNIQUE CHECK (length(gap_identity) = 64 AND gap_identity NOT GLOB '*[^0-9a-f]*'),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('STANDARD_REQUIREMENT', 'REVIEW_FINDING_ITEM')),
  judgment_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  requirement_ordinal INTEGER NOT NULL CHECK (requirement_ordinal >= 0),
  review_finding_id TEXT REFERENCES cg_judgment_review_findings (finding_id) ON DELETE CASCADE,
  finding_item_ordinal INTEGER CHECK (finding_item_ordinal >= 0 AND finding_item_ordinal < 8),
  requirement_json TEXT NOT NULL CHECK (json_valid(requirement_json) AND json_type(requirement_json) = 'object' AND length(CAST(requirement_json AS BLOB)) <= 8192),
  applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json) AND json_type(applicability_json) = 'object' AND length(CAST(applicability_json AS BLOB)) <= 8192),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'INVALIDATED')),
  source_cut_digest TEXT NOT NULL CHECK (length(source_cut_digest) = 64 AND source_cut_digest NOT GLOB '*[^0-9a-f]*'),
  causal_root_ref TEXT NOT NULL CHECK (length(causal_root_ref) BETWEEN 1 AND 512),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK ((target_kind = 'STANDARD_REQUIREMENT' AND review_finding_id IS NULL AND finding_item_ordinal IS NULL)
      OR (target_kind = 'REVIEW_FINDING_ITEM' AND review_finding_id IS NOT NULL AND finding_item_ordinal IS NOT NULL))
);
INSERT INTO cg_evidence_gaps (
  gap_id, gap_identity, target_kind, judgment_revision_id, requirement_ordinal,
  review_finding_id, finding_item_ordinal, requirement_json, applicability_json,
  state, source_cut_digest, causal_root_ref, generation, created_at_ms, updated_at_ms
)
SELECT gap_id, gap_identity, target_kind, judgment_revision_id, requirement_ordinal,
       NULL, NULL, requirement_json, applicability_json,
       state, source_cut_digest, causal_root_ref, generation, created_at_ms, updated_at_ms
FROM cg_evidence_gaps_v46;
DROP TABLE cg_evidence_gaps_v46;
PRAGMA legacy_alter_table = OFF;
CREATE UNIQUE INDEX cg_evidence_gap_standard_target ON cg_evidence_gaps (judgment_revision_id, requirement_ordinal) WHERE target_kind = 'STANDARD_REQUIREMENT';
CREATE UNIQUE INDEX cg_evidence_gap_review_target ON cg_evidence_gaps (review_finding_id, finding_item_ordinal) WHERE target_kind = 'REVIEW_FINDING_ITEM';
CREATE INDEX cg_evidence_gaps_state ON cg_evidence_gaps (state, judgment_revision_id, requirement_ordinal);
CREATE TRIGGER cg_evidence_gap_requires_standard BEFORE INSERT ON cg_evidence_gaps
WHEN NOT EXISTS (SELECT 1 FROM cg_judgment_standard_payloads WHERE cognitive_revision_id = NEW.judgment_revision_id)
BEGIN SELECT RAISE(ABORT, 'EvidenceGap target requires a JudgmentStandard revision'); END;
CREATE TRIGGER cg_evidence_gap_requires_finding BEFORE INSERT ON cg_evidence_gaps
WHEN NEW.target_kind = 'REVIEW_FINDING_ITEM' AND NOT EXISTS (
  SELECT 1 FROM cg_judgment_review_findings AS finding
  JOIN cg_judgment_review_opportunities AS opportunity ON opportunity.opportunity_id = finding.opportunity_id
  WHERE finding.finding_id = NEW.review_finding_id
    AND opportunity.judgment_revision_id = NEW.judgment_revision_id
    AND json_extract(finding.items_json, '$[' || NEW.finding_item_ordinal || '].kind') = 'MISSING'
    AND json_extract(finding.items_json, '$[' || NEW.finding_item_ordinal || '].requirementOrdinal') = NEW.requirement_ordinal
)
BEGIN SELECT RAISE(ABORT, 'Review gap requires its missing finding item'); END;
CREATE TRIGGER cg_evidence_gap_identity_immutable BEFORE UPDATE OF gap_id, gap_identity, target_kind,
  judgment_revision_id, requirement_ordinal, review_finding_id, finding_item_ordinal,
  requirement_json, applicability_json, causal_root_ref, created_at_ms ON cg_evidence_gaps
BEGIN SELECT RAISE(ABORT, 'EvidenceGap identity is immutable'); END;
CREATE TRIGGER cg_evidence_gap_transition_guard BEFORE UPDATE OF state, source_cut_digest, generation ON cg_evidence_gaps
WHEN NEW.generation <> OLD.generation + 1 OR OLD.state = 'INVALIDATED'
  OR (OLD.state = 'OPEN' AND NEW.state NOT IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'INVALIDATED'))
  OR (OLD.state = 'PARTIALLY_ADDRESSED' AND NEW.state NOT IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'INVALIDATED'))
  OR (OLD.state = 'ADDRESSED' AND NEW.state NOT IN ('OPEN', 'INVALIDATED'))
  OR (NEW.state IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED') AND NEW.source_cut_digest = OLD.source_cut_digest)
BEGIN SELECT RAISE(ABORT, 'EvidenceGap transition is invalid'); END;

UPDATE sl_schema_metadata SET schema_version = 47
WHERE metadata_id = 1 AND schema_version = 46;
