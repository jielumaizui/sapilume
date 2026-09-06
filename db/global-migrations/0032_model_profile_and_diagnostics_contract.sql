-- Profiles that predate the capability receipt contract can be labelled
-- verified/active while carrying no receipt. They are not executable and must
-- re-enter the candidate state before a new smoke can prove the current
-- generation. Advancing the generation also invalidates old grants/snapshots.
UPDATE uc_cognition_model_profiles
SET state = 'candidate',
    generation = generation + 1,
    updated_at_ms = MAX(
      updated_at_ms,
      CAST(strftime('%s', 'now') AS INTEGER) * 1000
    )
WHERE state IN ('verified', 'active')
  AND capability_fingerprint IS NULL;

-- The 15-second diagnostics summary reads only live work and terminal states
-- that need attention. Keep that projection independent of completed history
-- without creating a second read model or another durable truth.
CREATE INDEX cg_operations_diagnostics_summary
  ON cg_operations (state, claim_token)
  WHERE state IN (
    'received', 'waiting_for_evidence', 'target_resolved', 'interpreting',
    'retry_pending', 'applying', 'failed', 'conflict'
  );

UPDATE sl_schema_metadata
SET schema_version = 32
WHERE metadata_id = 1 AND schema_version = 31;
