-- Cognition repositories own head-count changes at transaction granularity.
-- SQLite only has row triggers, so the former update trigger rewrote the same
-- cg_owner_state row once per cognition in a large atomic cascade.
DROP TRIGGER IF EXISTS cg_cognitions_head_state_insert;
DROP TRIGGER IF EXISTS cg_cognitions_head_state_update;
DROP TRIGGER IF EXISTS cg_cognitions_head_state_delete;

ALTER TABLE cg_cognitions
  ADD COLUMN current_statement_utf8_bytes INTEGER
  CHECK (current_statement_utf8_bytes IS NULL OR current_statement_utf8_bytes > 0);
UPDATE cg_cognitions
SET current_statement_utf8_bytes = (
  SELECT length(CAST(revision.statement AS BLOB))
  FROM cg_revisions AS revision
  WHERE revision.cognitive_revision_id = cg_cognitions.current_revision_id
)
WHERE current_revision_id IS NOT NULL;

UPDATE cg_owner_state
SET active_head_count = (
  SELECT COUNT(*) FROM cg_cognitions
  WHERE lifecycle_state = 'ACTIVE' AND current_revision_id IS NOT NULL
)
WHERE owner_id = 1;

CREATE INDEX cg_revisions_created_operation
  ON cg_revisions (created_by_operation_id, cognition_id);

UPDATE sl_schema_metadata
SET schema_version = 7
WHERE metadata_id = 1 AND schema_version = 6;
