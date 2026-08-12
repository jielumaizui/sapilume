ALTER TABLE sl_schema_metadata RENAME TO sl_schema_metadata_v5;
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
SELECT metadata_id, schema_family, payload_kind, 6, restore_epoch, created_at_ms
FROM sl_schema_metadata_v5;
DROP TABLE sl_schema_metadata_v5;

ALTER TABLE app_projection_work_receipts RENAME TO app_projection_work_receipts_v5;
CREATE TABLE app_projection_work_receipts (
  projection_kind TEXT NOT NULL CHECK (
    projection_kind IN ('SOURCES', 'WORKSHOP', 'HIVE', 'GARDEN')
  ),
  receipt_id TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_object_id TEXT NOT NULL,
  owner_watermark INTEGER NOT NULL CHECK (owner_watermark >= 0),
  status TEXT NOT NULL CHECK (
    status IN ('scheduled', 'pending', 'processing', 'done', 'failed')
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  lease_until_ms INTEGER,
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  applied_at_ms INTEGER,
  summary_delta INTEGER NOT NULL DEFAULT 0 CHECK (summary_delta BETWEEN -1 AND 1),
  PRIMARY KEY (projection_kind, receipt_id),
  UNIQUE (projection_kind, owner_kind, owner_object_id, owner_watermark),
  CHECK (summary_delta = 0 OR (projection_kind = 'SOURCES' AND owner_kind = 'SOURCE')),
  CHECK (status <> 'scheduled' OR projection_kind = 'GARDEN'),
  CHECK ((status = 'processing') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL))
);
INSERT INTO app_projection_work_receipts (
  projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
  status, attempt_count, due_at_ms, claim_token, lease_until_ms,
  last_error_code, created_at_ms, applied_at_ms, summary_delta
)
SELECT projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
       status, attempt_count, due_at_ms, claim_token, lease_until_ms,
       last_error_code, created_at_ms, applied_at_ms, 0
FROM app_projection_work_receipts_v5;
DROP TABLE app_projection_work_receipts_v5;
CREATE INDEX app_projection_work_claimed
  ON app_projection_work_receipts (claim_token, projection_kind, owner_watermark)
  WHERE status = 'processing';
CREATE INDEX app_projection_work_space_due
  ON app_projection_work_receipts (
    projection_kind, due_at_ms, owner_watermark, receipt_id
  ) WHERE status = 'pending';
CREATE INDEX app_projection_work_scheduled
  ON app_projection_work_receipts (
    projection_kind, due_at_ms, owner_watermark, receipt_id
  ) WHERE status = 'scheduled';
CREATE INDEX app_projection_work_watermark
  ON app_projection_work_receipts (projection_kind, owner_watermark DESC);

ALTER TABLE app_projection_watermarks RENAME TO app_projection_watermarks_v5;
CREATE TABLE app_projection_watermarks (
  projection_kind TEXT PRIMARY KEY CHECK (
    projection_kind IN ('SOURCES', 'WORKSHOP', 'HIVE', 'GARDEN')
  ),
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  owner_watermark INTEGER NOT NULL DEFAULT 0 CHECK (owner_watermark >= 0),
  readiness TEXT NOT NULL CHECK (readiness IN ('CURRENT', 'UPDATING', 'DEGRADED', 'FAILED')),
  backlog_count INTEGER NOT NULL DEFAULT 0 CHECK (backlog_count >= 0),
  last_error_code TEXT,
  updated_at_ms INTEGER NOT NULL,
  latest_written_owner_watermark INTEGER NOT NULL DEFAULT 0
    CHECK (latest_written_owner_watermark >= 0),
  pending_count INTEGER NOT NULL DEFAULT 0 CHECK (pending_count >= 0),
  processing_count INTEGER NOT NULL DEFAULT 0 CHECK (processing_count >= 0),
  failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  garden_source_count INTEGER NOT NULL DEFAULT 0 CHECK (garden_source_count >= 0)
);
INSERT INTO app_projection_watermarks (
  projection_kind, schema_version, owner_watermark, readiness, backlog_count,
  last_error_code, updated_at_ms, latest_written_owner_watermark,
  pending_count, processing_count, failed_count, garden_source_count
)
SELECT projection_kind, schema_version, owner_watermark, readiness, backlog_count,
       last_error_code, updated_at_ms, latest_written_owner_watermark,
       pending_count, processing_count, failed_count,
       CASE WHEN projection_kind = 'SOURCES'
         THEN (SELECT count(*) FROM se_sources WHERE lifecycle_state = 'ACTIVE')
         ELSE 0 END
