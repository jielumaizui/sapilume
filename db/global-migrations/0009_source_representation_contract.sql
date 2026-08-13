CREATE TABLE se_source_representations (
  representation_id TEXT PRIMARY KEY,
  source_revision_id TEXT NOT NULL UNIQUE REFERENCES se_source_revisions,
  parser_id TEXT NOT NULL,
  parser_version INTEGER NOT NULL CHECK (parser_version >= 1),
  input_byte_length INTEGER NOT NULL CHECK (input_byte_length >= 0),
  input_sha256 TEXT NOT NULL CHECK (length(input_sha256) = 64),
  output_content_object_id TEXT NOT NULL REFERENCES se_content_objects,
  output_sha256 TEXT NOT NULL CHECK (length(output_sha256) = 64),
  warnings_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

-- Every FILE_IMPORTED revision is born through the import commit, which writes
-- its se_import_receipts row in the same transaction, so the receipt join is
-- 1:1. A missing receipt surfaces as a NOT NULL violation below rather than a
-- silent fallback. The only P1 transform is the 3-byte UTF-8 BOM strip, so the
-- original byte length is the canonical length plus three exactly when the
-- receipt's original hash differs from the canonical hash. Content removal
-- erases the receipt hashes; for those revisions the canonical content object
-- hash and length are the best remaining input facts and no warning survives.
INSERT INTO se_source_representations (
  representation_id, source_revision_id, parser_id, parser_version,
  input_byte_length, input_sha256, output_content_object_id, output_sha256,
  warnings_json, created_at_ms
)
SELECT
  'backfill:' || revision.source_revision_id,
  revision.source_revision_id,
  'text',
  1,
  content.byte_length + CASE
    WHEN receipt.original_sha256 IS NOT NULL
     AND receipt.original_sha256 <> receipt.canonical_sha256 THEN 3
    ELSE 0
  END,
  CASE
    WHEN receipt.source_deleted_at_ms IS NULL THEN receipt.original_sha256
    ELSE content.sha256
  END,
  revision.content_id,
  content.sha256,
  CASE
    WHEN receipt.original_sha256 IS NOT NULL
     AND receipt.original_sha256 <> receipt.canonical_sha256 THEN '["UTF8_BOM_STRIPPED"]'
    ELSE '[]'
  END,
  revision.committed_at_ms
FROM se_source_revisions AS revision
JOIN se_content_objects AS content ON content.content_id = revision.content_id
LEFT JOIN se_import_receipts AS receipt
  ON receipt.source_revision_id = revision.source_revision_id
WHERE revision.revision_kind = 'FILE_IMPORTED';

UPDATE sl_schema_metadata
SET schema_version = 9
WHERE metadata_id = 1 AND schema_version = 8;
