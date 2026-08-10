-- F1-10 forward repair for two F1-07/F1-09 predecessor gaps:
--
-- 1. the rebuildable lexical projection omitted effective_scope, so a
--    USER_GLOBAL Cognition could never be selected outside its origin Project;
-- 2. a conversation Tombstone retained only its capture-composite barrier
--    key. Once its completed operation receipt was purged, restore could not
--    re-enter the complete SOURCE_ID participant graph without guessing the
--    canonical source_id.
--
-- Canonical cg_*/se_* truth is unchanged. Recreate the derived FTS projection
-- from current heads and persist the SOURCE_ID mapping beside the Tombstone.
-- Existing composite/legacy barriers remain byte-identical so late capture
-- stays fail-closed.

CREATE TEMP TABLE migration_0027_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0027_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (
    SELECT 1 FROM pragma_table_info('app_cognition_fts')
    WHERE name = 'scope_project_id'
  )
  AND NOT EXISTS (
    SELECT 1 FROM pragma_table_info('app_cognition_fts')
    WHERE name = 'effective_scope'
  )
  AND NOT EXISTS (
    SELECT 1 FROM pragma_table_info('dl_deletion_tombstones')
    WHERE name = 'source_id'
  )
THEN 1 ELSE 0 END;

DROP TABLE migration_0027_predecessor_guard;

ALTER TABLE dl_deletion_tombstones ADD COLUMN source_id TEXT;

-- A retained SOURCE_ID operation is an exact historical mapping. It is used
-- only to enrich the Tombstone; nothing rewrites its authoritative barrier
-- key or invents a mapping for older unmapped tombstones.
UPDATE dl_deletion_tombstones AS tombstone
SET source_id = (
  SELECT operation.source_id
  FROM dl_lifecycle_operations AS operation
  WHERE operation.operation_kind = 'DELETE_SOURCE'
    AND operation.target_identity_kind = 'SOURCE_ID'
    AND operation.source_id IS NOT NULL
    AND (
      operation.target_key = tombstone.target_key
      OR (
        operation.turn_id IS NOT NULL
        AND operation.target_key = operation.source_id
        AND tombstone.target_key =
          operation.turn_id || char(0) || operation.agent_registration_id || char(0)
          || operation.connector_installation_id || char(0) || operation.native_session_id
          || char(0) || operation.native_turn_id || char(0) || operation.project_id
      )
    )
  ORDER BY operation.deletion_generation DESC, operation.created_at_ms DESC
  LIMIT 1
)
WHERE tombstone.target_type = 'source'
  AND tombstone.source_id IS NULL;

DROP TABLE app_cognition_fts;

CREATE VIRTUAL TABLE app_cognition_fts USING fts5(
  statement,
  revision_id UNINDEXED,
  cognition_id UNINDEXED,
  type UNINDEXED,
  effective_scope UNINDEXED,
  scope_project_id UNINDEXED,
  scope_agent_registration_id UNINDEXED
);

DELETE FROM app_cognition_fts_work_receipts;

UPDATE app_cognition_fts_watermark
SET applied_receipt_seq = 0,
    updated_at_ms = CAST(unixepoch('now') * 1000 AS INTEGER)
WHERE watermark_id = 1;

INSERT INTO app_cognition_fts_work_receipts
  (revision_id, cognition_id, supersedes_revision_id, status, created_at_ms)
SELECT cognition.current_revision_id,
       cognition.cognition_id,
       NULL,
       'pending',
       CAST(unixepoch('now') * 1000 AS INTEGER)
FROM cg_cognitions AS cognition
JOIN cg_revisions AS revision
  ON revision.cognitive_revision_id = cognition.current_revision_id
WHERE cognition.lifecycle = 'ACTIVE'
  AND revision.deleted_at_ms IS NULL;

CREATE TABLE migration_0027_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0027_integrity_guard (valid)
SELECT CASE WHEN
  EXISTS (
    SELECT 1 FROM pragma_table_info('app_cognition_fts')
    WHERE name = 'effective_scope'
  )
  AND EXISTS (
    SELECT 1 FROM pragma_table_info('dl_deletion_tombstones')
    WHERE name = 'source_id'
  )
  AND NOT EXISTS (
    SELECT 1 FROM dl_deletion_tombstones
    WHERE source_id IS NOT NULL
      AND (length(source_id) = 0 OR instr(source_id, char(0)) != 0)
  )
THEN 1 ELSE 0 END;

DROP TABLE migration_0027_integrity_guard;
