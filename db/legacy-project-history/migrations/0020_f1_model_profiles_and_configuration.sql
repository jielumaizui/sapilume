-- F1-02: CognitionModelProfile non-secret state (UserControl) and the typed
-- ConfigurationCatalog storage. Secrets never enter these tables: a profile
-- stores only the credential's account reference and its irreversible
-- fingerprint. Configuration values change only through owner typed commands
-- with an expected-revision CAS; every attempt leaves a revision row.

-- Predecessor shape guard: this migration only runs on the frozen v19 shape.
CREATE TABLE migration_0020_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0020_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dl_data_use_grants')
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'se_file_sources')
  AND NOT EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'uc_cognition_model_profiles'
  )
  AND NOT EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_configuration_values'
  )
THEN 1 ELSE 0 END;

DROP TABLE migration_0020_predecessor_guard;

-- The LLM role's profile state. F1-02 creates and edits candidates only;
-- smoke/activation arrives with its real consumer (F1-04) against this same
-- table, so the lifecycle states and the single-active invariant are part of
-- the table contract now. Editing any of provider/model/location bumps the
-- profile generation so older scoped grants stop matching.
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
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms >= 1000 AND timeout_ms <= 120000),
  state TEXT NOT NULL CHECK (state IN ('candidate', 'verified', 'active', 'retired')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK ((credential_ref IS NULL) = (credential_fingerprint IS NULL))
);

-- At most one active CognitionModel profile at any time.
CREATE UNIQUE INDEX uc_cognition_model_profiles_single_active
  ON uc_cognition_model_profiles (state) WHERE state = 'active';

-- Typed configuration overrides. Only ConfigurationCatalog-registered keys
-- with an owner typed command may appear; values are JSON-encoded typed
-- values, never secrets or content.
CREATE TABLE app_configuration_values (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  updated_at_ms INTEGER NOT NULL
);

-- One row per attempted change: the CAS input, the outcome and the apply
-- mode. Rejected attempts keep value_json NULL (no content) and never
-- replace the effective value.
CREATE TABLE app_configuration_revisions (
  revision_id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  value_json TEXT,
  expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
  applied_revision INTEGER NOT NULL CHECK (applied_revision >= 0),
  apply_mode TEXT NOT NULL
    CHECK (apply_mode IN ('HOT', 'NEXT_OPERATION', 'REBUILD_REQUIRED', 'RESTART_REQUIRED')),
  result TEXT NOT NULL CHECK (result IN ('applied', 'rejected')),
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX app_configuration_revisions_key
  ON app_configuration_revisions (key, created_at_ms);

-- The migration must leave the database referentially intact.
CREATE TABLE migration_0020_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0020_integrity_guard (valid)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check) THEN 1 ELSE 0 END;

DROP TABLE migration_0020_integrity_guard;
