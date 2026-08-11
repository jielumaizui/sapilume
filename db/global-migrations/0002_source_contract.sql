ALTER TABLE sl_schema_metadata RENAME TO sl_schema_metadata_v1;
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
SELECT metadata_id, schema_family, payload_kind, 2, restore_epoch, created_at_ms
FROM sl_schema_metadata_v1;
DROP TABLE sl_schema_metadata_v1;

CREATE TABLE se_source_folders (
  folder_id TEXT PRIMARY KEY,
  parent_folder_id TEXT REFERENCES se_source_folders (folder_id),
  display_name TEXT NOT NULL CHECK (length(CAST(display_name AS BLOB)) BETWEEN 1 AND 512),
  folder_revision INTEGER NOT NULL CHECK (folder_revision >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK (parent_folder_id IS NULL OR parent_folder_id <> folder_id)
);
CREATE INDEX se_source_folders_parent
  ON se_source_folders (parent_folder_id, display_name, folder_id);

ALTER TABLE se_source_organizations RENAME TO se_source_organizations_v1;
CREATE TABLE se_source_organizations (
  source_id TEXT PRIMARY KEY REFERENCES se_sources (source_id) ON DELETE CASCADE,
  display_name TEXT CHECK (
    display_name IS NULL OR length(CAST(display_name AS BLOB)) BETWEEN 1 AND 512
  ),
  folder_id TEXT REFERENCES se_source_folders (folder_id),
  observed_path_hint TEXT,
  organization_revision INTEGER NOT NULL CHECK (organization_revision >= 1),
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO se_source_organizations (
  source_id, display_name, folder_id, observed_path_hint, organization_revision, updated_at_ms
)
SELECT source_id, display_name, NULL, observed_path_hint, organization_revision, updated_at_ms
FROM se_source_organizations_v1;
DROP TABLE se_source_organizations_v1;
INSERT INTO se_source_organizations (
  source_id, display_name, folder_id, observed_path_hint, organization_revision, updated_at_ms
)
SELECT source.source_id, NULL, NULL, NULL, 1, source.created_at_ms
FROM se_sources AS source
WHERE NOT EXISTS (
  SELECT 1 FROM se_source_organizations AS organization
  WHERE organization.source_id = source.source_id
);
CREATE INDEX se_source_organizations_folder
  ON se_source_organizations (folder_id, display_name, source_id);

ALTER TABLE se_import_receipts RENAME TO se_import_receipts_v1;
CREATE TABLE se_import_receipts (
  import_request_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  expected_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  evidence_id TEXT NOT NULL REFERENCES se_evidence (evidence_id),
  primary_evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id),
  file_origin_id TEXT NOT NULL,
  import_mode TEXT NOT NULL CHECK (import_mode IN ('IMPORT_ONLY', 'IMPORT_AND_DISTILL')),
  original_sha256 TEXT CHECK (original_sha256 IS NULL OR length(original_sha256) = 64),
  canonical_sha256 TEXT CHECK (canonical_sha256 IS NULL OR length(canonical_sha256) = 64),
  distillation_operation_id TEXT REFERENCES cg_operations (operation_id),
  terminal_result TEXT,
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  source_deleted_at_ms INTEGER,
  CHECK (
    (source_deleted_at_ms IS NULL AND original_sha256 IS NOT NULL AND canonical_sha256 IS NOT NULL)
    OR (source_deleted_at_ms IS NOT NULL AND original_sha256 IS NULL AND canonical_sha256 IS NULL)
  )
);
INSERT INTO se_import_receipts (
  import_request_id, user_id, source_id, source_revision_id, expected_source_revision_id, evidence_id,
  primary_evidence_span_id, file_origin_id, import_mode, original_sha256,
  canonical_sha256, distillation_operation_id, terminal_result, created_at_ms,
  completed_at_ms, source_deleted_at_ms
)
SELECT
  receipt.import_request_id,
  receipt.user_id,
  receipt.source_id,
  revision.source_revision_id,
  NULL,
  evidence.evidence_id,
  span.evidence_span_id,
  receipt.file_origin_id,
  receipt.import_mode,
  receipt.original_sha256,
  receipt.canonical_sha256,
  receipt.distillation_operation_id,
  receipt.terminal_result,
  receipt.created_at_ms,
  receipt.completed_at_ms,
  receipt.source_deleted_at_ms
FROM se_import_receipts_v1 AS receipt
JOIN se_source_revisions AS revision
  ON revision.source_revision_id = (
    SELECT source_revision_id
    FROM se_source_revisions
    WHERE source_id = receipt.source_id
    ORDER BY revision_seq ASC
    LIMIT 1
  )
JOIN se_evidence AS evidence
  ON evidence.source_revision_id = revision.source_revision_id
 AND evidence.fragment_ordinal = 0
JOIN se_evidence_spans AS span
  ON span.evidence_span_id = (
    SELECT evidence_span_id
    FROM se_evidence_spans
    WHERE evidence_id = evidence.evidence_id
    ORDER BY start_utf8_byte ASC, evidence_span_id ASC
    LIMIT 1
  );
DROP TABLE se_import_receipts_v1;
CREATE INDEX se_import_receipts_source
  ON se_import_receipts (source_id, created_at_ms, import_request_id);
CREATE INDEX se_connector_turns_revision
  ON se_connector_turns (source_revision_id) WHERE source_revision_id IS NOT NULL;
CREATE INDEX cg_triggers_source_revision
  ON cg_triggers (source_revision_id, trigger_id) WHERE source_revision_id IS NOT NULL;
CREATE INDEX cg_operations_trigger
  ON cg_operations (trigger_id, operation_id, state);

CREATE TABLE se_exact_quote_documents (
  document_id INTEGER PRIMARY KEY,
  evidence_id TEXT NOT NULL REFERENCES se_evidence (evidence_id) ON DELETE CASCADE,
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  chunk_ordinal INTEGER NOT NULL CHECK (chunk_ordinal >= 0),
  UNIQUE (evidence_id, chunk_ordinal)
);
CREATE INDEX se_exact_quote_documents_revision
  ON se_exact_quote_documents (source_revision_id, evidence_id);
CREATE TABLE se_exact_quote_index_work (
  receipt_id TEXT PRIMARY KEY,
  evidence_id TEXT NOT NULL UNIQUE REFERENCES se_evidence (evidence_id) ON DELETE CASCADE,
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  next_utf8_byte_offset INTEGER NOT NULL DEFAULT 0 CHECK (next_utf8_byte_offset >= 0),
  next_chunk_ordinal INTEGER NOT NULL DEFAULT 0 CHECK (next_chunk_ordinal >= 0),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  lease_until_ms INTEGER,
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  CHECK ((status = 'processing') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL)),
  CHECK ((status = 'done') = (completed_at_ms IS NOT NULL))
);
CREATE INDEX se_exact_quote_index_work_due
  ON se_exact_quote_index_work (status, due_at_ms, receipt_id);
