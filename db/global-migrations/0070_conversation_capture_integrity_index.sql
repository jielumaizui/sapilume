-- DS-01: preserve ordered native-origin validation without visiting unrelated Source kinds.
CREATE INDEX se_sources_native_capture_origin ON se_sources (source_id COLLATE BINARY)
WHERE source_kind = 'AGENT_CONVERSATION' AND origin_agent_id IS NOT NULL
  AND connector_installation_id IS NOT NULL AND native_session_id IS NOT NULL;

UPDATE sl_schema_metadata SET schema_version = 70 WHERE metadata_id = 1 AND schema_version = 69;
