-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- The existing profile owner now selects the actual LLM wire protocol.
CREATE TABLE uc_cognition_model_profiles_next (
  profile_id TEXT PRIMARY KEY,
  model_role TEXT NOT NULL CHECK (model_role IN ('LLM', 'EMBEDDING', 'RERANKER')),
  adapter_kind TEXT NOT NULL CHECK (adapter_kind IN ('OPENAI_COMPATIBLE', 'OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES')),
  endpoint_url TEXT NOT NULL,
  model_id TEXT NOT NULL,
  destination_json TEXT NOT NULL,
  credential_ref TEXT,
  credential_fingerprint TEXT,
  limits_json TEXT NOT NULL CHECK (json_valid(limits_json)),
  capability_fingerprint TEXT,
  state TEXT NOT NULL CHECK (state IN ('candidate', 'verified', 'active', 'retired')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK (model_role = 'LLM' OR adapter_kind = 'OPENAI_COMPATIBLE'),
  CHECK ((credential_ref IS NULL) = (credential_fingerprint IS NULL)),
  CHECK (json_valid(destination_json)),
  CHECK (json_extract(destination_json, '$.scheme') = 'https'),
  CHECK (length(json_extract(destination_json, '$.host')) > 0),
  CHECK (json_extract(destination_json, '$.port') BETWEEN 1 AND 65535),
  CHECK (json_extract(destination_json, '$.tls') = 'required'),
  CHECK (json_extract(destination_json, '$.proxy') = 'none'),
  CHECK (json_extract(destination_json, '$.redirect') = 'deny'),
  CHECK (json_extract(destination_json, '$.transport') = 'https-fetch/1'),
  CHECK (
    (
      model_role = 'LLM'
      AND json_extract(limits_json, '$.kind') = 'LLM'
      AND json_type(limits_json, '$.inputBudgetTokens') = 'integer'
      AND json_extract(limits_json, '$.inputBudgetTokens') > 0
      AND json_type(limits_json, '$.outputBudgetTokens') = 'integer'
      AND json_extract(limits_json, '$.outputBudgetTokens') > 0
      AND json_type(limits_json, '$.timeoutMs') = 'integer'
      AND json_extract(limits_json, '$.timeoutMs') BETWEEN 1000 AND 120000
    ) OR (
      model_role = 'EMBEDDING'
      AND json_extract(limits_json, '$.kind') = 'EMBEDDING'
      AND json_type(limits_json, '$.dimension') = 'integer'
      AND json_extract(limits_json, '$.dimension') BETWEEN 1 AND 16384
      AND json_type(limits_json, '$.timeoutMs') = 'integer'
      AND json_extract(limits_json, '$.timeoutMs') BETWEEN 1000 AND 120000
    ) OR (
      model_role = 'RERANKER'
      AND json_extract(limits_json, '$.kind') = 'RERANKER'
      AND json_type(limits_json, '$.candidateLimit') = 'integer'
      AND json_extract(limits_json, '$.candidateLimit') BETWEEN 1 AND 100
      AND json_type(limits_json, '$.timeoutMs') = 'integer'
      AND json_extract(limits_json, '$.timeoutMs') BETWEEN 1000 AND 120000
    )
  )
);

INSERT INTO uc_cognition_model_profiles_next SELECT * FROM uc_cognition_model_profiles;
DROP TRIGGER ct_evidence_qa_qualifications_exact_profile;
DROP TABLE uc_cognition_model_profiles;
ALTER TABLE uc_cognition_model_profiles_next RENAME TO uc_cognition_model_profiles;
CREATE UNIQUE INDEX uc_cognition_model_profiles_single_active
  ON uc_cognition_model_profiles (model_role) WHERE state = 'active';
CREATE TRIGGER ct_evidence_qa_qualifications_exact_profile
BEFORE INSERT ON ct_evidence_qa_qualifications
WHEN NOT EXISTS (
  SELECT 1 FROM uc_cognition_model_profiles AS profile
  WHERE profile.profile_id = NEW.profile_id
    AND profile.model_role = 'LLM'
    AND profile.state IN ('verified', 'active')
    AND profile.generation = NEW.profile_generation
    AND profile.model_id = NEW.model_id
)
BEGIN
  SELECT RAISE(ABORT, 'Evidence QA qualification profile is not current');
END;
UPDATE sl_schema_metadata SET schema_version = 52 WHERE metadata_id = 1 AND schema_version = 51;
