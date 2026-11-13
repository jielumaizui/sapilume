-- MG-01: payload redaction never erases the attempt's sending or cost facts.
-- Validate old cuts before redacting missing plans; only the original pre-send
-- unknown shape may become UNKNOWN. Historical migrations remain unchanged.
DROP TRIGGER cg_external_evidence_plan_invalidates_operation;
CREATE TABLE se_external_search_attempts_next (
  attempt_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT NOT NULL UNIQUE,
  operation_id TEXT NOT NULL REFERENCES se_external_search_operations (operation_id) ON DELETE CASCADE,
  attempt_kind TEXT NOT NULL CHECK (attempt_kind IN ('SEARCH', 'FETCH')),
  round_ordinal INTEGER NOT NULL CHECK (round_ordinal BETWEEN 1 AND 2),
  result_id TEXT,
  request_identity TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN (
    'RESERVED', 'SEND_INTENT_DURABLE', 'SENT', 'SUCCEEDED',
    'FAILED_RETRYABLE', 'FAILED_TERMINAL', 'SENT_UNKNOWN', 'CANCELLED_BEFORE_SEND'
  )),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  destination_json TEXT NOT NULL CHECK (json_valid(destination_json) AND json_type(destination_json) = 'object' AND length(CAST(destination_json AS BLOB)) <= 4096),
  input_snapshot_json TEXT CHECK (input_snapshot_json IS NULL OR (json_valid(input_snapshot_json) AND json_type(input_snapshot_json) = 'object' AND length(CAST(input_snapshot_json AS BLOB)) <= 8192)),
  accepted_input_cut_json TEXT CHECK (accepted_input_cut_json IS NULL OR (json_valid(accepted_input_cut_json) AND json_type(accepted_input_cut_json) = 'object' AND length(CAST(accepted_input_cut_json AS BLOB)) <= 8192)),
  credential_ref TEXT,
  credential_slot_ordinal INTEGER CHECK (credential_slot_ordinal IS NULL OR credential_slot_ordinal BETWEEN 1 AND 3),
  quota_pool_ref TEXT,
  reserved_credits INTEGER NOT NULL DEFAULT 0 CHECK (reserved_credits BETWEEN 0 AND 1),
  reserved_requests INTEGER NOT NULL DEFAULT 1 CHECK (reserved_requests = 1),
  reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  actual_credits INTEGER CHECK (actual_credits IS NULL OR actual_credits BETWEEN 0 AND 1),
  actual_bytes INTEGER CHECK (actual_bytes IS NULL OR actual_bytes >= 0),
  known_cost_microusd INTEGER CHECK (known_cost_microusd IS NULL OR known_cost_microusd >= 0),
  response_status INTEGER CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599),
  response_digest TEXT CHECK (response_digest IS NULL OR (length(response_digest) = 64 AND response_digest NOT GLOB '*[^0-9a-f]*')),
  error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  intent_at_ms INTEGER,
  sent_at_ms INTEGER,
  settled_at_ms INTEGER,
  CHECK ((state = 'RESERVED' AND intent_at_ms IS NULL)
      OR state = 'CANCELLED_BEFORE_SEND'
      OR (state NOT IN ('RESERVED', 'CANCELLED_BEFORE_SEND') AND intent_at_ms IS NOT NULL)),
  CHECK (state NOT IN ('RESERVED', 'SEND_INTENT_DURABLE', 'CANCELLED_BEFORE_SEND') OR sent_at_ms IS NULL),
  CHECK (CASE
    WHEN accepted_input_cut_json IS NULL THEN state IN ('RESERVED', 'SEND_INTENT_DURABLE', 'CANCELLED_BEFORE_SEND')
    WHEN json_valid(accepted_input_cut_json) THEN COALESCE(
      json_type(accepted_input_cut_json) = 'object' AND (
        (json_extract(accepted_input_cut_json, '$.schema') = 'EXTERNAL_SEARCH_CUT_REDACTED_V1'
          AND json_extract(accepted_input_cut_json, '$.reason') = 'QUERY_PLAN_DELETED'
          AND json_remove(accepted_input_cut_json, '$.schema', '$.reason') = '{}')
        OR (state = 'SENT_UNKNOWN'
          AND json_extract(accepted_input_cut_json, '$.schema') = 'EXTERNAL_SEARCH_CUT_UNKNOWN_V1'
          AND json_remove(accepted_input_cut_json, '$.schema') = '{}')
        OR (state NOT IN ('RESERVED', 'SEND_INTENT_DURABLE', 'CANCELLED_BEFORE_SEND') AND (
          (attempt_kind = 'SEARCH'
            AND json_type(accepted_input_cut_json, '$.planId') = 'text'
              AND (json_extract(accepted_input_cut_json, '$.planId') IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff')
                OR (length(CAST(json_extract(accepted_input_cut_json, '$.planId') AS BLOB)) = 36
                  AND json_extract(accepted_input_cut_json, '$.planId') GLOB '????????-????-[1-8]???-[89aAbB]???-????????????'
                  AND replace(json_extract(accepted_input_cut_json, '$.planId'), '-', '') NOT GLOB '*[^0-9a-fA-F]*'
                  AND length(replace(json_extract(accepted_input_cut_json, '$.planId'), '-', '')) = 32))
            AND json_type(accepted_input_cut_json, '$.roundOrdinal') IN ('integer', 'real')
            AND json_extract(accepted_input_cut_json, '$.roundOrdinal') IN (1, 2)
            AND json_extract(accepted_input_cut_json, '$.roundOrdinal') = round_ordinal
            AND json_type(accepted_input_cut_json, '$.queryDigest') = 'text'
            AND length(CAST(json_extract(accepted_input_cut_json, '$.queryDigest') AS BLOB)) = 64
            AND json_extract(accepted_input_cut_json, '$.queryDigest') = request_digest
            AND json_remove(accepted_input_cut_json, '$.planId', '$.roundOrdinal', '$.queryDigest') = '{}')
          OR (attempt_kind = 'FETCH'
            AND json_type(accepted_input_cut_json, '$.resultId') = 'text'
              AND (json_extract(accepted_input_cut_json, '$.resultId') IN ('00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff')
                OR (length(CAST(json_extract(accepted_input_cut_json, '$.resultId') AS BLOB)) = 36
                  AND json_extract(accepted_input_cut_json, '$.resultId') GLOB '????????-????-[1-8]???-[89aAbB]???-????????????'
                  AND replace(json_extract(accepted_input_cut_json, '$.resultId'), '-', '') NOT GLOB '*[^0-9a-fA-F]*'
                  AND length(replace(json_extract(accepted_input_cut_json, '$.resultId'), '-', '')) = 32))
            AND json_extract(accepted_input_cut_json, '$.resultId') = result_id
            AND json_type(accepted_input_cut_json, '$.url') = 'text'
            AND length(CAST(json_extract(accepted_input_cut_json, '$.url') AS BLOB)) BETWEEN 1 AND 4096
            AND json_remove(accepted_input_cut_json, '$.resultId', '$.url') = '{}')
        ))
      ), 0)
    ELSE 0 END),
  CHECK ((attempt_kind = 'SEARCH' AND result_id IS NULL AND credential_ref IS NOT NULL AND credential_slot_ordinal IS NOT NULL AND quota_pool_ref IS NOT NULL)
      OR (attempt_kind = 'FETCH' AND result_id IS NOT NULL AND credential_ref IS NULL AND credential_slot_ordinal IS NULL AND quota_pool_ref IS NULL))
);

