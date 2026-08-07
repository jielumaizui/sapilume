-- F1-09: rebuildable Control Center projections for Sources, Workshop and Hive.
--
-- These are Support-owned display models. They hold ids, bounded summaries,
-- sort/filter facts and hive layout only; canonical Source/Cognition bodies,
-- grants, tombstones and secrets remain with their owning Modules.

CREATE TEMP TABLE migration_0026_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0026_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ct_context_packs')
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cg_semantic_relations')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'app_read_model_watermarks')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'app_source_library_rows')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'app_cognition_workshop_rows')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'app_cognition_hive_cells')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'app_cognition_hive_edges')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'app_cognition_hive_layout_meta')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'app_read_model_work_receipts')
  THEN 1 ELSE 0 END;

DROP TABLE migration_0026_predecessor_guard;

CREATE TABLE app_read_model_watermarks (
  space TEXT PRIMARY KEY CHECK (space IN ('sources', 'workshop', 'hive')),
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  watermark INTEGER NOT NULL DEFAULT 0 CHECK (watermark >= 0),
  updated_at_ms INTEGER NOT NULL
);

INSERT INTO app_read_model_watermarks (space, schema_version, watermark, updated_at_ms)
VALUES
  ('sources', 1, 0, 0),
  ('workshop', 1, 0, 0),
  ('hive', 1, 0, 0);

CREATE TABLE app_source_library_rows (
  source_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('AGENT_CONVERSATION', 'MANUAL_FILE')),
  latest_revision_id TEXT NOT NULL,
  latest_revision_seq INTEGER NOT NULL CHECK (latest_revision_seq >= 1),
  latest_revision_kind TEXT NOT NULL,
  received_at_ms INTEGER NOT NULL,
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  evidence_span_count INTEGER NOT NULL CHECK (evidence_span_count >= 0),
  referenced_operation_count INTEGER NOT NULL CHECK (referenced_operation_count >= 0),
  coverage_state TEXT NOT NULL CHECK (coverage_state IN ('WAITING', 'PROCESSED', 'FAILED')),
  row_updated_at_ms INTEGER NOT NULL
);

CREATE INDEX app_source_library_rows_project_cursor
  ON app_source_library_rows (project_id, received_at_ms DESC, source_id DESC);

CREATE INDEX app_source_library_rows_project_coverage_cursor
  ON app_source_library_rows (project_id, coverage_state, received_at_ms DESC, source_id DESC);

CREATE TABLE app_cognition_workshop_rows (
  operation_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  state TEXT NOT NULL,
  final_result TEXT,
  detail_code TEXT,
  result_revision_id TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  row_updated_at_ms INTEGER NOT NULL
);

CREATE INDEX app_cognition_workshop_rows_project_cursor
  ON app_cognition_workshop_rows (project_id, created_at_ms DESC, operation_id DESC);

CREATE INDEX app_cognition_workshop_rows_project_state
  ON app_cognition_workshop_rows (project_id, state, created_at_ms DESC);

CREATE TABLE app_cognition_hive_cells (
  cognition_id TEXT PRIMARY KEY,
  cognitive_revision_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  cognition_type TEXT NOT NULL,
  effective_scope TEXT NOT NULL,
  axial_q INTEGER NOT NULL,
  axial_r INTEGER NOT NULL,
  tile_q INTEGER NOT NULL,
  tile_r INTEGER NOT NULL,
  layout_version INTEGER NOT NULL CHECK (layout_version >= 1),
  row_updated_at_ms INTEGER NOT NULL
);

CREATE INDEX app_cognition_hive_cells_project_tile
  ON app_cognition_hive_cells (project_id, layout_version, tile_q, tile_r, cognition_id);

CREATE TABLE app_cognition_hive_edges (
  cognition_id TEXT NOT NULL REFERENCES app_cognition_hive_cells (cognition_id) ON DELETE CASCADE,
  related_cognition_id TEXT NOT NULL REFERENCES app_cognition_hive_cells (cognition_id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK (relation IN ('NARROWS', 'CONTRADICTS')),
  PRIMARY KEY (cognition_id, related_cognition_id, relation),
  CHECK (cognition_id <> related_cognition_id)
);

CREATE INDEX app_cognition_hive_edges_related
  ON app_cognition_hive_edges (related_cognition_id);

CREATE TABLE app_cognition_hive_layout_meta (
  project_id TEXT PRIMARY KEY,
  layout_version INTEGER NOT NULL CHECK (layout_version >= 1),
  updated_at_ms INTEGER NOT NULL
);

-- The receipt is Support work only. `entity_id` is an opaque canonical id;
-- no body/prompt/canonical Cognition payload is copied into it.
CREATE TABLE app_read_model_work_receipts (
  receipt_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  space TEXT NOT NULL CHECK (space IN ('sources', 'workshop', 'hive')),
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('SOURCE', 'OPERATION', 'COGNITION', 'RELATION')),
  entity_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_run_at_ms INTEGER,
  claim_token TEXT,
  claimed_at_ms INTEGER,
  lease_until_ms INTEGER,
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  applied_at_ms INTEGER,
  CHECK ((claim_token IS NULL) = (claimed_at_ms IS NULL AND lease_until_ms IS NULL)),
  CHECK ((status = 'processing') = (claim_token IS NOT NULL)),
  CHECK ((status = 'done') = (applied_at_ms IS NOT NULL)),
  CHECK (status <> 'failed' OR last_error_code IS NOT NULL)
);

