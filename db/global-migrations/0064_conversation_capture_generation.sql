-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- DS-01: a native event keeps its accepted Source while deletion retires only
-- the matching conversation head. Existing origin bytes and turn IDs survive.
CREATE TABLE se_portable_origins_next (
  portable_origin_id TEXT PRIMARY KEY CHECK (
    length(portable_origin_id) = 43 AND portable_origin_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  origin_class TEXT NOT NULL CHECK (origin_class IN (
    'AGENT', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB', 'CAPABILITY_OUTPUT', 'COGNITION_DERIVATION'
  )),
  source_kind TEXT CHECK (source_kind IN (
    'AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB', 'CAPABILITY_OUTPUT'
  )),
  agent_type TEXT,
  surface TEXT,
  reader_version INTEGER CHECK (reader_version IS NULL OR reader_version >= 1),
  capture_origin TEXT CHECK (capture_origin IN ('LIVE', 'HISTORY_BACKFILL', 'MIXED')),
  fidelity TEXT NOT NULL CHECK (fidelity IN ('LIVE_CAPTURE', 'UNMAPPED_CURRENT_SCHEMA', 'CANONICAL', 'ACCEPTED_METADATA_ONLY')),
  exported_at_ms INTEGER NOT NULL CHECK (exported_at_ms >= 0),
  CHECK (fidelity <> 'ACCEPTED_METADATA_ONLY' OR origin_class = 'AGENT'),
  CHECK (
    (origin_class = 'AGENT' AND source_kind = 'AGENT_CONVERSATION'
      AND agent_type IS NOT NULL AND capture_origin IS NOT NULL)
    OR
    (origin_class IN ('FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB', 'CAPABILITY_OUTPUT')
      AND source_kind = origin_class AND agent_type IS NULL AND surface IS NULL
      AND reader_version IS NULL AND capture_origin IS NULL)
    OR
    (origin_class = 'COGNITION_DERIVATION' AND source_kind IS NULL
      AND agent_type IS NULL AND surface IS NULL AND reader_version IS NULL AND capture_origin IS NULL)
  )
);
INSERT INTO se_portable_origins_next SELECT * FROM se_portable_origins;
DROP TABLE se_portable_origins;
ALTER TABLE se_portable_origins_next RENAME TO se_portable_origins;

CREATE TABLE se_sources_next (
  source_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  source_kind TEXT NOT NULL CHECK (
    source_kind IN ('AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB', 'CAPABILITY_OUTPUT')
  ),
  stable_origin_key BLOB NOT NULL,
  origin_agent_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT,
  native_session_id TEXT,
  portable_origin_id TEXT REFERENCES se_portable_origins (portable_origin_id),
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  conversation_capture_generation INTEGER NOT NULL DEFAULT 0 CHECK (
    typeof(conversation_capture_generation) = 'integer' AND conversation_capture_generation BETWEEN 0 AND 9007199254740991
  ),
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('ACTIVE', 'DELETE_PENDING', 'CONTENT_REMOVED')),
  created_at_ms INTEGER NOT NULL,
  CHECK (source_kind = 'AGENT_CONVERSATION' OR conversation_capture_generation = 0),
  UNIQUE (user_id, source_kind, stable_origin_key, conversation_capture_generation),
  CHECK (portable_origin_id IS NULL OR (
    origin_agent_id IS NULL AND connector_installation_id IS NULL AND native_session_id IS NULL
  )),
  CHECK (source_kind <> 'WEB' OR (
    origin_agent_id IS NULL AND connector_installation_id IS NULL AND native_session_id IS NULL
  ))
);
INSERT INTO se_sources_next (
  source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
  connector_installation_id, native_session_id, portable_origin_id,
  source_generation, lifecycle_state, created_at_ms
)
SELECT source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
       connector_installation_id, native_session_id, portable_origin_id,
       source_generation, lifecycle_state, created_at_ms FROM se_sources;