CREATE VIRTUAL TABLE se_exact_quote_index USING fts5(
  content,
  content='',
  contentless_delete=1,
  detail=full,
  tokenize='trigram case_sensitive 1'
);
INSERT INTO se_exact_quote_index_work (
  receipt_id, evidence_id, source_revision_id, status,
  due_at_ms, created_at_ms
)
SELECT 'source-exact-quote:' || evidence.evidence_id,
       evidence.evidence_id, evidence.source_revision_id, 'pending',
       revision.committed_at_ms, revision.committed_at_ms
FROM se_evidence AS evidence
JOIN se_source_revisions AS revision
  ON revision.source_revision_id = evidence.source_revision_id
JOIN se_sources AS source
  ON source.source_id = revision.source_id
JOIN se_content_objects AS content
  ON content.content_id = revision.content_id
WHERE source.lifecycle_state = 'ACTIVE'
  AND content.payload IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM se_source_revisions AS newer
    WHERE newer.source_id = revision.source_id
      AND newer.revision_seq > revision.revision_seq
  );

CREATE INDEX cg_revision_evidence_source_basis
  ON cg_revision_evidence (
    source_revision_id, link_role, cognitive_revision_id, evidence_span_id
  );

CREATE TABLE cg_owner_state (
  owner_id INTEGER PRIMARY KEY CHECK (owner_id = 1),
  watermark INTEGER NOT NULL CHECK (watermark >= 0),
  active_head_count INTEGER NOT NULL CHECK (active_head_count >= 0)
);
INSERT INTO cg_owner_state (owner_id, watermark, active_head_count)
SELECT 1, 0, COUNT(*)
FROM cg_cognitions
WHERE lifecycle_state = 'ACTIVE' AND current_revision_id IS NOT NULL;

