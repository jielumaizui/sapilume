-- P2-04B: open the first real remote Reranker profile consumer and extend
-- Context's immutable retrieval trace with its content-free outcome/receipt.

ALTER TABLE uc_cognition_model_profiles RENAME TO uc_cognition_model_profiles_v16;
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

INSERT INTO uc_cognition_model_profiles (
  profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
  credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
  state, generation, created_at_ms, updated_at_ms
)
SELECT profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
       credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
       state, generation, created_at_ms, updated_at_ms
FROM uc_cognition_model_profiles_v16;

DROP TABLE uc_cognition_model_profiles_v16;
CREATE UNIQUE INDEX uc_cognition_model_profiles_single_active
  ON uc_cognition_model_profiles (model_role) WHERE state = 'active';

-- P2-02C stored the MODEL_PROCESSING use-wide generation instead of the
-- frozen grant's own generation. Repair only still-granted rebuildable cuts;
-- revoked cuts remain stale and cannot regain eligibility through migration.
UPDATE app_cognition_vector_generations AS generation
SET permission_generation = (
  SELECT grant.generation FROM dl_data_use_grants AS grant
  WHERE grant.permission_id = generation.permission_id
    AND grant.use_kind = 'MODEL_PROCESSING' AND grant.state = 'granted'
)
WHERE generation.status IN ('BUILDING', 'ACTIVE')
  AND EXISTS (
    SELECT 1 FROM dl_data_use_grants AS grant
    WHERE grant.permission_id = generation.permission_id
      AND grant.use_kind = 'MODEL_PROCESSING' AND grant.state = 'granted'
  );

DROP TRIGGER ct_context_retrieval_traces_live_insert;
DROP TRIGGER ct_context_retrieval_traces_immutable;
ALTER TABLE ct_context_retrieval_traces RENAME TO ct_context_retrieval_traces_v23;

