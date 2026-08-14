-- Human-readable export contract (P2-01E Part 1): a confirmed export preview
-- freezes the exact owner cut the human-readable export is assembled from.
-- cut_digest is the sha256 over the length-prefix-encoded cut facts (Source
-- owner watermark, Cognition owner watermark/head digest/head count, global
-- deletion generation, include_evidence), so any drift between preview and
-- confirm/publish is a 409-class DRIFTED rejection. The table stores no
-- exported content; the export run itself is a process-local operation (no
-- durable operation table — a restart means the export is simply requested
-- again). Status semantics align with se_history_import_previews: ACTIVE ->
-- CONFIRMED on a state CAS that binds the in-process export operation;
-- ACTIVE past expires_at_ms -> EXPIRED through owner maintenance; a
-- CONFIRMED preview is CONSUMED for every later confirm.
CREATE TABLE dl_export_previews (
  preview_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  include_evidence INTEGER NOT NULL CHECK (include_evidence IN (0, 1)),
  cut_digest TEXT NOT NULL CHECK (
    length(cut_digest) = 64 AND cut_digest NOT GLOB '*[^0-9a-f]*'
  ),
  cognition_count INTEGER NOT NULL CHECK (cognition_count >= 0),
  evidence_span_count INTEGER NOT NULL CHECK (evidence_span_count >= 0),
  estimated_bytes INTEGER NOT NULL CHECK (estimated_bytes >= 0),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'CONFIRMED', 'EXPIRED')),
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  confirmed_at_ms INTEGER,
  export_operation_id TEXT,
  UNIQUE (user_id, request_id),
  CHECK (expires_at_ms > created_at_ms),
  CHECK ((status = 'CONFIRMED') = (confirmed_at_ms IS NOT NULL)),
  CHECK ((status = 'CONFIRMED') = (export_operation_id IS NOT NULL))
);
CREATE INDEX dl_export_previews_maintenance
  ON dl_export_previews (status, expires_at_ms, preview_id);

UPDATE sl_schema_metadata
SET schema_version = 13
WHERE metadata_id = 1 AND schema_version = 12;
