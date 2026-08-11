ALTER TABLE sl_schema_metadata RENAME TO sl_schema_metadata_v3;
CREATE TABLE sl_schema_metadata (
  metadata_id INTEGER PRIMARY KEY CHECK (metadata_id = 1),
  schema_family TEXT NOT NULL CHECK (schema_family = 'sapilume-global-v1'),
  payload_kind TEXT NOT NULL CHECK (payload_kind = 'RUNTIME'),
  schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
  restore_epoch INTEGER NOT NULL DEFAULT 0 CHECK (restore_epoch >= 0),
  created_at_ms INTEGER NOT NULL
);
INSERT INTO sl_schema_metadata (
  metadata_id, schema_family, payload_kind, schema_version, restore_epoch, created_at_ms
)
SELECT metadata_id, schema_family, payload_kind, 4, restore_epoch, created_at_ms
FROM sl_schema_metadata_v3;
DROP TABLE sl_schema_metadata_v3;

ALTER TABLE app_projection_watermarks
  ADD COLUMN latest_written_owner_watermark INTEGER NOT NULL DEFAULT 0
    CHECK (latest_written_owner_watermark >= 0);
ALTER TABLE app_projection_watermarks
  ADD COLUMN pending_count INTEGER NOT NULL DEFAULT 0 CHECK (pending_count >= 0);
ALTER TABLE app_projection_watermarks
  ADD COLUMN processing_count INTEGER NOT NULL DEFAULT 0 CHECK (processing_count >= 0);
ALTER TABLE app_projection_watermarks
  ADD COLUMN failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0);

CREATE TABLE dl_owner_generation_watermarks (
  metadata_id INTEGER PRIMARY KEY CHECK (metadata_id = 1),
  permission_generation INTEGER NOT NULL CHECK (permission_generation >= 0),
  deletion_generation INTEGER NOT NULL CHECK (deletion_generation >= 0),
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO dl_owner_generation_watermarks (
  metadata_id, permission_generation, deletion_generation, updated_at_ms
)
SELECT 1,
       COALESCE((SELECT SUM(current_generation) FROM dl_data_use_generations), 0),
       COALESCE((SELECT SUM(generation) FROM dl_deletion_generations), 0),
       0;

DROP INDEX app_projection_work_due;
CREATE INDEX app_projection_work_claimed
  ON app_projection_work_receipts (claim_token, projection_kind, owner_watermark)
  WHERE status = 'processing';
CREATE INDEX app_projection_work_space_due
  ON app_projection_work_receipts (
    projection_kind, due_at_ms, owner_watermark, receipt_id
  ) WHERE status = 'pending';
CREATE INDEX app_cognition_hive_cells_viewport
  ON app_cognition_hive_cells (tile_q, tile_r, cognition_id);
CREATE INDEX app_cognition_workshop_rows_created
  ON app_cognition_workshop_rows (created_at_ms DESC, operation_id DESC);
CREATE INDEX app_cognition_workshop_rows_state_created
  ON app_cognition_workshop_rows (state, created_at_ms DESC, operation_id DESC);
CREATE INDEX se_connector_inbox_claim_order
  ON se_connector_inbox (due_at_ms, acceptance_seq)
  WHERE status IN ('accepted', 'retry_wait') AND claim_token IS NULL;

DROP TABLE app_projection_changes;
DELETE FROM app_projection_work_receipts;
DELETE FROM app_source_library_rows;
DELETE FROM app_cognition_workshop_rows;
DELETE FROM app_cognition_hive_edges;
DELETE FROM app_cognition_hive_cells;
ALTER TABLE app_cognition_hive_cells
  ADD COLUMN position_seq INTEGER NOT NULL DEFAULT 0 CHECK (position_seq >= 0);
CREATE UNIQUE INDEX app_cognition_hive_cells_position
  ON app_cognition_hive_cells (position_seq);
ALTER TABLE app_cognition_hive_layout_meta
  ADD COLUMN next_position_seq INTEGER NOT NULL DEFAULT 0 CHECK (next_position_seq >= 0);
UPDATE app_cognition_hive_layout_meta
SET layout_version = layout_version + 1, next_position_seq = 0, updated_at_ms = 0
WHERE metadata_id = 1;

INSERT INTO app_projection_work_receipts (
  projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
  status, due_at_ms, created_at_ms
)
SELECT 'SOURCES', 'p1r07-source:' || source_id, 'SOURCE', source_id,
       ROW_NUMBER() OVER (ORDER BY source_id), 'pending', 0, 0
FROM se_sources;
INSERT INTO app_projection_work_receipts (
  projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
  status, due_at_ms, created_at_ms
)
SELECT 'WORKSHOP', 'p1r07-operation:' || operation_id, 'OPERATION', operation_id,
       ROW_NUMBER() OVER (ORDER BY operation_id), 'pending', 0, 0
FROM cg_operations;
INSERT INTO app_projection_work_receipts (
  projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
  status, due_at_ms, created_at_ms
)
SELECT 'HIVE', 'p1r07-cognition:' || cognition_id, 'COGNITION', cognition_id,
       ROW_NUMBER() OVER (ORDER BY cognition_id), 'pending', 0, 0
FROM cg_cognitions
WHERE lifecycle_state = 'ACTIVE';
INSERT INTO app_projection_work_receipts (
  projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
  status, due_at_ms, created_at_ms
)
SELECT 'HIVE', 'p1r07-relation:' || relation_id, 'RELATION', relation_id,
       (SELECT COUNT(*) FROM cg_cognitions WHERE lifecycle_state = 'ACTIVE')
         + ROW_NUMBER() OVER (ORDER BY relation_id),
       'pending', 0, 0
FROM cg_relations
WHERE lifecycle_state = 'ACTIVE';

UPDATE app_projection_watermarks
SET owner_watermark = 0,
    latest_written_owner_watermark = (
      SELECT COALESCE(MAX(receipt.owner_watermark), 0)
      FROM app_projection_work_receipts AS receipt
      WHERE receipt.projection_kind = app_projection_watermarks.projection_kind
    ),
    pending_count = (
      SELECT COUNT(*) FROM app_projection_work_receipts AS receipt
      WHERE receipt.projection_kind = app_projection_watermarks.projection_kind
    ),
    processing_count = 0,
    failed_count = 0,
    backlog_count = (
      SELECT COUNT(*) FROM app_projection_work_receipts AS receipt
      WHERE receipt.projection_kind = app_projection_watermarks.projection_kind
    ),
    readiness = CASE WHEN EXISTS (
      SELECT 1 FROM app_projection_work_receipts AS receipt
      WHERE receipt.projection_kind = app_projection_watermarks.projection_kind
    ) THEN 'UPDATING' ELSE 'CURRENT' END,
    last_error_code = NULL,
    updated_at_ms = 0;

UPDATE app_display_cache_epochs SET epoch = epoch + 1, updated_at_ms = 0;
