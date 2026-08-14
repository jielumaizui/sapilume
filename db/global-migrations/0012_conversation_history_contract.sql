-- Conversation history contract (P2-01D Part 1): per-Agent native history is
-- imported through the same ConnectorTurn identity and durable inbox as live
-- capture. Every accepted turn and every committed revision records whether it
-- arrived LIVE or through HISTORY_BACKFILL; the per-stream/per-range discovery
-- truth, the import operations and the COMPRESSED confirmation gate live in
-- se_conversation_history_* / se_history_import_* tables owned by
-- SourceEvidence.

-- Existing rows are live-captured by definition; only the history import path
-- writes HISTORY_BACKFILL.
ALTER TABLE se_connector_turns
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'LIVE'
  CHECK (origin IN ('LIVE', 'HISTORY_BACKFILL'));
ALTER TABLE se_source_revisions
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'LIVE'
  CHECK (origin IN ('LIVE', 'HISTORY_BACKFILL'));

-- One discovered native history stream per (registration, installation,
-- surface, native session). surface_id is a free-text identity component
-- reported by the reader (e.g. 'native-tui'), never a catalog reference.
-- cursor_json is the reader's opaque native discovery cursor; the owner
-- persists it verbatim so a restarted discovery resumes where it stopped.
-- COMPLETED means the reader paged every range of the stream once.
CREATE TABLE se_conversation_history_streams (
  history_stream_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  surface_id TEXT NOT NULL CHECK (length(CAST(surface_id AS BLOB)) BETWEEN 1 AND 200),
  native_session_id TEXT NOT NULL CHECK (length(CAST(native_session_id AS BLOB)) BETWEEN 1 AND 1024),
  reader_id TEXT NOT NULL,
  reader_version INTEGER NOT NULL CHECK (reader_version >= 1),
  cursor_json TEXT CHECK (cursor_json IS NULL OR length(CAST(cursor_json AS BLOB)) BETWEEN 1 AND 4096),
  state TEXT NOT NULL CHECK (state IN ('ACTIVE', 'COMPLETED')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (
    agent_registration_id, connector_installation_id, surface_id, native_session_id
  )
);
CREATE INDEX se_conversation_history_streams_user
  ON se_conversation_history_streams (user_id, agent_registration_id, state);

-- History import is SourceEvidence owner-local work: the row is claimed
-- through the same claim/lease columns as se_directory_scan_operations. The
-- InputCut facts (the operation's own exact grant identity, reader identity
-- and the length-prefixed digest of the bound range facts) are frozen at
-- request/confirm time; execution rechecks per event that this operation's
-- own NEW_CONVERSATION_CAPTURE grant still exists and is granted, and ends
-- REVOKED the moment it is revoked. Terminal states are COMPLETED, REVOKED
-- and FAILED. last_error_code is content-free.
CREATE TABLE se_history_import_operations (
  operation_id TEXT PRIMARY KEY,
  history_stream_id TEXT NOT NULL
    REFERENCES se_conversation_history_streams (history_stream_id),
  state TEXT NOT NULL CHECK (
    state IN ('PENDING', 'RUNNING', 'COMPLETED', 'REVOKED', 'FAILED')
  ),
  claim_token TEXT,
  lease_until_ms INTEGER,
  attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0),
  next_retry_at_ms INTEGER,
  authorization_permission_id TEXT NOT NULL,
  range_set_digest TEXT NOT NULL CHECK (
    length(range_set_digest) = 64 AND range_set_digest NOT GLOB '*[^0-9a-f]*'
  ),
  reader_id TEXT NOT NULL,
  reader_version INTEGER NOT NULL CHECK (reader_version >= 1),
  deadline_at_ms INTEGER NOT NULL,
  planned_event_count INTEGER NOT NULL CHECK (planned_event_count >= 0),
  imported_event_count INTEGER NOT NULL CHECK (imported_event_count >= 0),
  last_error_code TEXT,
  started_at_ms INTEGER,
  finished_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK ((state = 'RUNNING') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL))
);
CREATE INDEX se_history_import_operations_due
  ON se_history_import_operations (state, next_retry_at_ms);

