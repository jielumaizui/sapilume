-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P5-01: one typed JudgmentStandard companion for immutable Cognition
-- revisions and one narrow companion for portable-import proposals.
PRAGMA legacy_alter_table = ON;
ALTER TABLE se_user_command_receipts RENAME TO se_user_command_receipts_v42;
CREATE TABLE se_user_command_receipts (
  accepted_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL UNIQUE,
  feedback_id TEXT,
  typed_kind TEXT NOT NULL CHECK (typed_kind IN (
    'PLAIN', 'TASK_OUTCOME_V1', 'PAIRED_COMPARISON_V1', 'ACCEPTABILITY_V1',
    'NUDGE_FEEDBACK_V1', 'CONTROLLED_CONTEXT_INPUT',
    'COGNITION_CORRECTION_V1', 'JUDGMENT_STANDARD_COMMAND_V1'
  )),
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
FROM se_user_command_receipts_v42;
DROP TABLE se_user_command_receipts_v42;
PRAGMA legacy_alter_table = OFF;
CREATE INDEX se_user_command_receipts_source ON se_user_command_receipts (source_id, accepted_seq);

CREATE TABLE cg_judgment_standard_payloads (
  cognitive_revision_id TEXT PRIMARY KEY REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  semantic_form TEXT NOT NULL CHECK (semantic_form = 'JUDGMENT_STANDARD_V1'),
  command_id TEXT UNIQUE REFERENCES se_user_command_receipts (command_id) ON DELETE CASCADE,
  payload_version INTEGER NOT NULL CHECK (payload_version = 1),
  payload_json TEXT NOT NULL CHECK (
    json_valid(payload_json) AND json_type(payload_json) = 'object'
    AND length(CAST(payload_json AS BLOB)) <= 32768
  ),
  canonical_digest TEXT NOT NULL CHECK (
    length(canonical_digest) = 64 AND canonical_digest NOT GLOB '*[^0-9a-f]*'
  ),
  norm_source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  norm_evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id),
  material_applicability_covered INTEGER NOT NULL CHECK (material_applicability_covered IN (0, 1)),
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX cg_judgment_standard_payloads_source
  ON cg_judgment_standard_payloads (norm_source_revision_id, cognitive_revision_id);

CREATE TRIGGER cg_judgment_standard_payload_requires_user_decision
BEFORE INSERT ON cg_judgment_standard_payloads
WHEN NOT EXISTS (
  SELECT 1 FROM cg_revisions AS revision
  WHERE revision.cognitive_revision_id = NEW.cognitive_revision_id
    AND revision.cognition_type = 'UserDecision'
)
BEGIN SELECT RAISE(ABORT, 'JudgmentStandard payload requires a UserDecision revision'); END;

CREATE TRIGGER cg_judgment_standard_payload_requires_typed_command
BEFORE INSERT ON cg_judgment_standard_payloads
WHEN NEW.command_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM se_user_command_receipts AS receipt
  WHERE receipt.command_id = NEW.command_id
    AND receipt.typed_kind = 'JUDGMENT_STANDARD_COMMAND_V1'
)
BEGIN SELECT RAISE(ABORT, 'JudgmentStandard payload requires its typed command'); END;

CREATE TRIGGER cg_judgment_standard_active_payload_requires_command
BEFORE INSERT ON cg_judgment_standard_payloads
WHEN NEW.command_id IS NULL AND EXISTS (
  SELECT 1 FROM cg_revisions AS revision
  WHERE revision.cognitive_revision_id = NEW.cognitive_revision_id
    AND revision.lifecycle_state = 'ACTIVE'
)
BEGIN SELECT RAISE(ABORT, 'Active JudgmentStandard payload requires its typed command'); END;

CREATE TRIGGER cg_judgment_standard_payload_immutable
BEFORE UPDATE ON cg_judgment_standard_payloads
BEGIN SELECT RAISE(ABORT, 'JudgmentStandard payload is immutable'); END;

CREATE TABLE cg_judgment_standard_proposal_payloads (
  proposal_id TEXT PRIMARY KEY REFERENCES cg_proposals (proposal_id) ON DELETE CASCADE,
  semantic_form TEXT NOT NULL CHECK (semantic_form = 'JUDGMENT_STANDARD_V1'),
  payload_version INTEGER NOT NULL CHECK (payload_version = 1),
  payload_json TEXT NOT NULL CHECK (
    json_valid(payload_json) AND json_type(payload_json) = 'object'
    AND length(CAST(payload_json AS BLOB)) <= 32768
  ),
  canonical_digest TEXT NOT NULL CHECK (
    length(canonical_digest) = 64 AND canonical_digest NOT GLOB '*[^0-9a-f]*'
  ),
  created_at_ms INTEGER NOT NULL
);

CREATE TRIGGER cg_judgment_standard_proposal_requires_user_decision
BEFORE INSERT ON cg_judgment_standard_proposal_payloads
WHEN NOT EXISTS (
  SELECT 1 FROM cg_proposals AS proposal
  WHERE proposal.proposal_id = NEW.proposal_id
    AND proposal.cognition_type = 'UserDecision'
)
BEGIN SELECT RAISE(ABORT, 'JudgmentStandard proposal payload requires a UserDecision proposal'); END;

CREATE TRIGGER cg_judgment_standard_proposal_payload_immutable
BEFORE UPDATE ON cg_judgment_standard_proposal_payloads
BEGIN SELECT RAISE(ABORT, 'JudgmentStandard proposal payload is immutable'); END;

UPDATE sl_schema_metadata SET schema_version = 43
WHERE metadata_id = 1 AND schema_version = 42;