FROM app_projection_watermarks_v5;
DROP TABLE app_projection_watermarks_v5;
INSERT INTO app_projection_watermarks (
  projection_kind, schema_version, owner_watermark, readiness, backlog_count,
  last_error_code, updated_at_ms, latest_written_owner_watermark,
  pending_count, processing_count, failed_count, garden_source_count
) VALUES ('GARDEN', 1, 0, 'CURRENT', 0, NULL, 0, 0, 0, 0, 0, 0);

-- Freeze immutable byte size and the first derived document identity when
-- SourceEvidence accepts work. The worker no longer re-derives both facts on
-- every bounded claim; canonical readability is still checked before FTS.
ALTER TABLE se_exact_quote_index_work
  ADD COLUMN content_bytes INTEGER CHECK (content_bytes IS NULL OR content_bytes >= 0);
UPDATE se_exact_quote_index_work
SET content_bytes = (
  SELECT length(content.payload)
  FROM se_source_revisions AS revision
  JOIN se_content_objects AS content ON content.content_id = revision.content_id
  WHERE revision.source_revision_id = se_exact_quote_index_work.source_revision_id
);
INSERT OR IGNORE INTO se_exact_quote_documents (
  evidence_id, source_revision_id, chunk_ordinal
)
SELECT evidence_id, source_revision_id, 0
FROM se_exact_quote_index_work
WHERE content_bytes IS NOT NULL;

