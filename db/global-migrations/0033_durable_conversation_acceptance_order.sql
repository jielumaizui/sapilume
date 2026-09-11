-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- Acceptance order outlives the delivery queue. Negative keys below identify
-- historical rows with lost order evidence; they are never acceptance numbers.
CREATE TABLE se_connector_turns_next (
  acceptance_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  acceptance_order_known INTEGER NOT NULL DEFAULT 1 CHECK (acceptance_order_known IN (0, 1)),
  connector_turn_id TEXT NOT NULL UNIQUE,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED')),
  agent_session_generation_observed INTEGER NOT NULL CHECK (agent_session_generation_observed >= 1),
  permission_generation_observed INTEGER NOT NULL CHECK (permission_generation_observed >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  stop_cycle INTEGER CHECK (stop_cycle IS NULL OR stop_cycle >= 1),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
  cwd_hint TEXT,
  stop_hook_active INTEGER CHECK (stop_hook_active IS NULL OR stop_hook_active IN (0, 1)),
  occurred_at_ms INTEGER,
  captured_at_ms INTEGER NOT NULL,
  source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  accepted_at_ms INTEGER NOT NULL,
  committed_at_ms INTEGER,
  origin TEXT NOT NULL DEFAULT 'LIVE' CHECK (origin IN ('LIVE', 'HISTORY_BACKFILL')),
  native_cursor TEXT CHECK (native_cursor IS NULL OR length(native_cursor) BETWEEN 1 AND 4096),
  continuity_gap_code TEXT CHECK (continuity_gap_code IS NULL OR length(continuity_gap_code) BETWEEN 1 AND 4096),
  continuity_gap_after_cursor TEXT CHECK (continuity_gap_after_cursor IS NULL OR length(continuity_gap_after_cursor) BETWEEN 1 AND 4096),
  CHECK ((acceptance_order_known = 1 AND acceptance_seq BETWEEN 1 AND 9007199254740991)
      OR (acceptance_order_known = 0 AND acceptance_seq < 0)),
  UNIQUE (agent_registration_id, connector_installation_id, native_session_id, native_turn_id, event_kind)
);

INSERT INTO se_connector_turns_next (
  acceptance_seq, acceptance_order_known, connector_turn_id,
  agent_registration_id, connector_installation_id, native_session_id, native_turn_id, event_kind,
  agent_session_generation_observed, permission_generation_observed, deletion_generation_observed,
  stop_cycle, payload_sha256, cwd_hint, stop_hook_active, occurred_at_ms, captured_at_ms,
  source_revision_id, accepted_at_ms, committed_at_ms, origin,
  native_cursor, continuity_gap_code, continuity_gap_after_cursor
)
SELECT CASE WHEN inbox.acceptance_seq IS NOT NULL THEN inbox.acceptance_seq
            ELSE -ROW_NUMBER() OVER (ORDER BY turn.connector_turn_id) END,
       CASE WHEN inbox.acceptance_seq IS NOT NULL THEN 1 ELSE 0 END,
       turn.connector_turn_id, turn.agent_registration_id, turn.connector_installation_id,
       turn.native_session_id, turn.native_turn_id, turn.event_kind,
       turn.agent_session_generation_observed, turn.permission_generation_observed,
       turn.deletion_generation_observed, turn.stop_cycle, turn.payload_sha256, turn.cwd_hint,
       turn.stop_hook_active, turn.occurred_at_ms, turn.captured_at_ms,
       turn.source_revision_id, turn.accepted_at_ms, turn.committed_at_ms, turn.origin,
       turn.native_cursor, turn.continuity_gap_code, turn.continuity_gap_after_cursor
FROM se_connector_turns AS turn
LEFT JOIN se_connector_inbox AS inbox USING (connector_turn_id);

-- Preserve previously used numbers even when the largest inbox rows were purged.
INSERT INTO sqlite_sequence (name, seq)
SELECT 'se_connector_turns_next', 0
WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'se_connector_turns_next');
UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((
  SELECT seq FROM sqlite_sequence WHERE name = 'se_connector_inbox'
), 0)) WHERE name = 'se_connector_turns_next';
DELETE FROM sqlite_sequence WHERE name = 'se_connector_turns_next' AND seq = 0;

CREATE TABLE se_connector_inbox_next (
  inbox_id TEXT NOT NULL PRIMARY KEY,
  connector_turn_id TEXT NOT NULL UNIQUE REFERENCES se_connector_turns (connector_turn_id),
  bridge_request_id TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
  payload BLOB,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'running', 'retry_wait', 'committed', 'discarded', 'failed')),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  claimed_at_ms INTEGER,
  lease_until_ms INTEGER,
  last_error_code TEXT,
  received_at_ms INTEGER NOT NULL,
  processed_at_ms INTEGER,
  CHECK ((status = 'running') = (claim_token IS NOT NULL AND claimed_at_ms IS NOT NULL AND lease_until_ms IS NOT NULL)),
  CHECK ((status IN ('committed', 'discarded', 'failed')) = (processed_at_ms IS NOT NULL)),
  CHECK ((status IN ('committed', 'discarded', 'failed')) = (payload IS NULL))
);
INSERT INTO se_connector_inbox_next
SELECT inbox_id, connector_turn_id, bridge_request_id, payload_sha256, payload,
       status, retry_count, due_at_ms, claim_token, claimed_at_ms, lease_until_ms,
       last_error_code, received_at_ms, processed_at_ms
FROM se_connector_inbox;

DROP TABLE se_connector_inbox;
DROP TABLE se_connector_turns;
ALTER TABLE se_connector_turns_next RENAME TO se_connector_turns;
ALTER TABLE se_connector_inbox_next RENAME TO se_connector_inbox;

CREATE INDEX se_connector_turns_stream ON se_connector_turns (
  agent_registration_id, connector_installation_id, native_session_id, acceptance_order_known, acceptance_seq
);
CREATE INDEX se_connector_turns_revision ON se_connector_turns (source_revision_id) WHERE source_revision_id IS NOT NULL;
CREATE INDEX se_connector_inbox_due ON se_connector_inbox (status, due_at_ms);
CREATE INDEX se_connector_inbox_claim_order ON se_connector_inbox (due_at_ms)
  WHERE status IN ('accepted', 'retry_wait') AND claim_token IS NULL;

UPDATE sl_schema_metadata SET schema_version = 33 WHERE metadata_id = 1 AND schema_version = 32;