CREATE TRIGGER cg_cognitions_head_state_insert
AFTER INSERT ON cg_cognitions
WHEN NEW.lifecycle_state = 'ACTIVE' AND NEW.current_revision_id IS NOT NULL
BEGIN
  UPDATE cg_owner_state
  SET active_head_count = active_head_count + 1
  WHERE owner_id = 1;
END;

CREATE TRIGGER cg_cognitions_head_state_update
AFTER UPDATE OF current_revision_id, lifecycle_state ON cg_cognitions
BEGIN
  UPDATE cg_owner_state
  SET active_head_count = active_head_count - CASE
        WHEN OLD.lifecycle_state = 'ACTIVE' AND OLD.current_revision_id IS NOT NULL THEN 1 ELSE 0
      END
      + CASE
        WHEN NEW.lifecycle_state = 'ACTIVE' AND NEW.current_revision_id IS NOT NULL THEN 1 ELSE 0
      END
  WHERE owner_id = 1;
END;

CREATE TRIGGER cg_cognitions_head_state_delete
AFTER DELETE ON cg_cognitions
WHEN OLD.lifecycle_state = 'ACTIVE' AND OLD.current_revision_id IS NOT NULL
BEGIN
  UPDATE cg_owner_state
  SET active_head_count = active_head_count - 1
  WHERE owner_id = 1;
END;

ALTER TABLE dl_lifecycle_participant_results
  RENAME TO dl_lifecycle_participant_results_v1;
ALTER TABLE dl_lifecycle_operations RENAME TO dl_lifecycle_operations_v1;
CREATE TABLE dl_lifecycle_operations (
  operation_id TEXT PRIMARY KEY,
  operation_kind TEXT NOT NULL CHECK (
    operation_kind IN (
      'DELETE_SOURCE_KEEP_COGNITION',
      'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
      'DELETE_AGENT_DATA',
      'REVOKE_DATA_USE'
    )
  ),
  target_type TEXT NOT NULL,
  target_key TEXT NOT NULL,
  source_id TEXT REFERENCES se_sources (source_id),
  data_use_kind TEXT,
  agent_registration_id TEXT,
  connector_installation_id TEXT,
  native_session_id TEXT,
  native_turn_id TEXT,
  deletion_generation INTEGER CHECK (deletion_generation IS NULL OR deletion_generation >= 1),
  source_generation INTEGER CHECK (source_generation IS NULL OR source_generation >= 1),
  permission_generation INTEGER CHECK (permission_generation IS NULL OR permission_generation >= 0),
  status TEXT NOT NULL CHECK (status IN ('WAITING', 'PARTIAL', 'FAILED', 'COMPLETED')),
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  failed_at_ms INTEGER,
  CHECK ((status = 'COMPLETED') = (completed_at_ms IS NOT NULL)),
  CHECK ((status = 'FAILED') = (failed_at_ms IS NOT NULL))
);
INSERT INTO dl_lifecycle_operations SELECT * FROM dl_lifecycle_operations_v1;
CREATE TABLE dl_lifecycle_participant_results (
  operation_id TEXT NOT NULL
    REFERENCES dl_lifecycle_operations (operation_id) ON DELETE CASCADE,
  participant_name TEXT NOT NULL,
  participant_order INTEGER NOT NULL CHECK (participant_order >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  due_at_ms INTEGER NOT NULL,
  last_error_code TEXT,
  claim_token TEXT,
  lease_until_ms INTEGER,
  completed_at_ms INTEGER,
  failed_at_ms INTEGER,
  PRIMARY KEY (operation_id, participant_name),
  CHECK ((status = 'processing') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL))
);
INSERT INTO dl_lifecycle_participant_results
SELECT * FROM dl_lifecycle_participant_results_v1;
DROP TABLE dl_lifecycle_participant_results_v1;
DROP TABLE dl_lifecycle_operations_v1;
CREATE INDEX dl_lifecycle_participants_due
  ON dl_lifecycle_participant_results (status, due_at_ms, participant_order, operation_id);
