-- Role-aware remote model profiles (P2-02A): the single-role LLM-only
-- profile becomes a per-SapilumeModelRole (LLM/EMBEDDING/RERANKER) profile
-- with a frozen remote destination policy. The LOCAL processing kind is
-- deleted outright: LOCAL profile rows cannot outlive the contract that
-- made them classifiable and LOCAL-scoped grant rows are zeroed. Historical
-- permission snapshots are immutable facts: terminal LOCAL operations keep
-- their original snapshot; non-terminal LOCAL work is failed explicitly and
-- can never resume against a later REMOTE profile.

-- uc_cognition_model_profiles: in-place evolution. This immutable SQL does
-- not implement a second WHATWG URL parser. It migrates only a deliberately
-- narrow grammar whose canonical destination can be proven by string rules:
-- lowercase https scheme, ASCII DNS-like host containing a letter, optional
-- decimal port, and an unescaped path without query/fragment, backslash or
-- dot segments. IPv6, IP-number variants, IDN/unicode, percent escapes,
-- userinfo and every other form that requires WHATWG interpretation are not
-- guessed; those rows are deleted and any credential reference gets a
-- PENDING uc_credential_cleanup_operations entry. A honestly deleted
-- candidate beats a schema-valid profile that runtime must always reject.
ALTER TABLE uc_cognition_model_profiles RENAME TO uc_cognition_model_profiles_v1;
CREATE TABLE uc_cognition_model_profiles (
  profile_id TEXT PRIMARY KEY,
  model_role TEXT NOT NULL CHECK (model_role IN ('LLM', 'EMBEDDING', 'RERANKER')),
  adapter_kind TEXT NOT NULL CHECK (adapter_kind = 'OPENAI_COMPATIBLE'),
  endpoint_url TEXT NOT NULL,
  model_id TEXT NOT NULL,
  destination_json TEXT NOT NULL,
  credential_ref TEXT,
  credential_fingerprint TEXT,
  input_budget_tokens INTEGER NOT NULL CHECK (input_budget_tokens > 0),
  output_budget_tokens INTEGER NOT NULL CHECK (output_budget_tokens > 0),
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 1000 AND 120000),
  capability_fingerprint TEXT,
  state TEXT NOT NULL CHECK (state IN ('candidate', 'verified', 'active', 'retired')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK ((credential_ref IS NULL) = (credential_fingerprint IS NULL)),
  -- The destination floor: any future write path fails fast on a malformed
  -- or policy-breaking frozen destination.
  CHECK (json_valid(destination_json)),
  CHECK (json_extract(destination_json, '$.scheme') = 'https'),
  CHECK (length(json_extract(destination_json, '$.host')) > 0),
  CHECK (json_extract(destination_json, '$.port') BETWEEN 1 AND 65535),
  CHECK (json_extract(destination_json, '$.tls') = 'required'),
  CHECK (json_extract(destination_json, '$.proxy') = 'none'),
  CHECK (json_extract(destination_json, '$.redirect') = 'deny'),
  CHECK (json_extract(destination_json, '$.transport') = 'https-fetch/1')
);

-- Every retained row belongs to the narrow, directly canonical grammar
-- above. The differential migration test applies the runtime
-- freezeModelDestination function to every retained row and requires exact
-- canonical JSON equality.
INSERT INTO uc_cognition_model_profiles (
  profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
  credential_ref, credential_fingerprint, input_budget_tokens, output_budget_tokens,
  timeout_ms, capability_fingerprint,
  state, generation, created_at_ms, updated_at_ms
)
SELECT
  parsed.profile_id,
  'LLM',
  parsed.adapter_kind,
  parsed.endpoint_url,
  parsed.model_id,
  json_object(
    'scheme', 'https',
    'host', parsed.host,
    'port', parsed.port,
    'basePath', parsed.base_path,
    'tls', 'required',
    'proxy', 'none',
    'redirect', 'deny',
    'transport', 'https-fetch/1'
  ),
  parsed.credential_ref,
  parsed.credential_fingerprint,
  parsed.input_budget_tokens,
  parsed.output_budget_tokens,
  COALESCE((
    SELECT CASE
      WHEN json_valid(value_json)
        AND json_type(value_json) = 'integer'
        AND json_extract(value_json, '$') BETWEEN 1000 AND 120000
      THEN json_extract(value_json, '$')
    END
    FROM app_configuration_values
    WHERE key = 'cognition.model.timeout_ms'
  ), 30000),
  NULL,
  parsed.state,
  parsed.generation,
  parsed.created_at_ms,
  parsed.updated_at_ms