INSERT INTO se_external_search_attempts_next (
  attempt_seq, attempt_id, operation_id, attempt_kind, round_ordinal, result_id, request_identity, state, request_digest, destination_json, input_snapshot_json, accepted_input_cut_json, credential_ref, credential_slot_ordinal, quota_pool_ref, reserved_credits, reserved_requests, reserved_bytes, actual_credits, actual_bytes, known_cost_microusd, response_status, response_digest, error_code, created_at_ms, intent_at_ms, sent_at_ms, settled_at_ms
)
SELECT
  attempt_seq,
  attempt_id,
  operation_id,
  attempt_kind,
  round_ordinal,
  result_id,
  request_identity,
  state,
  request_digest,
  destination_json,
  input_snapshot_json,
  CASE WHEN state = 'SENT_UNKNOWN' AND json(accepted_input_cut_json) = '{}'
    AND intent_at_ms IS NOT NULL AND sent_at_ms IS NULL AND settled_at_ms IS NOT NULL
    AND actual_credits IS NULL AND actual_bytes IS NULL AND known_cost_microusd IS NULL
    AND response_status IS NULL AND response_digest IS NULL
    THEN '{"schema":"EXTERNAL_SEARCH_CUT_UNKNOWN_V1"}'
    ELSE accepted_input_cut_json END,
  credential_ref,
  credential_slot_ordinal,
  quota_pool_ref,
  reserved_credits,
  reserved_requests,
  reserved_bytes,
  actual_credits,
  actual_bytes,
  known_cost_microusd,
  response_status,
  response_digest,
  error_code,
  created_at_ms,
  intent_at_ms,
  sent_at_ms,
  settled_at_ms
FROM se_external_search_attempts;

-- Keep SQLite's exact 64-bit allocator, including an empty historical table.
INSERT INTO sqlite_sequence (name, seq)
SELECT 'se_external_search_attempts_next', 0
WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'se_external_search_attempts_next');
UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((
  SELECT seq FROM sqlite_sequence WHERE name = 'se_external_search_attempts'
), 0)) WHERE name = 'se_external_search_attempts_next';
DELETE FROM sqlite_sequence WHERE name = 'se_external_search_attempts_next' AND seq = 0;
DROP TABLE se_external_search_attempts;
ALTER TABLE se_external_search_attempts_next RENAME TO se_external_search_attempts;
CREATE INDEX se_external_search_attempts_operation ON se_external_search_attempts (operation_id, attempt_seq);
CREATE TRIGGER se_external_search_send_limit BEFORE UPDATE OF state ON se_external_search_attempts
WHEN NEW.attempt_kind = 'SEARCH' AND NEW.state = 'SEND_INTENT_DURABLE' AND OLD.state = 'RESERVED'
  AND (SELECT send_intent_count FROM se_external_search_operations WHERE operation_id = NEW.operation_id) >= 2