-- One reader-reported range per stream. native_range_key is the reader's
-- stable range identity; range_seq is the owner-assigned first-seen order the
-- import executes in. fidelity is the reader's honest report and is never
-- laundered: a COMPRESSED range stays COMPRESSED after a confirmed import.
-- import_state PENDING means importable once bound to an operation;
-- AWAITING_CONFIRMATION (COMPRESSED) blocks every content read and import
-- until a CONFIRMED preview binds an operation; SKIPPED_UNAVAILABLE is the
-- terminal zero-read outcome. import_operation_id binds the range to exactly
-- one import operation.
CREATE TABLE se_conversation_history_ranges (
  history_range_id TEXT PRIMARY KEY,
  history_stream_id TEXT NOT NULL
    REFERENCES se_conversation_history_streams (history_stream_id),
  native_range_key TEXT NOT NULL CHECK (length(CAST(native_range_key AS BLOB)) BETWEEN 1 AND 512),
  range_seq INTEGER NOT NULL CHECK (range_seq >= 0),
  fidelity TEXT NOT NULL CHECK (
    fidelity IN ('ORIGINAL_COMPLETE', 'ORIGINAL_PARTIAL', 'COMPRESSED', 'UNAVAILABLE')
  ),
  missing_reason TEXT CHECK (
    missing_reason IS NULL OR length(CAST(missing_reason AS BLOB)) BETWEEN 1 AND 1024
  ),
  compression_source TEXT CHECK (
    compression_source IS NULL OR length(CAST(compression_source AS BLOB)) BETWEEN 1 AND 1024
  ),
  estimated_loss_note TEXT CHECK (
    estimated_loss_note IS NULL OR length(CAST(estimated_loss_note AS BLOB)) BETWEEN 1 AND 1024
  ),
  planned_event_count INTEGER NOT NULL CHECK (planned_event_count >= 0),
  imported_event_count INTEGER NOT NULL CHECK (imported_event_count >= 0),
  import_state TEXT NOT NULL CHECK (
    import_state IN ('PENDING', 'AWAITING_CONFIRMATION', 'IMPORTED', 'SKIPPED_UNAVAILABLE')
  ),
  import_operation_id TEXT REFERENCES se_history_import_operations (operation_id),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (history_stream_id, native_range_key),
  UNIQUE (history_stream_id, range_seq)
);
CREATE INDEX se_conversation_history_ranges_operation
  ON se_conversation_history_ranges (import_operation_id);

-- The COMPRESSED gate and the import idempotency record: one ACTIVE preview
-- per (user, request). range_set_digest is the sha256 over the
-- length-prefix-encoded identity and display facts of every covered range, so
-- any drift between preview and confirm is a 409-class DRIFTED rejection.
-- display_json holds only metadata (agent/session identity, per-range
-- fidelity, missing reason, compression source, estimated loss, planned
-- counts) — never event content. Confirm binds the created import operation
-- and flips through a state CAS.
CREATE TABLE se_history_import_previews (
  preview_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  history_stream_id TEXT NOT NULL
    REFERENCES se_conversation_history_streams (history_stream_id),
  range_set_digest TEXT NOT NULL CHECK (
    length(range_set_digest) = 64 AND range_set_digest NOT GLOB '*[^0-9a-f]*'
  ),
  compressed_range_count INTEGER NOT NULL CHECK (compressed_range_count >= 1),
  planned_event_count INTEGER NOT NULL CHECK (planned_event_count >= 0),
  display_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'CONFIRMED', 'EXPIRED')),
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  confirmed_at_ms INTEGER,
  import_operation_id TEXT REFERENCES se_history_import_operations (operation_id),
  UNIQUE (user_id, request_id),
  CHECK (expires_at_ms > created_at_ms),
  CHECK ((status = 'CONFIRMED') = (confirmed_at_ms IS NOT NULL))
);
CREATE INDEX se_history_import_previews_maintenance
  ON se_history_import_previews (status, expires_at_ms, preview_id);
CREATE INDEX se_history_import_previews_operation
  ON se_history_import_previews (import_operation_id);

UPDATE sl_schema_metadata
SET schema_version = 12
WHERE metadata_id = 1 AND schema_version = 11;