FROM (
  SELECT
    profile.*,
    lower(CASE
      WHEN authority GLOB '[[]*'
      THEN substr(authority, 1, instr(authority, ']'))
      WHEN instr(authority, ':') > 0
      THEN substr(authority, 1, instr(authority, ':') - 1)
      ELSE authority
    END) AS host,
    CASE
      WHEN authority GLOB '[[]*]'
      THEN 443
      WHEN authority GLOB '[[]*]:*'
      THEN CAST(substr(authority, instr(authority, ']') + 2) AS INTEGER)
      WHEN instr(authority, ':') > 0
      THEN CAST(substr(authority, instr(authority, ':') + 1) AS INTEGER)
      ELSE 443
    END AS port,
    CASE
      WHEN instr(substr(endpoint_url, 9), '/') > 0
      THEN substr(substr(endpoint_url, 9), instr(substr(endpoint_url, 9), '/'))
      ELSE '/'
    END AS base_path
  FROM (
    SELECT
      v1.*,
      CASE
        WHEN instr(substr(endpoint_url, 9), '/') > 0
        THEN substr(substr(endpoint_url, 9), 1, instr(substr(endpoint_url, 9), '/') - 1)
        ELSE substr(endpoint_url, 9)
      END AS authority
    FROM uc_cognition_model_profiles_v1 AS v1
    WHERE v1.processing_location = 'REMOTE'
  ) AS profile
) AS parsed
WHERE
  substr(parsed.endpoint_url, 1, 8) = 'https://'
  -- Reject every byte outside visible ASCII, and every token that would
  -- require URL decoding or change authority/path interpretation.
  AND parsed.endpoint_url NOT GLOB '*[^!-~]*'
  AND instr(parsed.endpoint_url, '?') = 0
  AND instr(parsed.endpoint_url, '#') = 0
  AND instr(parsed.endpoint_url, '%') = 0
  AND instr(parsed.endpoint_url, char(92)) = 0
  -- DNS-like host only. Requiring a letter deliberately excludes WHATWG's
  -- alternative IPv4-number forms; bracketed IPv6 is also outside this SQL
  -- grammar rather than being approximated.
  AND parsed.authority NOT GLOB '[[]*'
  AND length(parsed.host) > 0
  AND parsed.host GLOB '*[A-Za-z]*'
  AND parsed.host NOT GLOB '*[^A-Za-z0-9.-]*'
  AND (
    instr(parsed.authority, ':') = 0
    OR (
      instr(parsed.authority, ':') > 1
      AND length(substr(parsed.authority, instr(parsed.authority, ':') + 1)) BETWEEN 1 AND 5
      AND substr(parsed.authority, instr(parsed.authority, ':') + 1) NOT GLOB '*[^0-9]*'
      AND substr(parsed.authority, 1, instr(parsed.authority, ':') - 1) NOT GLOB '*:*'
    )
  )
  AND parsed.port BETWEEN 1 AND 65535
  -- The safe path subset is already canonical: no escapes, browser-only
  -- punctuation or dot-segment normalization remains to perform.
  AND parsed.base_path NOT GLOB '*[^A-Za-z0-9._~!$&''()*+,;=:@/-]*'
  AND parsed.base_path <> '/.'
  AND parsed.base_path <> '/..'
  AND parsed.base_path NOT GLOB '*/./*'
  AND parsed.base_path NOT GLOB '*/../*'
  AND parsed.base_path NOT GLOB '*/.'
  AND parsed.base_path NOT GLOB '*/..';

