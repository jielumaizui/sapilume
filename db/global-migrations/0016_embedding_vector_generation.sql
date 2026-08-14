-- P2-02C: role-specific model limits and the rebuildable local vector
-- generation. UserControl remains the profile owner, Cognition remains the
-- document/head owner, and DataLifecycle remains the permission/delete owner.
-- app_cognition_vector_* contains only derived generation state and vectors.

CREATE TABLE migration_0016_dropped_model_profiles (
  profile_id TEXT PRIMARY KEY,
  model_role TEXT NOT NULL,
  credential_ref TEXT
);
INSERT INTO migration_0016_dropped_model_profiles (profile_id, model_role, credential_ref)
SELECT profile_id, model_role, credential_ref
FROM uc_cognition_model_profiles
WHERE model_role <> 'LLM';

-- Pre-0016 non-LLM rows had LLM-shaped token columns and therefore no
-- executable Embedding/Reranker limits contract. Do not reinterpret them.
-- Revoke any manually-created matching grant and enqueue exact credential
-- cleanup before those unexecutable profiles leave the active owner table.
-- Before this migration the only credential producer was the LLM profile
-- path, so cleanup must use that historical service even if a row's role was
-- changed outside the supported application path.
INSERT OR IGNORE INTO uc_credential_cleanup_operations (
  cleanup_id, service, account, owner_kind, owner_id, status,
  attempt_count, due_at_ms, created_at_ms
)
SELECT
  'migration-0016:' || profile_id,
  'com.sapilume.cognition-model.llm',
  credential_ref,
  'MODEL_PROFILE',
  profile_id,
  'PENDING',
  0,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM migration_0016_dropped_model_profiles
WHERE credential_ref IS NOT NULL;

UPDATE dl_data_use_generations
SET current_generation = current_generation + 1,
    updated_at_ms = MAX(updated_at_ms, 1)
WHERE use_kind = 'MODEL_PROCESSING'
  AND EXISTS (
    SELECT 1
    FROM dl_data_use_grants AS grant
    JOIN migration_0016_dropped_model_profiles AS profile
      ON json_extract(grant.scope_json, '$.provider.value') = profile.profile_id
    WHERE grant.use_kind = 'MODEL_PROCESSING' AND grant.state = 'granted'
      AND json_extract(grant.scope_json, '$.provider.mode') = 'EXACT'
  );

UPDATE dl_owner_generation_watermarks
SET permission_generation = permission_generation + 1,
    updated_at_ms = MAX(updated_at_ms, 1)
WHERE metadata_id = 1
  AND EXISTS (
    SELECT 1
    FROM dl_data_use_grants AS grant
    JOIN migration_0016_dropped_model_profiles AS profile
      ON json_extract(grant.scope_json, '$.provider.value') = profile.profile_id
    WHERE grant.use_kind = 'MODEL_PROCESSING' AND grant.state = 'granted'
      AND json_extract(grant.scope_json, '$.provider.mode') = 'EXACT'
  );

UPDATE dl_data_use_grants
SET state = 'revoked',
    generation = (
      SELECT current_generation FROM dl_data_use_generations
      WHERE use_kind = 'MODEL_PROCESSING'
    ),
    updated_at_ms = MAX(updated_at_ms, created_at_ms)
WHERE use_kind = 'MODEL_PROCESSING' AND state = 'granted'
  AND json_extract(scope_json, '$.provider.mode') = 'EXACT'
  AND json_extract(scope_json, '$.provider.value') IN (
    SELECT profile_id FROM migration_0016_dropped_model_profiles
  );

ALTER TABLE uc_cognition_model_profiles RENAME TO uc_cognition_model_profiles_v2;
CREATE TABLE uc_cognition_model_profiles (
  profile_id TEXT PRIMARY KEY,
  model_role TEXT NOT NULL CHECK (model_role IN ('LLM', 'EMBEDDING', 'RERANKER')),
  adapter_kind TEXT NOT NULL CHECK (adapter_kind = 'OPENAI_COMPATIBLE'),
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
    )
  )
);

INSERT INTO uc_cognition_model_profiles (
  profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
  credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
  state, generation, created_at_ms, updated_at_ms
)
SELECT
  profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
  credential_ref, credential_fingerprint,
  json_object(
    'kind', 'LLM',
    'inputBudgetTokens', input_budget_tokens,
    'outputBudgetTokens', output_budget_tokens,
    'timeoutMs', timeout_ms
  ),
  capability_fingerprint, state, generation, created_at_ms, updated_at_ms
FROM uc_cognition_model_profiles_v2
WHERE model_role = 'LLM';

DROP TABLE uc_cognition_model_profiles_v2;
CREATE UNIQUE INDEX uc_cognition_model_profiles_single_active
  ON uc_cognition_model_profiles (model_role) WHERE state = 'active';
DROP TABLE migration_0016_dropped_model_profiles;

CREATE TABLE app_cognition_vector_generations (
  generation_id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  destination_fingerprint TEXT NOT NULL CHECK (destination_fingerprint GLOB 'sha256:*'),
  capability_fingerprint TEXT NOT NULL CHECK (capability_fingerprint GLOB 'sha256:*'),
  model_id TEXT NOT NULL,
  dimension INTEGER NOT NULL CHECK (dimension BETWEEN 1 AND 16384),
  normalization TEXT NOT NULL CHECK (normalization = 'L2'),
  permission_id TEXT NOT NULL,
  permission_generation INTEGER NOT NULL CHECK (permission_generation >= 1),
  deletion_generation INTEGER NOT NULL CHECK (deletion_generation >= 0),
  cognition_watermark INTEGER NOT NULL CHECK (cognition_watermark >= 0),
  current_head_digest TEXT NOT NULL CHECK (length(current_head_digest) = 64),
  expected_item_count INTEGER NOT NULL CHECK (expected_item_count >= 0),
  status TEXT NOT NULL CHECK (status IN ('BUILDING', 'ACTIVE', 'FAILED', 'RETIRED')),
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  activated_at_ms INTEGER,
  terminal_at_ms INTEGER,
  CHECK ((status IN ('ACTIVE', 'RETIRED')) = (activated_at_ms IS NOT NULL)),
  CHECK ((status IN ('FAILED', 'RETIRED')) = (terminal_at_ms IS NOT NULL))
);
CREATE UNIQUE INDEX app_cognition_vector_single_active
  ON app_cognition_vector_generations (status) WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX app_cognition_vector_single_building
  ON app_cognition_vector_generations (status) WHERE status = 'BUILDING';

CREATE TABLE app_cognition_vector_items (
  generation_id TEXT NOT NULL REFERENCES app_cognition_vector_generations(generation_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  cognition_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'CLAIMED', 'COMPLETED', 'FAILED')),
  vector BLOB,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  lease_until_ms INTEGER,
  last_error_code TEXT,
  completed_at_ms INTEGER,
  PRIMARY KEY (generation_id, revision_id),
  UNIQUE (generation_id, ordinal),
  CHECK ((status = 'CLAIMED') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL)),
  CHECK ((status = 'COMPLETED') = (vector IS NOT NULL AND completed_at_ms IS NOT NULL))
);
CREATE INDEX app_cognition_vector_items_due
  ON app_cognition_vector_items (status, due_at_ms, generation_id, ordinal);

UPDATE sl_schema_metadata
SET schema_version = 16
WHERE metadata_id = 1 AND schema_version = 15;
