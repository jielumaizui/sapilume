-- The watermark reader asks only for unfinished receipts. Completed receipts
-- remain in the canonical table and retain their original uniqueness checks;
-- they no longer occupy or rewrite this lookup index. Failed, leased and
-- future scheduled receipts continue to fence the applied watermark.
DROP INDEX app_projection_work_watermark;
CREATE INDEX app_projection_work_watermark
  ON app_projection_work_receipts (projection_kind, owner_watermark DESC)
  WHERE status <> 'done';

UPDATE sl_schema_metadata SET schema_version = 73 WHERE metadata_id = 1 AND schema_version = 72;