-- Every row that cannot continue — all LOCAL rows and every unmigratable
-- REMOTE row — leaves with its credential cleanup enqueued first.
INSERT OR IGNORE INTO uc_credential_cleanup_operations (
  cleanup_id, service, account, owner_kind, owner_id, status,
  attempt_count, due_at_ms, created_at_ms
)
SELECT
  'migration-0014:' || profile_id,
  'com.sapilume.cognition-model.llm',
  credential_ref,
  'MODEL_PROFILE',
  profile_id,
  'PENDING',
  0,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM uc_cognition_model_profiles_v1
WHERE credential_ref IS NOT NULL
  AND profile_id NOT IN (SELECT profile_id FROM uc_cognition_model_profiles);
DELETE FROM uc_cognition_model_profiles_v1;
DROP TABLE uc_cognition_model_profiles_v1;

-- The LLM profile is now the sole timeout owner. Historical configuration
-- revisions remain auditable, while the old current global value is removed
-- after its effective value has been copied into every migrated profile.
DELETE FROM app_configuration_values WHERE key = 'cognition.model.timeout_ms';
CREATE UNIQUE INDEX uc_cognition_model_profiles_single_active
  ON uc_cognition_model_profiles (model_role) WHERE state = 'active';

-- cg_model_calls.model_role stays 'INTERPRETATION': that column is the
-- cognition pipeline call-purpose axis, not a SapilumeModelRole; the
-- profile linkage travels through model_profile_fingerprint. Rebuilding the
-- table would drag the cg_interpretations/cg_proposals FK chain into a
-- multi-table rewrite for zero behavioral change.

-- LOCAL-scoped grants authorize a processing kind that no longer exists.
DELETE FROM dl_data_use_grants
WHERE json_extract(scope_json, '$.processingLocation.mode') = 'EXACT'
  AND json_extract(scope_json, '$.processingLocation.value') = 'LOCAL';

-- A frozen permission snapshot is historical authorization evidence, not a
-- label that a migration may reinterpret. Preserve every terminal LOCAL
-- snapshot byte-for-byte. Work that was still capable of sending or
-- committing content is terminalized under its original facts; it must be
-- started again only after the user grants an exact REMOTE profile.
UPDATE cg_explicit_commands
SET final_result = 'FAILED',
    final_detail_code = 'MODEL_PROFILE_SNAPSHOT_STALE_MIGRATION',
    finalized_at_ms = (
      SELECT MAX(cg_operations.created_at_ms, cg_operations.updated_at_ms)
      FROM cg_operations
      WHERE cg_operations.operation_id = cg_explicit_commands.operation_id
    )
WHERE final_result IS NULL
  AND operation_id IN (
    SELECT operation_id
    FROM cg_operations
    WHERE state NOT IN (
      'completed', 'needs_target', 'blocked_model_setup', 'blocked_permission',
      'conflict', 'failed', 'discarded_deleted_generation', 'discarded_by_restore'
    )
      AND permission_snapshot_json IS NOT NULL
      AND json_valid(permission_snapshot_json)
      AND json_extract(permission_snapshot_json, '$.processingLocation') = 'LOCAL'
  );

UPDATE cg_operations
SET state = 'failed',
    due_at_ms = NULL,
    waiting_deadline_ms = NULL,
    last_error_code = 'MODEL_PROFILE_SNAPSHOT_STALE_MIGRATION',
    claim_token = NULL,
    claimed_at_ms = NULL,
    lease_until_ms = NULL,
    failure_code = 'MODEL_PROFILE_SNAPSHOT_STALE_MIGRATION',
    updated_at_ms = MAX(created_at_ms, updated_at_ms),
    terminal_at_ms = MAX(created_at_ms, updated_at_ms)
WHERE state NOT IN (
    'completed', 'needs_target', 'blocked_model_setup', 'blocked_permission',
    'conflict', 'failed', 'discarded_deleted_generation', 'discarded_by_restore'
  )
  AND permission_snapshot_json IS NOT NULL
  AND json_valid(permission_snapshot_json)
  AND json_extract(permission_snapshot_json, '$.processingLocation') = 'LOCAL';

UPDATE sl_schema_metadata
SET schema_version = 14
WHERE metadata_id = 1 AND schema_version = 13;
