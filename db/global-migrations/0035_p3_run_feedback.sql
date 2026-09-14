-- P3-03: one explicit local grant and one SourceEvidence body per Run feedback.
ALTER TABLE dl_data_use_generations RENAME TO dl_data_use_generations_v34;
CREATE TABLE dl_data_use_generations (
  use_kind TEXT PRIMARY KEY CHECK (
    use_kind IN (
      'NEW_CONVERSATION_CAPTURE', 'CONVERSATION_HISTORY_READ',
      'NEW_FILE_IMPORT', 'MODEL_PROCESSING', 'CONTEXT_DELIVERY', 'DIRECTORY_SYNC',
      'USER_COMMAND_CAPTURE'
    )
  ),
  current_generation INTEGER NOT NULL CHECK (current_generation >= 0),
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
SELECT use_kind, current_generation, updated_at_ms FROM dl_data_use_generations_v34;
INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
VALUES ('USER_COMMAND_CAPTURE', 0, 0);

ALTER TABLE dl_data_use_grants RENAME TO dl_data_use_grants_v34;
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
SELECT permission_id, use_kind, user_id, scope_json,
       state, generation, retention_policy, created_at_ms, updated_at_ms
FROM dl_data_use_grants_v34;
DROP TABLE dl_data_use_grants_v34;
DROP TABLE dl_data_use_generations_v34;
CREATE INDEX dl_data_use_grants_matching ON dl_data_use_grants (use_kind, state, user_id);

ALTER TABLE ar_run_fact_links RENAME TO ar_run_fact_links_v34;

CREATE TABLE ar_run_fact_links (
  link_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ar_run_coordination_records (run_id) ON DELETE CASCADE,
  exposure_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('SOURCE_TURN', 'SOURCE_RESULT', 'CONTEXT_COGNITION', 'USER_FEEDBACK')),
  source_id TEXT,
  source_revision_id TEXT,
  evidence_span_id TEXT,
  native_session_id TEXT,
  native_turn_id TEXT,
  cognition_id TEXT,
  cognitive_revision_id TEXT,
  ordinal INTEGER CHECK (ordinal IS NULL OR ordinal BETWEEN 0 AND 19),
  command_id TEXT UNIQUE,
  created_at_ms INTEGER NOT NULL,
  CHECK ((kind IN ('SOURCE_TURN', 'SOURCE_RESULT')
          AND exposure_id IS NULL AND command_id IS NULL
          AND source_id IS NOT NULL AND source_revision_id IS NOT NULL AND evidence_span_id IS NOT NULL
          AND native_session_id IS NOT NULL AND native_turn_id IS NOT NULL
          AND cognition_id IS NULL AND cognitive_revision_id IS NULL AND ordinal IS NULL)
      OR (kind = 'CONTEXT_COGNITION'
          AND exposure_id IS NOT NULL AND command_id IS NULL
          AND source_id IS NULL AND source_revision_id IS NULL AND evidence_span_id IS NULL
          AND native_session_id IS NULL AND native_turn_id IS NULL
          AND cognition_id IS NOT NULL AND cognitive_revision_id IS NOT NULL AND ordinal IS NOT NULL)
      OR (kind = 'USER_FEEDBACK'
          AND command_id IS NOT NULL
          AND source_id IS NOT NULL AND source_revision_id IS NOT NULL AND evidence_span_id IS NOT NULL
          AND native_session_id IS NULL AND native_turn_id IS NULL
          AND cognition_id IS NULL AND cognitive_revision_id IS NULL AND ordinal IS NULL)),
  UNIQUE (exposure_id, ordinal)
);

INSERT INTO ar_run_fact_links (
  link_id, run_id, exposure_id, kind, source_id, source_revision_id, evidence_span_id,
  native_session_id, native_turn_id, cognition_id, cognitive_revision_id, ordinal,
  command_id, created_at_ms
)
SELECT link_id, run_id, exposure_id, kind, source_id, source_revision_id, evidence_span_id,
       native_session_id, native_turn_id, cognition_id, cognitive_revision_id, ordinal,
       NULL, created_at_ms
FROM ar_run_fact_links_v34;

DROP TABLE ar_run_fact_links_v34;

CREATE INDEX ar_run_fact_links_run_created_idx
  ON ar_run_fact_links (run_id, created_at_ms, link_id);
CREATE INDEX ar_run_feedback_source_idx
  ON ar_run_fact_links (source_id, run_id) WHERE kind = 'USER_FEEDBACK';

UPDATE sl_schema_metadata
SET schema_version = 35
WHERE metadata_id = 1 AND schema_version = 34;
