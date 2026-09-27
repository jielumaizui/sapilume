-- Retain transport facts on Cognition's existing relevance attempt, separately from relation validity.
ALTER TABLE cg_external_evidence_relation_attempts
  ADD COLUMN model_settlement_json TEXT CHECK (model_settlement_json IS NULL OR json_valid(model_settlement_json));
ALTER TABLE cg_external_evidence_relation_attempts
  ADD COLUMN model_settled_at_ms INTEGER;

UPDATE sl_schema_metadata SET schema_version = 51
WHERE metadata_id = 1 AND schema_version = 50;