DROP TABLE se_sources;
ALTER TABLE se_sources_next RENAME TO se_sources;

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
  capture_source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  accepted_at_ms INTEGER NOT NULL,
  committed_at_ms INTEGER,
  origin TEXT NOT NULL DEFAULT 'LIVE' CHECK (origin IN ('LIVE', 'HISTORY_BACKFILL')),
  native_cursor TEXT CHECK (native_cursor IS NULL OR length(native_cursor) BETWEEN 1 AND 4096),
  continuity_gap_code TEXT CHECK (continuity_gap_code IS NULL OR length(continuity_gap_code) BETWEEN 1 AND 4096),
  continuity_gap_after_cursor TEXT CHECK (continuity_gap_after_cursor IS NULL OR length(continuity_gap_after_cursor) BETWEEN 1 AND 4096),
  history_range_id TEXT REFERENCES se_conversation_history_ranges (history_range_id) ON DELETE SET NULL,
  history_range_fidelity TEXT CHECK (
    history_range_fidelity IS NULL OR history_range_fidelity IN ('ORIGINAL_COMPLETE','ORIGINAL_PARTIAL','COMPRESSED')
  ),
  live_observed_at_ms INTEGER CHECK (live_observed_at_ms IS NULL OR live_observed_at_ms >= 0),
  CHECK ((acceptance_order_known = 1 AND acceptance_seq BETWEEN 1 AND 9007199254740991)
      OR (acceptance_order_known = 0 AND acceptance_seq < 0)),
  UNIQUE (agent_registration_id, connector_installation_id, native_session_id, native_turn_id, event_kind)
);
INSERT INTO se_connector_turns_next (
  acceptance_seq, acceptance_order_known, connector_turn_id,
  agent_registration_id, connector_installation_id, native_session_id,
  native_turn_id, event_kind, agent_session_generation_observed,
  permission_generation_observed, deletion_generation_observed, stop_cycle,
  payload_sha256, cwd_hint, stop_hook_active,
  occurred_at_ms, captured_at_ms, source_revision_id,
  accepted_at_ms, committed_at_ms, origin,
  native_cursor, continuity_gap_code, continuity_gap_after_cursor,
  history_range_id, history_range_fidelity, live_observed_at_ms,
  capture_source_id
)
SELECT
  turn.acceptance_seq, turn.acceptance_order_known, turn.connector_turn_id,
  turn.agent_registration_id, turn.connector_installation_id, turn.native_session_id,
  turn.native_turn_id, turn.event_kind, turn.agent_session_generation_observed,
  turn.permission_generation_observed, turn.deletion_generation_observed, turn.stop_cycle,
  turn.payload_sha256, turn.cwd_hint, turn.stop_hook_active,
  turn.occurred_at_ms, turn.captured_at_ms, turn.source_revision_id,
  turn.accepted_at_ms, turn.committed_at_ms, turn.origin,
  turn.native_cursor, turn.continuity_gap_code, turn.continuity_gap_after_cursor,
  turn.history_range_id, turn.history_range_fidelity, turn.live_observed_at_ms,
  binding.capture_source_id
FROM se_connector_turns AS turn JOIN se_capture_binding_v64 AS binding USING (connector_turn_id);

-- Preserve the integer allocator even when all previously accepted rows were
-- purged; never round SQLite's 64-bit high-water through a JavaScript Number.
INSERT INTO sqlite_sequence (name, seq)
SELECT 'se_connector_turns_next', 0
WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'se_connector_turns_next');
UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((
  SELECT seq FROM sqlite_sequence WHERE name = 'se_connector_turns'
), 0)) WHERE name = 'se_connector_turns_next';
DELETE FROM sqlite_sequence WHERE name = 'se_connector_turns_next' AND seq = 0;
DROP TABLE se_connector_turns;
ALTER TABLE se_connector_turns_next RENAME TO se_connector_turns;
CREATE INDEX se_connector_turns_stream ON se_connector_turns (
  agent_registration_id, connector_installation_id, native_session_id, acceptance_order_known, acceptance_seq
);
CREATE INDEX se_connector_turns_revision ON se_connector_turns (source_revision_id) WHERE source_revision_id IS NOT NULL;
CREATE INDEX se_connector_turns_capture_source ON se_connector_turns (capture_source_id);
DROP TABLE se_capture_binding_v64;

