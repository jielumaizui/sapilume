-- P5-02: exact Cognition model purpose plus the first real EvidenceGap owner.
-- Future review/search targets and remote-search states are deliberately absent.

ALTER TABLE cg_operations
  ADD COLUMN model_purpose TEXT NOT NULL DEFAULT 'COGNITION_INTERPRETATION'
  CHECK (model_purpose IN (
    'COGNITION_INTERPRETATION',
    'COGNITION_CONSOLIDATION',
    'JUDGMENT_STANDARD_EXTRACTION'
  ));
UPDATE cg_operations
SET model_purpose = 'COGNITION_CONSOLIDATION'
WHERE operation_kind = 'CONSOLIDATION';

CREATE TRIGGER cg_operations_model_purpose_insert
BEFORE INSERT ON cg_operations
WHEN (NEW.operation_kind = 'CONSOLIDATION') <> (NEW.model_purpose = 'COGNITION_CONSOLIDATION')
BEGIN SELECT RAISE(ABORT, 'operation model purpose is invalid'); END;
CREATE TRIGGER cg_operations_model_purpose_immutable
BEFORE UPDATE OF operation_kind, model_purpose ON cg_operations
BEGIN SELECT RAISE(ABORT, 'operation model purpose is immutable'); END;

ALTER TABLE cg_model_calls
  ADD COLUMN model_purpose TEXT NOT NULL DEFAULT 'COGNITION_INTERPRETATION'
  CHECK (model_purpose IN (
    'COGNITION_INTERPRETATION',
    'COGNITION_CONSOLIDATION',
    'JUDGMENT_STANDARD_EXTRACTION'
  ));
UPDATE cg_model_calls
SET model_purpose = 'COGNITION_CONSOLIDATION'
WHERE call_kind = 'CONSOLIDATION';

DROP TRIGGER cg_model_calls_receipt_binding_insert;
CREATE TRIGGER cg_model_calls_receipt_binding_insert
BEFORE INSERT ON cg_model_calls
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM cg_operations AS operation
    WHERE operation.operation_id = NEW.operation_id
      AND operation.operation_kind = NEW.call_kind
      AND operation.model_purpose = NEW.model_purpose
  ) THEN RAISE(ABORT, 'model call operation binding is invalid') END;
END;

DROP TRIGGER cg_model_calls_receipt_identity_immutable;
CREATE TRIGGER cg_model_calls_receipt_identity_immutable
BEFORE UPDATE OF model_call_id, operation_id, round_no, status, call_kind, model_purpose ON cg_model_calls
BEGIN
  SELECT RAISE(ABORT, 'model call receipt identity is immutable');
END;

ALTER TABLE cg_interpretations ADD COLUMN judgment_standard_payload_json TEXT;
ALTER TABLE cg_interpretations ADD COLUMN judgment_standard_author_evidence_span_id TEXT;
ALTER TABLE cg_interpretations ADD COLUMN judgment_standard_applicability_evidence_span_refs_json TEXT;

CREATE TRIGGER cg_interpretations_judgment_standard_shape_insert
BEFORE INSERT ON cg_interpretations
WHEN (NEW.judgment_standard_payload_json IS NULL) <>
       (NEW.judgment_standard_applicability_evidence_span_refs_json IS NULL)
  OR (NEW.judgment_standard_payload_json IS NULL AND NEW.judgment_standard_author_evidence_span_id IS NOT NULL)
  OR (NEW.judgment_standard_payload_json IS NOT NULL AND (
       NEW.proposed_type <> 'UserDecision'
       OR NOT json_valid(NEW.judgment_standard_payload_json)
       OR json_type(NEW.judgment_standard_payload_json) <> 'object'
       OR length(CAST(NEW.judgment_standard_payload_json AS BLOB)) > 32768
       OR NOT json_valid(NEW.judgment_standard_applicability_evidence_span_refs_json)
       OR json_type(NEW.judgment_standard_applicability_evidence_span_refs_json) <> 'array'
       OR json_array_length(NEW.judgment_standard_applicability_evidence_span_refs_json) < 1
       OR json_array_length(NEW.judgment_standard_applicability_evidence_span_refs_json) > 16
     ))
BEGIN SELECT RAISE(ABORT, 'JudgmentStandard interpretation shape is invalid'); END;

CREATE TRIGGER cg_interpretations_judgment_standard_immutable
BEFORE UPDATE OF judgment_standard_payload_json,
  judgment_standard_author_evidence_span_id,
  judgment_standard_applicability_evidence_span_refs_json
ON cg_interpretations
BEGIN SELECT RAISE(ABORT, 'JudgmentStandard interpretation payload is immutable'); END;

