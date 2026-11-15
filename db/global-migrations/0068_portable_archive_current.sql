-- The original operation row remains the only archive receipt owner.
CREATE INDEX dl_portable_archive_operations_current
  ON dl_portable_archive_operations (user_id, created_at_ms DESC, operation_id DESC);

UPDATE sl_schema_metadata SET schema_version = 68 WHERE metadata_id = 1 AND schema_version = 67;