CREATE INDEX dl_lifecycle_operations_source
  ON dl_lifecycle_operations (source_id, created_at_ms DESC, operation_id DESC);
CREATE INDEX dl_lifecycle_operations_completed
  ON dl_lifecycle_operations (status, completed_at_ms, operation_id);

CREATE TABLE dl_source_deletion_previews (
  preview_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  source_display_name TEXT CHECK (
    source_display_name IS NULL OR length(CAST(source_display_name AS BLOB)) BETWEEN 1 AND 512
  ),
  mode TEXT NOT NULL CHECK (mode = 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'),
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  deletion_generation INTEGER NOT NULL CHECK (deletion_generation >= 0),
  cognition_watermark INTEGER NOT NULL CHECK (cognition_watermark >= 0),
  current_head_digest TEXT NOT NULL CHECK (
    length(current_head_digest) = 64 AND current_head_digest NOT GLOB '*[^0-9a-f]*'
  ),
  candidate_digest TEXT NOT NULL CHECK (
    length(candidate_digest) = 64 AND candidate_digest NOT GLOB '*[^0-9a-f]*'
  ),
  candidate_count INTEGER NOT NULL CHECK (candidate_count BETWEEN 0 AND 50000),
  candidate_bytes INTEGER NOT NULL CHECK (candidate_bytes BETWEEN 0 AND 33554432),
  delete_count INTEGER NOT NULL CHECK (delete_count BETWEEN 0 AND 50000),
  degrade_count INTEGER NOT NULL CHECK (degrade_count >= 0),
  keep_count INTEGER NOT NULL CHECK (keep_count >= 0),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'CONFIRMED', 'EXPIRED')),
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  confirmed_at_ms INTEGER,
  lifecycle_operation_id TEXT REFERENCES dl_lifecycle_operations (operation_id),
  UNIQUE (user_id, request_id),
  CHECK (expires_at_ms > created_at_ms),
  CHECK ((status = 'CONFIRMED') = (confirmed_at_ms IS NOT NULL))
);
CREATE INDEX dl_source_deletion_previews_maintenance
  ON dl_source_deletion_previews (status, expires_at_ms, preview_id);
CREATE INDEX dl_source_deletion_previews_operation
  ON dl_source_deletion_previews (lifecycle_operation_id);

CREATE TABLE dl_source_deletion_preview_items (
  preview_id TEXT NOT NULL REFERENCES dl_source_deletion_previews (preview_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  cognition_id TEXT NOT NULL REFERENCES cg_cognitions (cognition_id),
  current_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  cognition_type TEXT NOT NULL,
  statement_excerpt TEXT NOT NULL CHECK (
    length(CAST(statement_excerpt AS BLOB)) BETWEEN 1 AND 512
  ),
  action TEXT NOT NULL CHECK (action = 'RETRACT'),
  provenance_health TEXT NOT NULL CHECK (provenance_health IN ('HEALTHY', 'DEGRADED', 'MISSING')),
  basis_count INTEGER NOT NULL CHECK (basis_count > 0),
  PRIMARY KEY (preview_id, ordinal),
  UNIQUE (preview_id, cognition_id)
);
ALTER TABLE app_source_library_rows ADD COLUMN folder_id TEXT;
ALTER TABLE app_source_library_rows ADD COLUMN folder_path TEXT;
ALTER TABLE app_source_library_rows ADD COLUMN organization_revision INTEGER NOT NULL DEFAULT 1
  CHECK (organization_revision >= 1);
CREATE INDEX app_source_library_rows_received
  ON app_source_library_rows (received_at_ms DESC, source_id DESC);
CREATE INDEX app_source_library_rows_kind
  ON app_source_library_rows (source_kind, received_at_ms DESC, source_id DESC);
CREATE INDEX app_source_library_rows_coverage
  ON app_source_library_rows (coverage_state, received_at_ms DESC, source_id DESC);
CREATE INDEX app_source_library_rows_folder
  ON app_source_library_rows (folder_id, received_at_ms DESC, source_id DESC);
DROP INDEX app_projection_work_due;
CREATE INDEX app_projection_work_due
  ON app_projection_work_receipts (
    status, due_at_ms, owner_watermark, receipt_id, projection_kind
  );
CREATE INDEX app_projection_work_watermark
  ON app_projection_work_receipts (projection_kind, owner_watermark DESC);
