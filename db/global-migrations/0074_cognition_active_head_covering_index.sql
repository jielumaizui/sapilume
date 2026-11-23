-- Cover the complete ordered head scan without fetching each Cognition row.
-- Canonical head identity, owner watermark and digest encoding are unchanged.
CREATE INDEX cg_cognitions_active_heads
  ON cg_cognitions (cognition_id, current_revision_id)
  WHERE lifecycle_state = 'ACTIVE' AND current_revision_id IS NOT NULL;

UPDATE sl_schema_metadata SET schema_version = 74 WHERE metadata_id = 1 AND schema_version = 73;
