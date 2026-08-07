-- F1-10 forward repair: a manual import's request id is idempotent while its
-- Source is live. Once that Source is deleted, a delayed retry of the same
-- request must not create a fresh Source after the old se_import_operations
-- row has been erased. Retain only the opaque request/scope/hash facts needed
-- to reject that retry; file bytes, filename and source foreign keys are not
-- retained here.

CREATE TEMP TABLE migration_0029_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0029_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'se_import_operations')
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dl_display_cache_versions')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'se_deleted_file_import_requests')
THEN 1 ELSE 0 END;

DROP TABLE migration_0029_predecessor_guard;

CREATE TABLE se_deleted_file_import_requests (
  import_request_id TEXT PRIMARY KEY CHECK (length(import_request_id) > 0),
  source_id TEXT NOT NULL CHECK (length(source_id) > 0),
  project_id TEXT NOT NULL CHECK (length(project_id) > 0),
  user_id TEXT NOT NULL CHECK (length(user_id) > 0),
  original_sha256 TEXT NOT NULL CHECK (length(original_sha256) > 0),
  deletion_generation INTEGER NOT NULL CHECK (deletion_generation >= 1),
  deleted_at_ms INTEGER NOT NULL CHECK (deleted_at_ms >= 0)
);

CREATE INDEX se_deleted_file_import_requests_source
  ON se_deleted_file_import_requests (source_id, deletion_generation);

CREATE TABLE migration_0029_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0029_integrity_guard (valid)
SELECT CASE WHEN
  NOT EXISTS (
    SELECT 1 FROM se_deleted_file_import_requests
    WHERE length(import_request_id) = 0 OR length(source_id) = 0
      OR length(project_id) = 0 OR length(user_id) = 0 OR length(original_sha256) = 0
      OR deletion_generation < 1 OR deleted_at_ms < 0
  )
THEN 1 ELSE 0 END;

DROP TABLE migration_0029_integrity_guard;
