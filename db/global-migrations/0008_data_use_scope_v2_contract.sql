ALTER TABLE dl_data_use_grants RENAME TO dl_data_use_grants_v1;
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
  json_object(
    'agent', json(CASE WHEN grant_row.agent_registration_id IS NULL
      THEN json_object('mode', 'ANY')
      ELSE json_object('mode', 'EXACT', 'value', grant_row.agent_registration_id) END),
    'source', json(CASE WHEN grant_row.source_id IS NULL
      THEN json_object('mode', 'ANY')
      ELSE json_object('mode', 'EXACT', 'value', grant_row.source_id) END),
    'operation', json(CASE WHEN grant_row.operation_id IS NULL
      THEN json_object('mode', 'ANY')
      ELSE json_object('mode', 'EXACT', 'value', grant_row.operation_id) END),
    'processingLocation', json(CASE WHEN grant_row.processing_location IS NULL
      THEN json_object('mode', 'ANY')
      ELSE json_object('mode', 'EXACT', 'value', grant_row.processing_location) END),
    'provider', json(CASE WHEN grant_row.provider_id IS NULL
      THEN json_object('mode', 'ANY')
      ELSE json_object('mode', 'EXACT', 'value', grant_row.provider_id) END),
    'profileGeneration', json(CASE WHEN grant_row.profile_generation IS NULL
      THEN json_object('mode', 'ANY')
      ELSE json_object('mode', 'EXACT', 'value', grant_row.profile_generation) END)
  ),
  grant_row.state,
  grant_row.generation,
  grant_row.retention_policy,
  grant_row.created_at_ms,
  grant_row.updated_at_ms
FROM dl_data_use_grants_v1 AS grant_row;
DROP TABLE dl_data_use_grants_v1;
CREATE INDEX dl_data_use_grants_matching
  ON dl_data_use_grants (use_kind, state, user_id);

UPDATE sl_schema_metadata
SET schema_version = 8
WHERE metadata_id = 1 AND schema_version = 7;