CREATE TABLE se_conversation_heads (
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL CHECK (length(connector_installation_id) > 0),
  native_session_id TEXT NOT NULL CHECK (length(native_session_id) > 0),
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation BETWEEN 0 AND 9007199254740991),
  active_source_id TEXT UNIQUE REFERENCES se_sources (source_id),
  PRIMARY KEY (user_id, agent_registration_id, connector_installation_id, native_session_id)
);
INSERT INTO se_conversation_heads
SELECT user_id, origin_agent_id, connector_installation_id, native_session_id,
       CASE WHEN lifecycle_state = 'ACTIVE' THEN 0 ELSE 1 END,
       CASE WHEN lifecycle_state = 'ACTIVE' THEN source_id ELSE NULL END
FROM se_sources WHERE source_kind = 'AGENT_CONVERSATION' AND origin_agent_id IS NOT NULL
  AND connector_installation_id IS NOT NULL AND native_session_id IS NOT NULL;

-- Keep terminal/purged identities as recorded. Only unfinished work bound to
-- an already deleted Source loses its payload and claim in this transaction.
UPDATE se_connector_inbox
SET status = 'discarded', payload = NULL, claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
    processed_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER), last_error_code = 'DELETED_GENERATION'
WHERE status IN ('accepted','running','retry_wait') AND connector_turn_id IN (
  SELECT turn.connector_turn_id FROM se_connector_turns AS turn
  JOIN se_sources AS source ON source.source_id = turn.capture_source_id WHERE source.lifecycle_state <> 'ACTIVE'
);

-- Old authorization observations were generation zero, including observations
-- whose current conversation head was advanced by the migration above.
ALTER TABLE ar_run_coordination_records ADD COLUMN conversation_capture_generation INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(conversation_capture_generation) = 'integer' AND conversation_capture_generation BETWEEN 0 AND 9007199254740991);
ALTER TABLE ar_context_delivery_results ADD COLUMN conversation_capture_generation INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(conversation_capture_generation) = 'integer' AND conversation_capture_generation BETWEEN 0 AND 9007199254740991);

CREATE TRIGGER se_source_capture_generation_immutable BEFORE UPDATE OF conversation_capture_generation ON se_sources
WHEN NEW.conversation_capture_generation IS NOT OLD.conversation_capture_generation
BEGIN SELECT RAISE(ABORT, 'Source conversation generation is immutable'); END;

CREATE TRIGGER se_conversation_head_source_insert BEFORE INSERT ON se_conversation_heads
WHEN NEW.active_source_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM se_sources AS source WHERE source.source_id = NEW.active_source_id
    AND source.user_id = NEW.user_id AND source.source_kind = 'AGENT_CONVERSATION'
    AND source.origin_agent_id = NEW.agent_registration_id AND source.connector_installation_id = NEW.connector_installation_id
    AND source.native_session_id = NEW.native_session_id AND source.conversation_capture_generation = NEW.generation
    AND source.lifecycle_state = 'ACTIVE'
)
BEGIN SELECT RAISE(ABORT, 'Conversation head requires its active Source'); END;
CREATE TRIGGER se_conversation_head_source_update BEFORE UPDATE OF active_source_id, generation ON se_conversation_heads
WHEN NEW.active_source_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM se_sources AS source WHERE source.source_id = NEW.active_source_id
    AND source.user_id = NEW.user_id AND source.source_kind = 'AGENT_CONVERSATION'
    AND source.origin_agent_id = NEW.agent_registration_id AND source.connector_installation_id = NEW.connector_installation_id
    AND source.native_session_id = NEW.native_session_id AND source.conversation_capture_generation = NEW.generation
    AND source.lifecycle_state = 'ACTIVE'
)
BEGIN SELECT RAISE(ABORT, 'Conversation head requires its active Source'); END;
CREATE TRIGGER se_conversation_head_identity_immutable
BEFORE UPDATE OF user_id, agent_registration_id, connector_installation_id, native_session_id ON se_conversation_heads
WHEN NEW.user_id IS NOT OLD.user_id OR NEW.agent_registration_id IS NOT OLD.agent_registration_id
  OR NEW.connector_installation_id IS NOT OLD.connector_installation_id OR NEW.native_session_id IS NOT OLD.native_session_id
