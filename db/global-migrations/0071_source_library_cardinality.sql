-- Preserve exact Sources counts without scanning wide ordering/filter indexes.
-- SQLite maintains one constant key per projection row in the original write transaction.
CREATE INDEX app_source_library_exact_cardinality ON app_source_library_rows (1);

UPDATE sl_schema_metadata SET schema_version = 71 WHERE metadata_id = 1 AND schema_version = 70;
