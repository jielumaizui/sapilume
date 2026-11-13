-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- Preserve accepted singleton identities and add exact native message provenance.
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
  first_live_observation_seq INTEGER
  CHECK (first_live_observation_seq IS NULL OR (
    typeof(first_live_observation_seq) = 'integer' AND first_live_observation_seq BETWEEN 1 AND 9007199254740991
    AND origin = 'HISTORY_BACKFILL' AND live_observed_at_ms IS NOT NULL
  )),
  first_live_observation_has_gap INTEGER
  CHECK ((first_live_observation_seq IS NULL AND first_live_observation_has_gap IS NULL)
    OR (first_live_observation_seq IS NOT NULL AND first_live_observation_has_gap IS NOT NULL
      AND first_live_observation_has_gap IN (0, 1))),
  live_order_unknown_before_seq INTEGER
  CHECK (live_order_unknown_before_seq IS NULL OR (
    typeof(live_order_unknown_before_seq) = 'integer' AND live_order_unknown_before_seq >= MAX(0, acceptance_seq)
    AND ((origin = 'LIVE' AND acceptance_order_known = 0)
      OR (origin = 'HISTORY_BACKFILL' AND live_observed_at_ms IS NOT NULL AND first_live_observation_seq IS NULL))
  )),
  hook_target_cut_json TEXT
  CHECK (hook_target_cut_json IS NULL OR (
    typeof(hook_target_cut_json) = 'text' AND json_valid(hook_target_cut_json)
    AND origin = 'LIVE' AND event_kind = 'USER_PROMPT_SUBMITTED' AND acceptance_order_known = 1
  )),
  native_event_key TEXT NOT NULL DEFAULT '',
  native_event_json TEXT CHECK (native_event_json IS NULL OR json_valid(native_event_json)),
  CHECK ((acceptance_order_known = 1 AND acceptance_seq BETWEEN 1 AND 9007199254740991)
      OR (acceptance_order_known = 0 AND acceptance_seq < 0)),
  CHECK ((native_event_key = '' AND native_event_json IS NULL) OR
    (native_event_key <> '' AND native_event_json IS NOT NULL AND event_kind = 'ASSISTANT_STOP_OBSERVED'
      AND native_event_key = json_array(json_extract(native_event_json, '$.sessionId'), json_extract(native_event_json, '$.turnId'), json_extract(native_event_json, '$.messageId')))),
  UNIQUE (agent_registration_id, connector_installation_id, native_session_id, native_turn_id, event_kind, native_event_key)
);
INSERT INTO se_connector_turns_next (acceptance_seq, acceptance_order_known, connector_turn_id, agent_registration_id, connector_installation_id, native_session_id, native_turn_id, event_kind, agent_session_generation_observed, permission_generation_observed, deletion_generation_observed, stop_cycle, payload_sha256, cwd_hint, stop_hook_active, occurred_at_ms, captured_at_ms, capture_source_id, source_revision_id, accepted_at_ms, committed_at_ms, origin, native_cursor, continuity_gap_code, continuity_gap_after_cursor, history_range_id, history_range_fidelity, live_observed_at_ms, first_live_observation_seq, first_live_observation_has_gap, live_order_unknown_before_seq, hook_target_cut_json)
SELECT acceptance_seq, acceptance_order_known, connector_turn_id, agent_registration_id, connector_installation_id, native_session_id, native_turn_id, event_kind, agent_session_generation_observed, permission_generation_observed, deletion_generation_observed, stop_cycle, payload_sha256, cwd_hint, stop_hook_active, occurred_at_ms, captured_at_ms, capture_source_id, source_revision_id, accepted_at_ms, committed_at_ms, origin, native_cursor, continuity_gap_code, continuity_gap_after_cursor, history_range_id, history_range_fidelity, live_observed_at_ms, first_live_observation_seq, first_live_observation_has_gap, live_order_unknown_before_seq, hook_target_cut_json FROM se_connector_turns;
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
CREATE UNIQUE INDEX se_connector_turns_capture_source ON se_connector_turns (
  capture_source_id,
  CASE WHEN origin = 'LIVE' THEN CASE WHEN acceptance_order_known = 1 THEN acceptance_seq END ELSE first_live_observation_seq END
);
CREATE UNIQUE INDEX se_connector_turns_live_observation ON se_connector_turns (first_live_observation_seq)
  WHERE first_live_observation_seq IS NOT NULL;
CREATE INDEX se_connector_turns_unknown_live_order ON se_connector_turns (capture_source_id, live_order_unknown_before_seq)
  WHERE (origin = 'LIVE' AND acceptance_order_known = 0)
    OR (origin = 'HISTORY_BACKFILL' AND live_observed_at_ms IS NOT NULL AND first_live_observation_seq IS NULL);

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

CREATE TRIGGER se_connector_native_event_immutable BEFORE UPDATE OF native_event_key, native_event_json ON se_connector_turns
WHEN NEW.native_event_key IS NOT OLD.native_event_key OR NEW.native_event_json IS NOT OLD.native_event_json
BEGIN SELECT RAISE(ABORT, 'Native event identity is immutable'); END;
UPDATE sl_schema_metadata SET schema_version = 72 WHERE metadata_id = 1 AND schema_version = 71;
