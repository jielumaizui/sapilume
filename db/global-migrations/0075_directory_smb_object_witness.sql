ALTER TABLE se_directory_entries ADD COLUMN smb_object_witness TEXT;
ALTER TABLE se_directory_bindings ADD COLUMN smb_root_identity TEXT;

UPDATE sl_schema_metadata SET schema_version = 75 WHERE metadata_id = 1 AND schema_version = 74;
