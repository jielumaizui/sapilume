-- P2-02B: MODEL_PROCESSING authorization binds the exact model role,
-- consumer purpose and frozen remote destination. Existing grants predate
-- those facts and cannot be widened safely, so active legacy model grants are
-- revoked and must be granted again through the new exact command. Terminal
-- Cognition history remains byte-for-byte; only resumable legacy snapshots
-- are failed so they cannot send or commit under an incomplete InputCut.

UPDATE dl_data_use_grants
SET scope_json = json_set(
  scope_json,
  '$.modelRole', json('{"mode":"ANY"}'),
  '$.modelPurpose', json('{"mode":"ANY"}'),
  '$.destinationFingerprint', json('{"mode":"ANY"}')
);

UPDATE dl_data_use_generations
SET current_generation = current_generation + 1,
    updated_at_ms = MAX(updated_at_ms, 1)
WHERE use_kind = 'MODEL_PROCESSING'
  AND EXISTS (
    SELECT 1 FROM dl_data_use_grants
    WHERE use_kind = 'MODEL_PROCESSING' AND state = 'granted'
  );

UPDATE dl_owner_generation_watermarks
SET permission_generation = permission_generation + 1,
    updated_at_ms = MAX(updated_at_ms, 1)
WHERE metadata_id = 1
  AND EXISTS (
    SELECT 1 FROM dl_data_use_grants
    WHERE use_kind = 'MODEL_PROCESSING' AND state = 'granted'
  );

UPDATE dl_data_use_grants
SET state = 'revoked',
    generation = (
      SELECT current_generation FROM dl_data_use_generations
      WHERE use_kind = 'MODEL_PROCESSING'
    ),
    updated_at_ms = MAX(updated_at_ms, created_at_ms)
WHERE use_kind = 'MODEL_PROCESSING' AND state = 'granted';

UPDATE cg_explicit_commands
SET final_result = 'FAILED',
    final_detail_code = 'MODEL_PERMISSION_SNAPSHOT_STALE_MIGRATION',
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
      AND CASE
        WHEN json_valid(permission_snapshot_json)
        THEN COALESCE(json_extract(permission_snapshot_json, '$.contractVersion'), 0) <> 2
        ELSE 1
      END
  );

UPDATE cg_operations
SET state = 'failed',
    due_at_ms = NULL,
    waiting_deadline_ms = NULL,
    last_error_code = 'MODEL_PERMISSION_SNAPSHOT_STALE_MIGRATION',
    claim_token = NULL,
    claimed_at_ms = NULL,
    lease_until_ms = NULL,
    failure_code = 'MODEL_PERMISSION_SNAPSHOT_STALE_MIGRATION',
    updated_at_ms = MAX(created_at_ms, updated_at_ms),
    terminal_at_ms = MAX(created_at_ms, updated_at_ms)
WHERE state NOT IN (
    'completed', 'needs_target', 'blocked_model_setup', 'blocked_permission',
    'conflict', 'failed', 'discarded_deleted_generation', 'discarded_by_restore'
  )
  AND permission_snapshot_json IS NOT NULL
  AND CASE
    WHEN json_valid(permission_snapshot_json)
    THEN COALESCE(json_extract(permission_snapshot_json, '$.contractVersion'), 0) <> 2
    ELSE 1
  END;

UPDATE sl_schema_metadata
SET schema_version = 15
WHERE metadata_id = 1 AND schema_version = 14;
