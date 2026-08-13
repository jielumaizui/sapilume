-- Directory binding contract (P2-01C Part 1): DIRECTORY_SYNC becomes the fifth
-- durable use kind; bound directory roots, their per-entry reconciliation
-- receipts and the owner-local scan operations live in se_directory_* tables
-- owned by SourceEvidence.

-- The use-kind CHECK gains DIRECTORY_SYNC. The generations table is the FK
-- parent of dl_data_use_grants, so both are rebuilt (0008 style) and every
-- existing row is preserved.
ALTER TABLE dl_data_use_generations RENAME TO dl_data_use_generations_v1;
CREATE TABLE dl_data_use_generations (
  use_kind TEXT PRIMARY KEY CHECK (
    use_kind IN (
      'NEW_CONVERSATION_CAPTURE', 'NEW_FILE_IMPORT', 'MODEL_PROCESSING',
      'CONTEXT_DELIVERY', 'DIRECTORY_SYNC'
    )
  ),
  current_generation INTEGER NOT NULL CHECK (current_generation >= 0),
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
SELECT use_kind, current_generation, updated_at_ms
FROM dl_data_use_generations_v1;
INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
VALUES ('DIRECTORY_SYNC', 0, 0);

-- DataUseScopeV2 gains the seventh dimension `binding`. Rows written before
-- this migration are six-dimensional; the rebuild writes the new dimension as
-- an explicit ANY so their scope_json is byte-identical to the canonical
-- seven-dimension owner form and every coverage predicate keeps its meaning.
ALTER TABLE dl_data_use_grants RENAME TO dl_data_use_grants_v6;
CREATE TABLE dl_data_use_grants (
  permission_id TEXT PRIMARY KEY,
  use_kind TEXT NOT NULL REFERENCES dl_data_use_generations (use_kind),
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  scope_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('granted', 'revoked')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  retention_policy TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO dl_data_use_grants (
  permission_id, use_kind, user_id, scope_json,
  state, generation, retention_policy, created_at_ms, updated_at_ms
)
SELECT
  grant_row.permission_id,
  grant_row.use_kind,
  grant_row.user_id,
  json_set(grant_row.scope_json, '$.binding', json('{"mode":"ANY"}')),
  grant_row.state,
  grant_row.generation,
  grant_row.retention_policy,
  grant_row.created_at_ms,
  grant_row.updated_at_ms
FROM dl_data_use_grants_v6 AS grant_row;
DROP TABLE dl_data_use_grants_v6;
DROP TABLE dl_data_use_generations_v1;
CREATE INDEX dl_data_use_grants_matching
  ON dl_data_use_grants (use_kind, state, user_id);

-- One bound directory root per user. root_path is the canonical realpath;
-- root_dev/root_ino are decimal bigints as TEXT and stay NULL when the
-- platform cannot supply a stable device/inode pair. SUSPENDED is the owner
-- rule outcome of a lost root (never a second permission): a scan that finds
-- the root gone suspends the binding, and only a fresh bindDirectory of the
-- same root identity re-activates it. RETIRED is the explicit terminal state:
-- its entries' ACTIVE Sources drain through the existing deletion chain and
-- the row releases the root_path uniqueness so the same path can bind again.
CREATE TABLE se_directory_bindings (
  binding_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  root_path TEXT NOT NULL,
  root_dev TEXT,
  root_ino TEXT,
  state TEXT NOT NULL CHECK (state IN ('ACTIVE', 'SUSPENDED', 'RETIRED')),
  scan_generation INTEGER NOT NULL CHECK (scan_generation >= 0),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
-- Only live bindings occupy a root path; RETIRED rows never block a rebind.
CREATE UNIQUE INDEX se_directory_bindings_root
  ON se_directory_bindings (user_id, root_path)
  WHERE state IN ('ACTIVE', 'SUSPENDED');

-- One row per observed entry inside a binding; the row itself is the
-- per-entry reconciliation receipt (last_outcome + last_scan_generation), so
-- no third receipt table exists. source_id stays NULL for
-- TERMINAL_UNSUPPORTED and BLOCKING_GAP entries, which never create a Source.
CREATE TABLE se_directory_entries (
  binding_id TEXT NOT NULL REFERENCES se_directory_bindings (binding_id),
  relative_path TEXT NOT NULL,
  identity_quality TEXT NOT NULL CHECK (
    identity_quality IN ('STABLE', 'PATH_SCOPED', 'UNAVAILABLE')
  ),
  entry_dev TEXT,
  entry_ino TEXT,
  byte_length INTEGER CHECK (byte_length >= 0),
  mtime_ns TEXT,
  content_sha256 TEXT CHECK (content_sha256 IS NULL OR length(content_sha256) = 64),
  source_id TEXT REFERENCES se_sources (source_id),
  last_outcome TEXT CHECK (
    last_outcome IN (
      'UNCHANGED', 'NEW_COMMITTED', 'CHANGED_COMMITTED', 'MOVED_COMMITTED',
      'MISSING_OBSERVED', 'TERMINAL_UNSUPPORTED', 'BLOCKING_GAP'
    )
  ),
  last_scan_generation INTEGER NOT NULL CHECK (last_scan_generation >= 0),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (binding_id, relative_path)
);
CREATE INDEX se_directory_entries_source
  ON se_directory_entries (source_id);

-- Owner-local durable work for directory scans: the Support runner claims
-- PENDING rows through the claim/lease columns, exactly like
-- dl_lifecycle_operations. The ScanCut facts (root device/inode, the frozen
-- DIRECTORY_SYNC authorization generation, the parser fingerprint and the
-- deadline) are frozen at request time; terminal states are COMPLETED,
-- COMPLETED_WITH_GAPS (at least one BLOCKING_GAP: the completion cursor does
-- not advance and every MISSING deletion is suppressed) and REVOKED (the
-- authorization generation moved mid-scan). last_error_code is content-free.
CREATE TABLE se_directory_scan_operations (
  operation_id TEXT PRIMARY KEY,
  binding_id TEXT NOT NULL REFERENCES se_directory_bindings (binding_id),
  scan_generation INTEGER NOT NULL CHECK (scan_generation >= 1),
  state TEXT NOT NULL CHECK (
    state IN ('PENDING', 'RUNNING', 'COMPLETED', 'COMPLETED_WITH_GAPS', 'REVOKED', 'FAILED')
  ),
  claim_token TEXT,
  lease_until_ms INTEGER,
  attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0),
  next_retry_at_ms INTEGER,
  root_dev TEXT,
  root_ino TEXT,
  authorization_generation INTEGER NOT NULL CHECK (authorization_generation >= 1),
  parser_fingerprint TEXT NOT NULL,
  deadline_at_ms INTEGER NOT NULL,
  count_new INTEGER NOT NULL CHECK (count_new >= 0),
  count_changed INTEGER NOT NULL CHECK (count_changed >= 0),
  count_moved INTEGER NOT NULL CHECK (count_moved >= 0),
  count_missing INTEGER NOT NULL CHECK (count_missing >= 0),
  count_unsupported INTEGER NOT NULL CHECK (count_unsupported >= 0),
  count_gap INTEGER NOT NULL CHECK (count_gap >= 0),
  last_error_code TEXT,
  started_at_ms INTEGER,
  finished_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (binding_id, scan_generation),
  CHECK ((state = 'RUNNING') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL))
);
CREATE INDEX se_directory_scan_operations_due
  ON se_directory_scan_operations (state, next_retry_at_ms);

UPDATE sl_schema_metadata
SET schema_version = 11
WHERE metadata_id = 1 AND schema_version = 10;
