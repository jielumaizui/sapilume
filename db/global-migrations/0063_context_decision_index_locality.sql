-- Context consumers bind a pack and cognition together. Keep each pack's
-- decision lookup writes in one index range instead of scattering WAL pages.
CREATE INDEX ct_context_decisions_pack_cognition
  ON ct_context_decisions (pack_id, cognition_id);
DROP INDEX ct_context_decisions_cognition;
UPDATE sl_schema_metadata SET schema_version = 63 WHERE metadata_id = 1;