BEGIN SELECT RAISE(ABORT, 'Conversation head identity is immutable'); END;
CREATE TRIGGER se_conversation_head_generation_update BEFORE UPDATE OF generation ON se_conversation_heads
WHEN NEW.generation <> OLD.generation AND (
  OLD.active_source_id IS NULL OR NEW.active_source_id IS NOT NULL OR NEW.generation <> OLD.generation + 1
)
BEGIN SELECT RAISE(ABORT, 'Conversation head advances only when its Source retires'); END;

CREATE TRIGGER se_connector_turn_capture_insert BEFORE INSERT ON se_connector_turns
WHEN NOT EXISTS (
  SELECT 1 FROM se_sources AS source WHERE source.source_id = NEW.capture_source_id
    AND source.source_kind = 'AGENT_CONVERSATION' AND source.origin_agent_id = NEW.agent_registration_id
    AND source.connector_installation_id = NEW.connector_installation_id AND source.native_session_id = NEW.native_session_id
    AND source.lifecycle_state = 'ACTIVE'
) OR EXISTS (
  SELECT 1 FROM se_connector_turns AS family WHERE family.agent_registration_id = NEW.agent_registration_id
    AND family.connector_installation_id = NEW.connector_installation_id AND family.native_session_id = NEW.native_session_id
    AND family.native_turn_id = NEW.native_turn_id AND family.capture_source_id <> NEW.capture_source_id
) OR (NEW.source_revision_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM se_source_revisions WHERE source_revision_id = NEW.source_revision_id AND source_id = NEW.capture_source_id
)) OR (NEW.origin = 'LIVE' AND NEW.event_kind = 'ASSISTANT_STOP_OBSERVED' AND NOT EXISTS (
  SELECT 1 FROM se_connector_turns AS family WHERE family.agent_registration_id = NEW.agent_registration_id
    AND family.connector_installation_id = NEW.connector_installation_id AND family.native_session_id = NEW.native_session_id
    AND family.native_turn_id = NEW.native_turn_id AND family.event_kind = 'USER_PROMPT_SUBMITTED'
    AND family.capture_source_id = NEW.capture_source_id
))
BEGIN SELECT RAISE(ABORT, 'Connector turn requires one exact capture Source and family'); END;
CREATE TRIGGER se_connector_turn_capture_immutable
BEFORE UPDATE OF capture_source_id, agent_registration_id, connector_installation_id, native_session_id, native_turn_id, event_kind
ON se_connector_turns
WHEN NEW.capture_source_id IS NOT OLD.capture_source_id OR NEW.agent_registration_id IS NOT OLD.agent_registration_id
  OR NEW.connector_installation_id IS NOT OLD.connector_installation_id OR NEW.native_session_id IS NOT OLD.native_session_id
  OR NEW.native_turn_id IS NOT OLD.native_turn_id OR NEW.event_kind IS NOT OLD.event_kind
BEGIN SELECT RAISE(ABORT, 'Connector turn capture identity is immutable'); END;
CREATE TRIGGER se_connector_turn_revision_binding BEFORE UPDATE OF source_revision_id ON se_connector_turns
WHEN (OLD.source_revision_id IS NOT NULL AND NEW.source_revision_id IS NOT OLD.source_revision_id)
  OR (NEW.source_revision_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM se_source_revisions WHERE source_revision_id = NEW.source_revision_id AND source_id = NEW.capture_source_id
  ))
BEGIN SELECT RAISE(ABORT, 'Connector turn revision must retain its accepted Source'); END;

UPDATE sl_schema_metadata SET schema_version = 64 WHERE metadata_id = 1 AND schema_version = 63;
