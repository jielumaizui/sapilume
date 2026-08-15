-- P2-03B: consolidation remains a purpose of the existing Cognition owner.
-- cg_operations continues to own lease/retry/terminal state; the cut table is
-- immutable input, never a second work queue or cognition head owner.

ALTER TABLE cg_operations
  ADD COLUMN operation_kind TEXT NOT NULL DEFAULT 'INTERPRETATION'
  CHECK (operation_kind IN ('INTERPRETATION', 'CONSOLIDATION'));

-- model_role was the historical F1 call-purpose axis, not SapilumeModelRole.
-- Make that history explicit and let the active column name the real call.
ALTER TABLE cg_model_calls RENAME COLUMN model_role TO historical_model_role;
ALTER TABLE cg_model_calls
  ADD COLUMN call_kind TEXT NOT NULL DEFAULT 'INTERPRETATION'
  CHECK (call_kind IN ('INTERPRETATION', 'CONSOLIDATION'));
ALTER TABLE cg_model_calls
  ADD COLUMN consolidation_judgment_json TEXT
  CHECK (consolidation_judgment_json IS NULL OR json_valid(consolidation_judgment_json));

CREATE TABLE cg_consolidation_cuts (
  cut_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE
    REFERENCES cg_operations (operation_id) ON DELETE CASCADE,
  episode_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  cut_seq INTEGER NOT NULL CHECK (cut_seq >= 1),
  cut_digest TEXT NOT NULL UNIQUE,
  input_revision_ids_json TEXT NOT NULL CHECK (
    json_valid(input_revision_ids_json) AND json_type(input_revision_ids_json) = 'array'
    AND json_array_length(input_revision_ids_json) BETWEEN 2 AND 8
  ),
  evidence_span_refs_json TEXT NOT NULL CHECK (
    json_valid(evidence_span_refs_json) AND json_type(evidence_span_refs_json) = 'array'
    AND json_array_length(evidence_span_refs_json) BETWEEN 1 AND 16
  ),
  allowed_influence_json TEXT NOT NULL CHECK (
    json_valid(allowed_influence_json) AND json_type(allowed_influence_json) = 'array'
    AND json_array_length(allowed_influence_json) BETWEEN 1 AND 5
  ),
  denied_agent_ids_json TEXT NOT NULL CHECK (
    json_valid(denied_agent_ids_json) AND json_type(denied_agent_ids_json) = 'array'
    AND json_array_length(denied_agent_ids_json) <= 64
  ),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (episode_id, cut_seq),
  FOREIGN KEY (episode_id, subject_key)
    REFERENCES cg_conversation_episodes (episode_id, subject_key)
);
CREATE INDEX cg_consolidation_cuts_subject
  ON cg_consolidation_cuts (subject_key, episode_id, cut_seq);
CREATE TRIGGER cg_consolidation_cuts_immutable
BEFORE UPDATE ON cg_consolidation_cuts
BEGIN
  SELECT RAISE(ABORT, 'consolidation cut is immutable');
END;

UPDATE sl_schema_metadata
SET schema_version = 19
WHERE metadata_id = 1 AND schema_version = 18;