ALTER TABLE app_display_cache_epochs RENAME TO app_display_cache_epochs_v5;
CREATE TABLE app_display_cache_epochs (
  space_kind TEXT PRIMARY KEY CHECK (
    space_kind IN ('SOURCES', 'WORKSHOP', 'HIVE', 'GARDEN')
  ),
  epoch INTEGER NOT NULL CHECK (epoch >= 0),
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO app_display_cache_epochs SELECT * FROM app_display_cache_epochs_v5;
DROP TABLE app_display_cache_epochs_v5;
INSERT INTO app_display_cache_epochs (space_kind, epoch, updated_at_ms)
VALUES ('GARDEN', 0, 0);

-- The projection rowid is the sole Source identity inside this derived index.
-- The v5 UNINDEXED source_id copy forced incremental deletion to scan the
-- entire FTS table and stored an identity already owned by the projection row.
DROP TABLE app_source_metadata_fts;
CREATE VIRTUAL TABLE app_source_metadata_fts USING fts5(
  text,
  content='',
  contentless_delete=1,
  tokenize='unicode61'
);
INSERT INTO app_source_metadata_fts (rowid, text)
SELECT rowid,
       trim(
         COALESCE(display_name, '') || ' ' || COALESCE(folder_path, '') || ' ' ||
         source_kind || ' ' || latest_revision_kind
       )
FROM app_source_library_rows;

CREATE TABLE app_garden_operation_contributions (
  operation_id TEXT PRIMARY KEY,
  forming_count INTEGER NOT NULL CHECK (forming_count IN (0, 1)),
  proposal_count INTEGER NOT NULL CHECK (proposal_count >= 0)
);
CREATE TABLE app_garden_cognition_contributions (
  cognition_id TEXT PRIMARY KEY,
  active_count INTEGER NOT NULL CHECK (active_count IN (0, 1)),
  influence_count INTEGER NOT NULL CHECK (influence_count >= 0),
  deliverable_influence_count INTEGER NOT NULL CHECK (deliverable_influence_count >= 0),
  effective_from_ms INTEGER,
  expires_at_ms INTEGER
);
CREATE TABLE app_garden_summary (
  summary_id INTEGER PRIMARY KEY CHECK (summary_id = 1),
  forming_operations INTEGER NOT NULL CHECK (forming_operations >= 0),
  forming_proposals INTEGER NOT NULL CHECK (forming_proposals >= 0),
  active_cognitions INTEGER NOT NULL CHECK (active_cognitions >= 0),
  deliverable_influences INTEGER NOT NULL CHECK (deliverable_influences >= 0),
  updated_at_ms INTEGER NOT NULL
);

INSERT INTO app_garden_summary (
  summary_id, forming_operations, forming_proposals,
  active_cognitions, deliverable_influences, updated_at_ms
)
VALUES (1, 0, 0, 0, 0, 0);

WITH now(value) AS (SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)),
changes(receipt_id, owner_kind, owner_object_id, status, due_at_ms, created_at_ms, sort_group) AS (
  SELECT 'p1r09-garden-operation:' || operation.operation_id,
         'OPERATION', operation.operation_id, 'pending', 0, 0, 0
  FROM cg_operations AS operation
  UNION ALL
  SELECT 'p1r09-garden-cognition:' || cognition.cognition_id,
         'COGNITION', cognition.cognition_id, 'pending', 0, 0, 1
  FROM cg_cognitions AS cognition
  UNION ALL
  SELECT 'p1r09-garden-effective:' || cognition.cognition_id,
         'COGNITION', cognition.cognition_id, 'scheduled', revision.effective_from_ms,
         now.value, 2
  FROM cg_cognitions AS cognition
  JOIN cg_revisions AS revision
    ON revision.cognitive_revision_id = cognition.current_revision_id
  CROSS JOIN now
  WHERE cognition.lifecycle_state = 'ACTIVE'
    AND revision.lifecycle_state = 'ACTIVE'
    AND revision.effective_from_ms > now.value
  UNION ALL
  SELECT 'p1r09-garden-expiry:' || cognition.cognition_id,
         'COGNITION', cognition.cognition_id, 'scheduled', revision.expires_at_ms,
         now.value, 3
  FROM cg_cognitions AS cognition
  JOIN cg_revisions AS revision
    ON revision.cognitive_revision_id = cognition.current_revision_id
  CROSS JOIN now
  WHERE cognition.lifecycle_state = 'ACTIVE'
    AND revision.lifecycle_state = 'ACTIVE'
    AND revision.expires_at_ms > now.value
), numbered AS (
  SELECT *, row_number() OVER (
    ORDER BY sort_group, due_at_ms, receipt_id
  ) AS watermark
  FROM changes
)
INSERT INTO app_projection_work_receipts (
  projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
  status, due_at_ms, created_at_ms
)
SELECT 'GARDEN', receipt_id, owner_kind, owner_object_id, watermark,
       status, due_at_ms, created_at_ms
FROM numbered;

UPDATE app_projection_watermarks
SET latest_written_owner_watermark = (
      SELECT COALESCE(max(owner_watermark), 0)
      FROM app_projection_work_receipts WHERE projection_kind = 'GARDEN'
    ),
    backlog_count = (
      SELECT count(*) FROM app_projection_work_receipts
      WHERE projection_kind = 'GARDEN' AND status = 'pending'
    ),
    pending_count = (
      SELECT count(*) FROM app_projection_work_receipts
      WHERE projection_kind = 'GARDEN' AND status = 'pending'
    ),
    readiness = CASE WHEN EXISTS (
      SELECT 1 FROM app_projection_work_receipts
      WHERE projection_kind = 'GARDEN' AND status = 'pending'
    ) THEN 'UPDATING' ELSE 'CURRENT' END,
    updated_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER)
WHERE projection_kind = 'GARDEN';
