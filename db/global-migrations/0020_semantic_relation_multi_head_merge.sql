-- P2-03C: one bounded semantic-judgment set feeds the existing relation,
-- lineage and admission owners. No second merge state or work queue exists.

ALTER TABLE cg_interpretations RENAME COLUMN relation_kind TO historical_relation_kind;
ALTER TABLE cg_interpretations RENAME COLUMN relation_revision_id TO historical_relation_revision_id;
ALTER TABLE cg_interpretations RENAME COLUMN relation_confidence TO historical_relation_confidence;
ALTER TABLE cg_interpretations RENAME COLUMN relation_explanation TO historical_relation_explanation;
ALTER TABLE cg_interpretations
  ADD COLUMN relation_judgments_json TEXT NOT NULL DEFAULT '[]'
  CHECK (
    json_valid(relation_judgments_json)
    AND json_type(relation_judgments_json) = 'array'
    AND json_array_length(relation_judgments_json) <= 8
  );
UPDATE cg_interpretations
SET relation_judgments_json = json_array(json_object(
  'revisionId', historical_relation_revision_id,
  'kind', historical_relation_kind,
  'confidence', historical_relation_confidence,
  'explanation', historical_relation_explanation
))
WHERE historical_relation_kind IS NOT NULL
  AND historical_relation_revision_id IS NOT NULL
  AND historical_relation_confidence BETWEEN 0 AND 1;

CREATE TRIGGER cg_interpretations_relation_judgments_insert
BEFORE INSERT ON cg_interpretations
BEGIN
  SELECT CASE WHEN NEW.historical_relation_kind IS NOT NULL
    OR NEW.historical_relation_revision_id IS NOT NULL
    OR NEW.historical_relation_confidence IS NOT NULL
    OR NEW.historical_relation_explanation IS NOT NULL
  THEN RAISE(ABORT, 'historical relation metadata is read-only') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM json_each(NEW.relation_judgments_json) AS judgment
    WHERE json_type(judgment.value) <> 'object'
       OR (SELECT COUNT(*) FROM json_each(judgment.value)) <> 4
       OR COALESCE(json_type(judgment.value, '$.revisionId'), 'missing') <> 'text'
       OR COALESCE(json_extract(judgment.value, '$.revisionId'), '') = ''
       OR COALESCE(json_extract(judgment.value, '$.kind'), '') NOT IN (
         'SAME', 'SUPPORTS', 'CONTRADICTS', 'REFINES', 'NARROWS',
         'SUPERSEDES', 'APPLIES_TO', 'RELATED'
       )
       OR COALESCE(json_type(judgment.value, '$.confidence'), 'missing') NOT IN ('integer', 'real')
       OR json_extract(judgment.value, '$.confidence') NOT BETWEEN 0 AND 1
       OR COALESCE(json_type(judgment.value, '$.explanation'), 'missing') NOT IN ('text', 'null')
       OR length(CAST(COALESCE(json_extract(judgment.value, '$.explanation'), '') AS BLOB)) > 1024
  ) OR EXISTS (
    SELECT 1 FROM json_each(NEW.relation_judgments_json)
    GROUP BY json_extract(value, '$.revisionId') HAVING COUNT(*) > 1
  ) THEN RAISE(ABORT, 'invalid relation judgments') END;
END;

CREATE TRIGGER cg_interpretations_historical_relation_update
BEFORE UPDATE OF historical_relation_kind, historical_relation_revision_id,
  historical_relation_confidence, historical_relation_explanation ON cg_interpretations
BEGIN
  SELECT RAISE(ABORT, 'historical relation metadata is immutable');
END;

CREATE TRIGGER cg_interpretations_relation_judgments_update
BEFORE UPDATE OF relation_judgments_json ON cg_interpretations
BEGIN
  SELECT RAISE(ABORT, 'relation judgments are immutable');
END;

ALTER TABLE cg_relation_candidates RENAME TO cg_relation_candidates_single_v19;
CREATE TABLE cg_relation_candidates (
  candidate_id TEXT PRIMARY KEY,
  interpretation_id TEXT NOT NULL REFERENCES cg_interpretations (interpretation_id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id) ON DELETE CASCADE,
  from_proposal_id TEXT REFERENCES cg_proposals (proposal_id),
  from_cognition_id TEXT REFERENCES cg_cognitions (cognition_id),
  from_revision_id TEXT REFERENCES cg_revisions (cognitive_revision_id),
  to_cognition_id TEXT NOT NULL REFERENCES cg_cognitions (cognition_id),
  to_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  relation_type TEXT NOT NULL CHECK (
    relation_type IN ('SUPPORTS', 'CONTRADICTS', 'REFINES', 'NARROWS', 'SUPERSEDES', 'APPLIES_TO', 'RELATED')
  ),
  confidence REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  explanation TEXT CHECK (explanation IS NULL OR length(CAST(explanation AS BLOB)) <= 1024),
  state TEXT NOT NULL CHECK (state IN ('PROPOSED', 'ACCEPTED', 'REJECTED', 'HISTORICAL')),
  decision_reason_code TEXT,
  admission_decision_id TEXT REFERENCES cg_admission_decisions (admission_decision_id),
  accepted_relation_id TEXT REFERENCES cg_relations (relation_id),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK ((from_cognition_id IS NULL) = (from_revision_id IS NULL)),
  CHECK ((state IN ('ACCEPTED', 'HISTORICAL')) = (accepted_relation_id IS NOT NULL)),
  CHECK (state NOT IN ('ACCEPTED', 'HISTORICAL') OR admission_decision_id IS NOT NULL),
  UNIQUE (interpretation_id, to_revision_id, relation_type)
);
INSERT INTO cg_relation_candidates SELECT * FROM cg_relation_candidates_single_v19;
DROP TABLE cg_relation_candidates_single_v19;
CREATE INDEX cg_relation_candidates_operation
  ON cg_relation_candidates (operation_id, created_at_ms, candidate_id);
CREATE INDEX cg_relation_candidates_target
  ON cg_relation_candidates (to_revision_id, state, candidate_id);
CREATE INDEX cg_relation_candidates_accepted
  ON cg_relation_candidates (accepted_relation_id) WHERE state = 'ACCEPTED';

UPDATE sl_schema_metadata SET schema_version = 20
WHERE metadata_id = 1 AND schema_version = 19;