CREATE TABLE ct_context_retrieval_traces (
  pack_id TEXT PRIMARY KEY REFERENCES ct_context_packs(pack_id) ON DELETE CASCADE,
  evaluated_at_ms INTEGER NOT NULL,
  cognition_watermark INTEGER NOT NULL CHECK (cognition_watermark >= 0),
  context_watermark INTEGER NOT NULL CHECK (context_watermark >= 0),
  eligibility_digest TEXT CHECK (eligibility_digest IS NULL OR (
    length(eligibility_digest) = 64 AND eligibility_digest NOT GLOB '*[^0-9a-f]*'
  )),
  deletion_generation INTEGER CHECK (deletion_generation IS NULL OR deletion_generation >= 0),
  eligible_count INTEGER NOT NULL CHECK (eligible_count >= 0),
  rejection_counts_json TEXT CHECK (
    rejection_counts_json IS NULL OR (
      json_valid(rejection_counts_json)
      AND json_type(rejection_counts_json) = 'object'
      AND json_remove(
        rejection_counts_json,
        '$.DELIVERY_DENIED', '$.INFLUENCE_NOT_RETRIEVAL',
        '$.NOT_YET_EFFECTIVE', '$.TEMPORALLY_EXPIRED'
      ) = '{}'
      AND COALESCE(json_type(rejection_counts_json, '$.DELIVERY_DENIED'), '') = 'integer'
      AND json_extract(rejection_counts_json, '$.DELIVERY_DENIED') >= 0
      AND COALESCE(json_type(rejection_counts_json, '$.INFLUENCE_NOT_RETRIEVAL'), '') = 'integer'
      AND json_extract(rejection_counts_json, '$.INFLUENCE_NOT_RETRIEVAL') >= 0
      AND COALESCE(json_type(rejection_counts_json, '$.NOT_YET_EFFECTIVE'), '') = 'integer'
      AND json_extract(rejection_counts_json, '$.NOT_YET_EFFECTIVE') >= 0
      AND COALESCE(json_type(rejection_counts_json, '$.TEMPORALLY_EXPIRED'), '') = 'integer'
      AND json_extract(rejection_counts_json, '$.TEMPORALLY_EXPIRED') >= 0
    )
  ),
  lexical_candidate_count INTEGER NOT NULL CHECK (lexical_candidate_count >= 0),
  lexical_state TEXT NOT NULL CHECK (
    lexical_state IN ('USED', 'NOT_USED_EMPTY_QUERY', 'UNAVAILABLE_HISTORICAL')
  ),
  vector_candidate_count INTEGER NOT NULL CHECK (vector_candidate_count >= 0),
  vector_state TEXT NOT NULL CHECK (vector_state IN (
    'USED', 'DISABLED_EMPTY_QUERY', 'DISABLED_PERMISSION', 'DISABLED_INDEX',
    'DISABLED_FAILURE', 'DISABLED_STALE', 'DISABLED_CAPACITY', 'UNAVAILABLE_HISTORICAL'
  )),
  relation_candidate_count INTEGER NOT NULL CHECK (relation_candidate_count >= 0),
  relation_state TEXT NOT NULL CHECK (relation_state IN (
    'USED', 'NOT_USED_NO_SEEDS', 'NOT_USED_NO_MATCHES', 'UNAVAILABLE_HISTORICAL'
  )),
  rerank_candidate_count INTEGER NOT NULL CHECK (rerank_candidate_count >= 0),
  rerank_state TEXT NOT NULL CHECK (rerank_state IN (
    'USED', 'NOT_USED_NO_CANDIDATES', 'NOT_USED_EMPTY_QUERY',
    'DISABLED_PROFILE', 'DISABLED_PERMISSION',
    'DISABLED_PROVENANCE', 'DISABLED_DEADLINE',
    'DISABLED_FAILURE', 'DISABLED_STALE', 'UNAVAILABLE_HISTORICAL'
  )),
  rerank_receipt_json TEXT CHECK (rerank_receipt_json IS NULL OR (
    json_valid(rerank_receipt_json)
    AND json_type(rerank_receipt_json) = 'object'
    AND json_remove(
      rerank_receipt_json,
      '$.profileId', '$.profileGeneration', '$.permissionId', '$.permissionGeneration',
      '$.destinationFingerprint', '$.capabilityFingerprint', '$.candidateDigest'
    ) = '{}'
    AND length(json_extract(rerank_receipt_json, '$.profileId')) > 0
    AND json_type(rerank_receipt_json, '$.profileGeneration') = 'integer'
    AND json_extract(rerank_receipt_json, '$.profileGeneration') > 0
    AND length(json_extract(rerank_receipt_json, '$.permissionId')) > 0
    AND json_type(rerank_receipt_json, '$.permissionGeneration') = 'integer'
    AND json_extract(rerank_receipt_json, '$.permissionGeneration') > 0
    AND length(json_extract(rerank_receipt_json, '$.destinationFingerprint')) = 71
    AND json_extract(rerank_receipt_json, '$.destinationFingerprint') GLOB 'sha256:[0-9a-f]*'
    AND substr(json_extract(rerank_receipt_json, '$.destinationFingerprint'), 8) NOT GLOB '*[^0-9a-f]*'
    AND length(json_extract(rerank_receipt_json, '$.capabilityFingerprint')) = 71
    AND json_extract(rerank_receipt_json, '$.capabilityFingerprint') GLOB 'sha256:[0-9a-f]*'
    AND substr(json_extract(rerank_receipt_json, '$.capabilityFingerprint'), 8) NOT GLOB '*[^0-9a-f]*'
    AND length(json_extract(rerank_receipt_json, '$.candidateDigest')) = 64
    AND json_extract(rerank_receipt_json, '$.candidateDigest') NOT GLOB '*[^0-9a-f]*'
  )),
  CHECK (rerank_state <> 'USED' OR rerank_receipt_json IS NOT NULL)
);

INSERT INTO ct_context_retrieval_traces (
  pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
  eligibility_digest, deletion_generation, eligible_count, rejection_counts_json,
  lexical_candidate_count, lexical_state, vector_candidate_count, vector_state,
  relation_candidate_count, relation_state, rerank_candidate_count, rerank_state,
  rerank_receipt_json
)
SELECT pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
       eligibility_digest, deletion_generation, eligible_count, rejection_counts_json,
       lexical_candidate_count, lexical_state, vector_candidate_count, vector_state,
       relation_candidate_count, relation_state, 0, 'UNAVAILABLE_HISTORICAL', NULL
FROM ct_context_retrieval_traces_v23;

DROP TABLE ct_context_retrieval_traces_v23;

CREATE TRIGGER ct_context_retrieval_traces_live_insert
BEFORE INSERT ON ct_context_retrieval_traces
WHEN NEW.eligibility_digest IS NULL
  OR NEW.deletion_generation IS NULL
  OR NEW.rejection_counts_json IS NULL
  OR NEW.lexical_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.vector_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.relation_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.rerank_state = 'UNAVAILABLE_HISTORICAL'
BEGIN
  SELECT RAISE(ABORT, 'new retrieval trace requires a live eligibility snapshot');
END;

CREATE TRIGGER ct_context_retrieval_traces_immutable
BEFORE UPDATE ON ct_context_retrieval_traces
BEGIN
  SELECT RAISE(ABORT, 'retrieval trace is immutable');
END;

UPDATE sl_schema_metadata
SET schema_version = 24
WHERE metadata_id = 1 AND schema_version = 23;