CREATE INDEX app_read_model_work_receipts_due
  ON app_read_model_work_receipts (status, next_run_at_ms, receipt_seq)
  WHERE status = 'pending';

-- Existing owner truth receives an initial, content-free projection pass.
INSERT INTO app_read_model_work_receipts
  (space, entity_kind, entity_id, status, created_at_ms)
SELECT 'sources', 'SOURCE', source_id, 'pending', 0 FROM se_sources;

INSERT INTO app_read_model_work_receipts
  (space, entity_kind, entity_id, status, created_at_ms)
SELECT 'workshop', 'OPERATION', operation_id, 'pending', 0 FROM cg_operations;

INSERT INTO app_read_model_work_receipts
  (space, entity_kind, entity_id, status, created_at_ms)
SELECT 'hive', 'COGNITION', cognition_id, 'pending', 0 FROM cg_cognitions;

-- Owner writes only enqueue opaque support work. The projection worker always
-- re-reads the current owner truth, so a repeated or stale receipt cannot
-- resurrect deleted or superseded display state.
CREATE TRIGGER app_read_models_source_insert
AFTER INSERT ON se_sources
BEGIN
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  VALUES ('sources', 'SOURCE', NEW.source_id, 'pending', NEW.created_at_ms);
END;

CREATE TRIGGER app_read_models_source_revision_insert
AFTER INSERT ON se_source_revisions
BEGIN
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  VALUES ('sources', 'SOURCE', NEW.source_id, 'pending', NEW.received_at_ms);
END;

CREATE TRIGGER app_read_models_operation_insert
AFTER INSERT ON cg_operations
BEGIN
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  VALUES ('workshop', 'OPERATION', NEW.operation_id, 'pending', NEW.created_at_ms);
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  SELECT 'sources', 'SOURCE', revision.source_id, 'pending', NEW.created_at_ms
  FROM cg_triggers AS trigger
  JOIN se_source_revisions AS revision ON revision.source_revision_id = trigger.source_revision_id
  WHERE trigger.trigger_id = NEW.trigger_id;
END;

CREATE TRIGGER app_read_models_operation_update
AFTER UPDATE OF state, result_revision_id, failure_code, updated_at_ms ON cg_operations
BEGIN
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  VALUES ('workshop', 'OPERATION', NEW.operation_id, 'pending', NEW.updated_at_ms);
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  SELECT 'sources', 'SOURCE', revision.source_id, 'pending', NEW.updated_at_ms
  FROM cg_triggers AS trigger
  JOIN se_source_revisions AS revision ON revision.source_revision_id = trigger.source_revision_id
  WHERE trigger.trigger_id = NEW.trigger_id;
END;

CREATE TRIGGER app_read_models_command_update
AFTER UPDATE OF final_result, final_detail_code, finalized_at_ms ON cg_explicit_commands
BEGIN
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  VALUES ('workshop', 'OPERATION', NEW.operation_id, 'pending', COALESCE(NEW.finalized_at_ms, NEW.created_at_ms));
END;

CREATE TRIGGER app_read_models_cognition_insert
AFTER INSERT ON cg_cognitions
BEGIN
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  VALUES ('hive', 'COGNITION', NEW.cognition_id, 'pending', NEW.created_at_ms);
END;

CREATE TRIGGER app_read_models_cognition_head_update
AFTER UPDATE OF current_revision_id, lifecycle ON cg_cognitions
BEGIN
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  VALUES ('hive', 'COGNITION', NEW.cognition_id, 'pending', NEW.created_at_ms);
END;

-- F1-10's owner deletion marks immutable revisions erased. Enqueue a Hive
-- refresh rather than letting a previously projected title survive it.
CREATE TRIGGER app_read_models_cognition_revision_delete
AFTER UPDATE OF deleted_at_ms, delete_reason_code ON cg_revisions
BEGIN
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  VALUES ('hive', 'COGNITION', NEW.cognition_id, 'pending', NEW.created_at_ms);
END;

CREATE TRIGGER app_read_models_revision_evidence_insert
AFTER INSERT ON cg_revision_evidence
BEGIN
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  SELECT 'sources', 'SOURCE', revision.source_id, 'pending', 0
  FROM se_source_revisions AS revision
  WHERE revision.source_revision_id = NEW.source_revision_id;
END;

CREATE TRIGGER app_read_models_relation_insert
AFTER INSERT ON cg_semantic_relations
BEGIN
  INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
  SELECT 'hive', 'COGNITION', cognition_id, 'pending', NEW.created_at_ms
  FROM cg_revisions WHERE cognitive_revision_id IN (NEW.revision_id, NEW.related_revision_id);
END;

CREATE TABLE migration_0026_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0026_integrity_guard (valid)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check) THEN 1 ELSE 0 END;

DROP TABLE migration_0026_integrity_guard;
