-- F1-10 forward repair for predecessor gaps discovered in end-to-end review:
--
-- * deleted-source re-evaluation needs a durable Cognition-owned suspension
--   fact so a failed re-evaluator cannot leave a current head usable;
-- * USER_GLOBAL Cognitions must materialize in every visible Project, not
--   only their provenance Project;
-- * browser display-cache eligibility must come from authoritative,
--   monotonic DataLifecycle versions rather than a client-side approximation.
--
-- All added state is owner-local or rebuildable support state. No historical
-- source/tombstone identity is guessed or rewritten.

CREATE TEMP TABLE migration_0028_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0028_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dl_deletion_tombstones')
  AND EXISTS (SELECT 1 FROM pragma_table_info('dl_deletion_tombstones') WHERE name = 'source_id')
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_cognition_hive_cells')
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_read_model_watermarks')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cg_source_change_suspensions')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dl_display_cache_versions')
THEN 1 ELSE 0 END;

DROP TABLE migration_0028_predecessor_guard;

-- Cognition owns this causal relation. It is intentionally not a second
-- lifecycle/job state machine: DataLifecycle remains the only owner of the
-- Tombstone and participant receipt graph.
CREATE TABLE cg_source_change_suspensions (
  operation_id TEXT NOT NULL,
  cognition_id TEXT NOT NULL,
  suspended_revision_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_revision_id TEXT NOT NULL,
  deletion_generation INTEGER NOT NULL CHECK (deletion_generation >= 1),
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (operation_id, cognition_id, source_revision_id)
);

CREATE INDEX cg_source_change_suspensions_cognition
  ON cg_source_change_suspensions (cognition_id, created_at_ms);

CREATE INDEX cg_source_change_suspensions_operation
  ON cg_source_change_suspensions (operation_id, cognition_id);

-- A database can contain a retained terminal receipt when it upgrades. Add
-- the newly required Cognition preparation participant without rewriting the
-- operation/tombstone: completed operations stay completed; pending and
-- failed operations run or retry the preparation before re-evaluation.
UPDATE dl_lifecycle_participant_results
SET participant_order = participant_order + 100
WHERE operation_id IN (
  SELECT operation_id FROM dl_lifecycle_operations
  WHERE operation_kind = 'DELETE_SOURCE' AND target_identity_kind = 'SOURCE_ID'
);

INSERT INTO dl_lifecycle_participant_results (
  operation_id, participant_name, participant_order, status, attempts,
  next_retry_at_ms, last_error_code, completed_at_ms, failed_at_ms
)
SELECT operation.operation_id,
       'cognition-source-change-suspender',
       105,
       CASE operation.status
         WHEN 'completed' THEN 'completed'
         WHEN 'failed' THEN 'blocked'
         ELSE 'pending'
       END,
       0,
       CASE WHEN operation.status = 'pending' THEN CAST(unixepoch('now') * 1000 AS INTEGER) ELSE NULL END,
       CASE WHEN operation.status = 'failed' THEN 'LIFECYCLE_BLOCKED_BY_PRIOR_FAILURE' ELSE NULL END,
       CASE WHEN operation.status = 'completed' THEN operation.completed_at_ms ELSE NULL END,
       CASE WHEN operation.status = 'failed' THEN operation.failed_at_ms ELSE NULL END
FROM dl_lifecycle_operations AS operation
WHERE operation.operation_kind = 'DELETE_SOURCE'
  AND operation.target_identity_kind = 'SOURCE_ID';

UPDATE dl_lifecycle_participant_results
SET participant_order = CASE participant_name
  WHEN 'context' THEN 0
  WHEN 'cognition-lexical-index' THEN 1
  WHEN 'source-library-read-model' THEN 2
  WHEN 'cognition-workshop-read-model' THEN 3
  WHEN 'cognition-hive-read-model' THEN 4
  WHEN 'cognition-source-change-suspender' THEN 5
  WHEN 'cognition' THEN 6
  WHEN 'connector-capture' THEN 7
  WHEN 'agent-runtime' THEN 8
  WHEN 'source-evidence' THEN 9
  ELSE participant_order
END
WHERE operation_id IN (
  SELECT operation_id FROM dl_lifecycle_operations
  WHERE operation_kind = 'DELETE_SOURCE' AND target_identity_kind = 'SOURCE_ID'
);

-- The two values are deliberately installation-wide for F1. That is a
-- conservative invalidation boundary: a change can invalidate more browser
-- partitions than necessary, but can never make an old partition eligible.
CREATE TABLE dl_display_cache_versions (
  version_kind TEXT PRIMARY KEY CHECK (version_kind IN ('permission', 'deletion')),
  version INTEGER NOT NULL CHECK (version >= 1),
  updated_at_ms INTEGER NOT NULL
);

INSERT INTO dl_display_cache_versions (version_kind, version, updated_at_ms)
VALUES ('permission', 1, 0), ('deletion', 1, 0);

