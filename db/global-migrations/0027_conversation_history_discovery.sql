-- P2-05A Codex history discovery: reading native conversation history is an
-- independent, Agent-scoped data use. Discovery is restartable by generation;
-- ranges are immutable native facts and each rescan must re-observe every
-- existing range before the stream can return to COMPLETED.

ALTER TABLE dl_data_use_generations RENAME TO dl_data_use_generations_v5;
CREATE TABLE dl_data_use_generations (
  use_kind TEXT PRIMARY KEY CHECK (
    use_kind IN (
      'NEW_CONVERSATION_CAPTURE', 'CONVERSATION_HISTORY_READ',
      'NEW_FILE_IMPORT', 'MODEL_PROCESSING', 'CONTEXT_DELIVERY', 'DIRECTORY_SYNC'
    )
  ),
  current_generation INTEGER NOT NULL CHECK (current_generation >= 0),
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
SELECT use_kind, current_generation, updated_at_ms
FROM dl_data_use_generations_v5;
INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
VALUES ('CONVERSATION_HISTORY_READ', 0, 0);

ALTER TABLE dl_data_use_grants RENAME TO dl_data_use_grants_v10;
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
  permission_id, use_kind, user_id, scope_json,
  state, generation, retention_policy, created_at_ms, updated_at_ms
FROM dl_data_use_grants_v10;
DROP TABLE dl_data_use_grants_v10;
DROP TABLE dl_data_use_generations_v5;
CREATE INDEX dl_data_use_grants_matching
  ON dl_data_use_grants (use_kind, state, user_id);

ALTER TABLE se_conversation_history_streams
  ADD COLUMN discovery_generation INTEGER NOT NULL DEFAULT 1
  CHECK (discovery_generation >= 1);
ALTER TABLE se_conversation_history_ranges
  ADD COLUMN last_observed_generation INTEGER NOT NULL DEFAULT 1
  CHECK (last_observed_generation >= 1);
ALTER TABLE se_conversation_history_ranges
  ADD COLUMN content_sha256 TEXT
  CHECK (content_sha256 IS NULL OR (
    length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'
  ));
ALTER TABLE se_conversation_history_ranges
  ADD COLUMN content_byte_length INTEGER NOT NULL DEFAULT 0
  CHECK (content_byte_length >= 0 AND content_byte_length <= 67108864);
ALTER TABLE se_history_import_operations
  ADD COLUMN authorization_generation INTEGER NOT NULL DEFAULT 0
  CHECK (authorization_generation >= 0);

-- The first real catalog now owns the canonical TUI surface identity. Old
-- P2-01D synthetic rows are forced through a fresh reader cut so content
-- hashes and bytes are populated before any import can start.
UPDATE se_conversation_history_streams
SET surface_id = 'tui'
WHERE surface_id = 'native-tui'
  AND agent_registration_id IN (
    SELECT agent_registration_id FROM uc_agent_registrations WHERE agent_type = 'codex'
  );
UPDATE se_conversation_history_streams
SET state = 'ACTIVE', cursor_json = NULL,
    discovery_generation = discovery_generation + 1;
CREATE INDEX se_conversation_history_ranges_observation
  ON se_conversation_history_ranges (history_stream_id, last_observed_generation);

UPDATE sl_schema_metadata
SET schema_version = 27
WHERE metadata_id = 1 AND schema_version = 26;