BEGIN SELECT RAISE(ABORT, 'External evidence search send-intent limit exceeded'); END;

UPDATE se_external_search_attempts
SET input_snapshot_json = NULL, accepted_input_cut_json = '{"schema":"EXTERNAL_SEARCH_CUT_REDACTED_V1","reason":"QUERY_PLAN_DELETED"}',
    destination_json = CASE WHEN attempt_kind = 'FETCH' THEN
      CASE WHEN json_extract(destination_json, '$.egressClass') IN ('PUBLIC_HTTPS_SSRF_GUARDED', 'HOST_ALLOWLIST')
        THEN json_object('egressClass', json_extract(destination_json, '$.egressClass')) ELSE '{}' END
      ELSE json_patch(
        CASE WHEN json_type(destination_json, '$.adapter') = 'text'
          THEN json_object('adapter', json_extract(destination_json, '$.adapter')) ELSE '{}' END,
        CASE WHEN json_type(destination_json, '$.destinationFingerprint') = 'text'
          THEN json_object('destinationFingerprint', json_extract(destination_json, '$.destinationFingerprint')) ELSE '{}' END)
      END
WHERE operation_id IN (SELECT operation_id FROM se_external_search_operations WHERE NOT EXISTS (SELECT 1 FROM cg_external_evidence_query_plans WHERE plan_id = initial_plan_id)
   OR NOT EXISTS (SELECT 1 FROM cg_external_evidence_query_plans WHERE plan_id = current_plan_id));
UPDATE se_external_search_results SET title = '', canonical_url = ''
WHERE operation_id IN (SELECT operation_id FROM se_external_search_operations WHERE NOT EXISTS (SELECT 1 FROM cg_external_evidence_query_plans WHERE plan_id = initial_plan_id)
   OR NOT EXISTS (SELECT 1 FROM cg_external_evidence_query_plans WHERE plan_id = current_plan_id));
UPDATE se_external_search_operations
SET status = 'INVALIDATED', wait_reason = NULL, terminal_reason = 'QUERY_PLAN_INVALIDATED',
    claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
    generation = generation + 1, updated_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER)
WHERE (NOT EXISTS (SELECT 1 FROM cg_external_evidence_query_plans WHERE plan_id = initial_plan_id)
   OR NOT EXISTS (SELECT 1 FROM cg_external_evidence_query_plans WHERE plan_id = current_plan_id)) AND status IN ('QUEUED', 'SEARCHING', 'FETCHING', 'RECONCILING');

CREATE TRIGGER cg_external_evidence_plan_invalidates_operation AFTER DELETE ON cg_external_evidence_query_plans
BEGIN
UPDATE se_external_search_attempts
SET input_snapshot_json = NULL, accepted_input_cut_json = '{"schema":"EXTERNAL_SEARCH_CUT_REDACTED_V1","reason":"QUERY_PLAN_DELETED"}',
    destination_json = CASE WHEN attempt_kind = 'FETCH' THEN
      CASE WHEN json_extract(destination_json, '$.egressClass') IN ('PUBLIC_HTTPS_SSRF_GUARDED', 'HOST_ALLOWLIST')
        THEN json_object('egressClass', json_extract(destination_json, '$.egressClass')) ELSE '{}' END
      ELSE json_patch(
        CASE WHEN json_type(destination_json, '$.adapter') = 'text'
          THEN json_object('adapter', json_extract(destination_json, '$.adapter')) ELSE '{}' END,
        CASE WHEN json_type(destination_json, '$.destinationFingerprint') = 'text'
          THEN json_object('destinationFingerprint', json_extract(destination_json, '$.destinationFingerprint')) ELSE '{}' END)
      END
WHERE operation_id IN (SELECT operation_id FROM se_external_search_operations WHERE initial_plan_id = OLD.plan_id OR current_plan_id = OLD.plan_id);
UPDATE se_external_search_results SET title = '', canonical_url = ''
WHERE operation_id IN (SELECT operation_id FROM se_external_search_operations WHERE initial_plan_id = OLD.plan_id OR current_plan_id = OLD.plan_id);
UPDATE se_external_search_operations
SET status = 'INVALIDATED', wait_reason = NULL, terminal_reason = 'QUERY_PLAN_INVALIDATED',
    claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
    generation = generation + 1, updated_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER)
WHERE (initial_plan_id = OLD.plan_id OR current_plan_id = OLD.plan_id) AND status IN ('QUEUED', 'SEARCHING', 'FETCHING', 'RECONCILING');
END;

UPDATE sl_schema_metadata SET schema_version = 65
WHERE metadata_id = 1 AND schema_version = 64;
