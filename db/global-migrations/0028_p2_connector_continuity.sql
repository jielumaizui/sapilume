-- P2-05B: a live connector event's native continuity claim belongs beside the
-- same SourceEvidence turn identity as its payload. It is not a projection or
-- a replacement event owner, and the nullable columns preserve every pre-v14
-- row without fabricating a cursor.
ALTER TABLE se_connector_turns
  ADD COLUMN native_cursor TEXT CHECK (native_cursor IS NULL OR (length(native_cursor) BETWEEN 1 AND 4096));
ALTER TABLE se_connector_turns
  ADD COLUMN continuity_gap_code TEXT CHECK (continuity_gap_code IS NULL OR (length(continuity_gap_code) BETWEEN 1 AND 4096));
ALTER TABLE se_connector_turns
  ADD COLUMN continuity_gap_after_cursor TEXT CHECK (continuity_gap_after_cursor IS NULL OR (length(continuity_gap_after_cursor) BETWEEN 1 AND 4096));

UPDATE sl_schema_metadata
SET schema_version = 28
WHERE metadata_id = 1 AND schema_version = 27;
