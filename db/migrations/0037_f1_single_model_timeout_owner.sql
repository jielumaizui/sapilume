-- Remove the duplicate CognitionModelProfile timeout owner. The typed
-- ConfigurationCatalog key cognition.model.timeout_ms is the sole owner for
-- both smoke and runtime model deadlines. Historical profile timeout values
-- are intentionally discarded rather than guessed or retained as fallback.

CREATE TEMP TABLE migration_0037_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0037_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM app_schema_migrations WHERE version = 36)
  AND EXISTS (SELECT 1 FROM pragma_table_info('uc_cognition_model_profiles') WHERE name = 'timeout_ms')
  AND EXISTS (SELECT 1 FROM pragma_table_info('ct_context_packs') WHERE name = 'evaluated_at_ms')
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'ct_context_packs_evaluated_at_insert'
  )
  THEN 1 ELSE 0 END;

DROP TABLE migration_0037_predecessor_guard;

ALTER TABLE uc_cognition_model_profiles RENAME TO uc_cognition_model_profiles_legacy_0037;

CREATE TABLE uc_cognition_model_profiles (
  profile_id TEXT PRIMARY KEY,
  adapter_kind TEXT NOT NULL CHECK (adapter_kind IN ('OPENAI_COMPATIBLE')),
  endpoint_url TEXT NOT NULL,
  model_id TEXT NOT NULL,
  processing_location TEXT NOT NULL CHECK (processing_location IN ('LOCAL', 'REMOTE')),
  credential_ref TEXT,
  credential_fingerprint TEXT,
  input_budget_tokens INTEGER NOT NULL CHECK (input_budget_tokens >= 1),
  output_budget_tokens INTEGER NOT NULL CHECK (output_budget_tokens >= 1),
  state TEXT NOT NULL CHECK (state IN ('candidate', 'verified', 'active', 'retired')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK ((credential_ref IS NULL) = (credential_fingerprint IS NULL))
);

INSERT INTO uc_cognition_model_profiles
  (profile_id, adapter_kind, endpoint_url, model_id, processing_location,
   credential_ref, credential_fingerprint, input_budget_tokens,
   output_budget_tokens, state, generation, created_at_ms, updated_at_ms)
SELECT profile_id, adapter_kind, endpoint_url, model_id, processing_location,
       credential_ref, credential_fingerprint, input_budget_tokens,
       output_budget_tokens, state, generation, created_at_ms, updated_at_ms
FROM uc_cognition_model_profiles_legacy_0037;

DROP TABLE uc_cognition_model_profiles_legacy_0037;

CREATE UNIQUE INDEX uc_cognition_model_profiles_single_active
  ON uc_cognition_model_profiles (state) WHERE state = 'active';

CREATE TEMP TABLE migration_0037_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0037_integrity_guard (valid)
SELECT CASE WHEN
  NOT EXISTS (SELECT 1 FROM pragma_table_info('uc_cognition_model_profiles') WHERE name = 'timeout_ms')
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'index' AND name = 'uc_cognition_model_profiles_single_active'
  )
  AND NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)
  THEN 1 ELSE 0 END;

DROP TABLE migration_0037_integrity_guard;
