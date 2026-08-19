-- P2-06C: portable archive operations are DataLifecycle truth.  The archive
-- file, snapshot and pins are operation-owned consumers, never a second job
-- state machine or a content cache.
CREATE TABLE dl_portable_archive_operations (
  operation_id TEXT PRIMARY KEY CHECK (length(CAST(operation_id AS BLOB)) BETWEEN 1 AND 128),
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  state TEXT NOT NULL CHECK (state IN (
    'REQUESTED', 'PREPARING_CUT', 'CUT_READY', 'ENCRYPTING', 'VERIFYING',
    'PUBLISH_INTENT', 'PUBLISHING', 'COMPLETED', 'CANCELLED', 'FAILED',
    'EXPIRED', 'CLEANUP_PENDING'
  )),
  cut_descriptor_scj1 BLOB,
  cut_descriptor_sha256 TEXT,
  scratch_leaf_token TEXT UNIQUE,
  snapshot_identity_scj1 BLOB,
  format_version INTEGER NOT NULL CHECK (format_version = 1),
  target_parent_identity_scj1 BLOB,
  target_leaf_name TEXT,
  target_path_token TEXT,
  staging_identity_scj1 BLOB,
  published_identity_scj1 BLOB,
  expected_sha256 TEXT,
  expected_bytes INTEGER,
  published_sha256 TEXT,
  published_bytes INTEGER,
  completed_items INTEGER NOT NULL CHECK (completed_items >= 0),
  total_items INTEGER NOT NULL CHECK (total_items >= 0),
  completed_bytes INTEGER NOT NULL CHECK (completed_bytes >= 0),
  total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
  cleanup_state TEXT NOT NULL CHECK (cleanup_state IN ('PENDING', 'RELEASED', 'CLEANUP_PENDING')),
  failure_reason TEXT,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms >= created_at_ms),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
  completed_at_ms INTEGER,
  CHECK (
    (cut_descriptor_scj1 IS NULL AND cut_descriptor_sha256 IS NULL)
    OR (
      cut_descriptor_scj1 IS NOT NULL
      AND cut_descriptor_sha256 IS NOT NULL
      AND length(cut_descriptor_scj1) BETWEEN 1 AND 16777216
      AND length(cut_descriptor_sha256) = 64
      AND cut_descriptor_sha256 NOT GLOB '*[^0-9a-f]*'
    )
  ),
  CHECK (scratch_leaf_token IS NULL OR length(CAST(scratch_leaf_token AS BLOB)) = 36),
  CHECK (
    (target_parent_identity_scj1 IS NULL AND target_leaf_name IS NULL AND target_path_token IS NULL)
    OR (
      target_parent_identity_scj1 IS NOT NULL
      AND target_leaf_name IS NOT NULL
      AND target_path_token IS NOT NULL
      AND length(target_parent_identity_scj1) BETWEEN 1 AND 16384
      AND length(CAST(target_leaf_name AS BLOB)) BETWEEN 1 AND 255
      AND length(CAST(target_path_token AS BLOB)) BETWEEN 1 AND 16384
    )
  ),
  CHECK (staging_identity_scj1 IS NULL OR length(staging_identity_scj1) BETWEEN 1 AND 16384),
  CHECK (
    (expected_sha256 IS NULL AND expected_bytes IS NULL)
    OR (
      expected_sha256 IS NOT NULL
      AND expected_bytes IS NOT NULL
      AND length(expected_sha256) = 64
      AND expected_sha256 NOT GLOB '*[^0-9a-f]*'
      AND expected_bytes >= 0
    )
  ),
  CHECK (
    (published_identity_scj1 IS NULL AND published_sha256 IS NULL AND published_bytes IS NULL)
    OR (
      published_identity_scj1 IS NOT NULL
      AND published_sha256 IS NOT NULL
      AND published_bytes IS NOT NULL
      AND length(published_identity_scj1) BETWEEN 1 AND 16384
      AND length(published_sha256) = 64
      AND published_sha256 NOT GLOB '*[^0-9a-f]*'
      AND published_bytes >= 0
    )
  ),
  CHECK (completed_items <= total_items AND completed_bytes <= total_bytes),
  CHECK (failure_reason IS NULL OR length(CAST(failure_reason AS BLOB)) BETWEEN 1 AND 128),
  CHECK (state <> 'FAILED' OR failure_reason IS NOT NULL),
  CHECK (completed_at_ms IS NULL OR completed_at_ms >= created_at_ms)
);

CREATE INDEX dl_portable_archive_operations_recovery_cursor
  ON dl_portable_archive_operations (updated_at_ms, operation_id);

CREATE TABLE dl_portable_content_pins (
  operation_id TEXT NOT NULL
    REFERENCES dl_portable_archive_operations (operation_id) ON DELETE CASCADE,
  content_id TEXT NOT NULL CHECK (length(CAST(content_id AS BLOB)) BETWEEN 1 AND 512),
  content_sha256 TEXT NOT NULL CHECK (
    length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  expected_bytes INTEGER NOT NULL CHECK (expected_bytes >= 0),
  pin_generation INTEGER NOT NULL CHECK (pin_generation >= 1),
  PRIMARY KEY (operation_id, content_id)
);

UPDATE sl_schema_metadata
SET schema_version = 29
WHERE metadata_id = 1 AND schema_version = 28;