ALTER TABLE cg_judgment_standard_proposal_payloads
  ADD COLUMN author_evidence_span_id TEXT;
ALTER TABLE cg_judgment_standard_proposal_payloads
  ADD COLUMN applicability_evidence_span_refs_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(applicability_evidence_span_refs_json) AND json_type(applicability_evidence_span_refs_json) = 'array');
ALTER TABLE cg_judgment_standard_proposal_payloads
  ADD COLUMN decision_episode_count INTEGER NOT NULL DEFAULT 0 CHECK (decision_episode_count >= 0);
ALTER TABLE cg_judgment_standard_proposal_payloads
  ADD COLUMN provenance_group_count INTEGER NOT NULL DEFAULT 0 CHECK (provenance_group_count >= 0);
ALTER TABLE cg_judgment_standard_proposal_payloads
  ADD COLUMN group_projection_generation INTEGER NOT NULL DEFAULT 1 CHECK (group_projection_generation >= 1);
ALTER TABLE cg_judgment_standard_proposal_payloads
  ADD COLUMN source_cut_digest TEXT CHECK (
    source_cut_digest IS NULL OR (
      length(source_cut_digest) = 64 AND source_cut_digest NOT GLOB '*[^0-9a-f]*'
    )
  );

CREATE TABLE cg_evidence_gaps (
  gap_id TEXT PRIMARY KEY,
  gap_identity TEXT NOT NULL UNIQUE CHECK (
    length(gap_identity) = 64 AND gap_identity NOT GLOB '*[^0-9a-f]*'
  ),
  target_kind TEXT NOT NULL CHECK (target_kind = 'STANDARD_REQUIREMENT'),
  judgment_revision_id TEXT NOT NULL
    REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  requirement_ordinal INTEGER NOT NULL CHECK (requirement_ordinal >= 0),
  requirement_json TEXT NOT NULL CHECK (
    json_valid(requirement_json) AND json_type(requirement_json) = 'object'
    AND length(CAST(requirement_json AS BLOB)) <= 8192
  ),
  applicability_json TEXT NOT NULL CHECK (
    json_valid(applicability_json) AND json_type(applicability_json) = 'object'
    AND length(CAST(applicability_json AS BLOB)) <= 8192
  ),
  state TEXT NOT NULL CHECK (state IN (
    'OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'INVALIDATED'
  )),
  source_cut_digest TEXT NOT NULL CHECK (
    length(source_cut_digest) = 64 AND source_cut_digest NOT GLOB '*[^0-9a-f]*'
  ),
  causal_root_ref TEXT NOT NULL CHECK (
    length(causal_root_ref) BETWEEN 1 AND 512
  ),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (judgment_revision_id, requirement_ordinal)
);
CREATE INDEX cg_evidence_gaps_state
  ON cg_evidence_gaps (state, judgment_revision_id, requirement_ordinal);

CREATE TRIGGER cg_evidence_gap_requires_standard
BEFORE INSERT ON cg_evidence_gaps
WHEN NOT EXISTS (
  SELECT 1 FROM cg_judgment_standard_payloads AS payload
  WHERE payload.cognitive_revision_id = NEW.judgment_revision_id
)
BEGIN SELECT RAISE(ABORT, 'EvidenceGap target requires a JudgmentStandard revision'); END;

CREATE TRIGGER cg_evidence_gap_identity_immutable
BEFORE UPDATE OF gap_id, gap_identity, target_kind, judgment_revision_id,
  requirement_ordinal, requirement_json, applicability_json, causal_root_ref, created_at_ms
ON cg_evidence_gaps
BEGIN SELECT RAISE(ABORT, 'EvidenceGap identity is immutable'); END;

CREATE TRIGGER cg_evidence_gap_transition_guard
BEFORE UPDATE OF state, source_cut_digest, generation ON cg_evidence_gaps
WHEN NEW.generation <> OLD.generation + 1
  OR OLD.state = 'INVALIDATED'
  OR (OLD.state = 'OPEN' AND NEW.state NOT IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'INVALIDATED'))
  OR (OLD.state = 'PARTIALLY_ADDRESSED' AND NEW.state NOT IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'INVALIDATED'))
  OR (OLD.state = 'ADDRESSED' AND NEW.state NOT IN ('OPEN', 'INVALIDATED'))
  OR (NEW.state IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED')
      AND NEW.source_cut_digest = OLD.source_cut_digest)
BEGIN SELECT RAISE(ABORT, 'EvidenceGap transition is invalid'); END;

UPDATE sl_schema_metadata SET schema_version = 44
WHERE metadata_id = 1 AND schema_version = 43;