-- The original Hive key made a USER_GLOBAL cognition representable in only
-- one Project. Rebuild this disposable projection with visible Project as
-- part of both the cell and edge identities. `origin_project_id` remains
-- provenance-only support data; it never changes the canonical revision.
DROP TABLE app_cognition_hive_edges;
DROP TABLE app_cognition_hive_cells;
-- The old layout metadata no longer describes any cells after the identity
-- rebuild. Clearing this disposable support row makes a direct first read
-- rebuild the Project instead of mistaking an empty v2 table for v1 data.
DELETE FROM app_cognition_hive_layout_meta;

CREATE TABLE app_cognition_hive_cells (
  project_id TEXT NOT NULL,
  cognition_id TEXT NOT NULL,
  cognitive_revision_id TEXT NOT NULL,
  origin_project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  cognition_type TEXT NOT NULL,
  effective_scope TEXT NOT NULL,
  axial_q INTEGER NOT NULL,
  axial_r INTEGER NOT NULL,
  tile_q INTEGER NOT NULL,
  tile_r INTEGER NOT NULL,
  layout_version INTEGER NOT NULL CHECK (layout_version >= 1),
  row_updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, cognition_id)
);

CREATE INDEX app_cognition_hive_cells_project_tile
  ON app_cognition_hive_cells (project_id, layout_version, tile_q, tile_r, cognition_id);

CREATE TABLE app_cognition_hive_edges (
  project_id TEXT NOT NULL,
  cognition_id TEXT NOT NULL,
  related_cognition_id TEXT NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('NARROWS', 'CONTRADICTS')),
  PRIMARY KEY (project_id, cognition_id, related_cognition_id, relation),
  CHECK (cognition_id <> related_cognition_id),
  FOREIGN KEY (project_id, cognition_id)
    REFERENCES app_cognition_hive_cells (project_id, cognition_id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, related_cognition_id)
    REFERENCES app_cognition_hive_cells (project_id, cognition_id) ON DELETE CASCADE
);

CREATE INDEX app_cognition_hive_edges_related
  ON app_cognition_hive_edges (project_id, related_cognition_id);

-- Cache/read-model schema v2 changes the visible Hive identity and adds the
-- delta protocol. The v1 table constrained schema_version to 1, so this is a
-- forward table replacement rather than an invalid in-place UPDATE. Resetting
-- watermarks makes old browser records fail closed; receipts remain opaque.
CREATE TABLE app_read_model_watermarks_v2 (
  space TEXT PRIMARY KEY CHECK (space IN ('sources', 'workshop', 'hive')),
  schema_version INTEGER NOT NULL CHECK (schema_version = 2),
  watermark INTEGER NOT NULL DEFAULT 0 CHECK (watermark >= 0),
  updated_at_ms INTEGER NOT NULL
);

INSERT INTO app_read_model_watermarks_v2 (space, schema_version, watermark, updated_at_ms)
VALUES
  ('sources', 2, 0, CAST(unixepoch('now') * 1000 AS INTEGER)),
  ('workshop', 2, 0, CAST(unixepoch('now') * 1000 AS INTEGER)),
  ('hive', 2, 0, CAST(unixepoch('now') * 1000 AS INTEGER));

DROP TABLE app_read_model_watermarks;
ALTER TABLE app_read_model_watermarks_v2 RENAME TO app_read_model_watermarks;

INSERT INTO app_read_model_work_receipts
  (space, entity_kind, entity_id, status, created_at_ms)
SELECT 'hive', 'COGNITION', cognition_id, 'pending',
       CAST(unixepoch('now') * 1000 AS INTEGER)
FROM cg_cognitions;

-- A visible-space delta is support state, but it is durable enough to bridge
-- an IndexedDB cache from one owner watermark to the next. It records only
-- Project, opaque entity id and upsert/delete; the next response re-reads the
-- bounded projection row. Direct DELETE_SOURCE projection removals write the
-- same receipt shape, so a stale browser cache sees a delete rather than a
-- silently retained card.
CREATE TABLE app_read_model_projection_changes (
  receipt_seq INTEGER NOT NULL REFERENCES app_read_model_work_receipts (receipt_seq) ON DELETE CASCADE,
  space TEXT NOT NULL CHECK (space IN ('sources', 'workshop', 'hive')),
  project_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  change_kind TEXT NOT NULL CHECK (change_kind IN ('upsert', 'delete')),
  PRIMARY KEY (receipt_seq, project_id, entity_id)
);

CREATE INDEX app_read_model_projection_changes_delta
  ON app_read_model_projection_changes (space, project_id, receipt_seq);

CREATE TABLE migration_0028_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0028_integrity_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM pragma_table_info('app_cognition_hive_cells') WHERE name = 'origin_project_id')
  AND EXISTS (SELECT 1 FROM dl_display_cache_versions WHERE version_kind = 'permission' AND version >= 1)
  AND EXISTS (SELECT 1 FROM dl_display_cache_versions WHERE version_kind = 'deletion' AND version >= 1)
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_read_model_projection_changes')
  AND (SELECT COUNT(*) FROM app_read_model_watermarks WHERE schema_version = 2) = 3
  AND NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)
THEN 1 ELSE 0 END;

DROP TABLE migration_0028_integrity_guard;
