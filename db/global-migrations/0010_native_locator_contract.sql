-- Native locator contract (P2-01B): parsed office/pdf/html imports keep one
-- format-native locator per EvidenceSpan, keyed 1:1 by span. A present row is
-- the only signal that a locator exists; the JSON payload carries the format
-- discriminator and the coordinates (PDF page, DOCX paragraph, XLSX
-- sheet/cell, PPTX slide/shape, HTML element path). Locators are coordinates
-- only — they never contain canonical text, so content removal does not touch
-- them, exactly like the span rows they annotate.
CREATE TABLE se_span_native_locators (
  evidence_span_id TEXT NOT NULL PRIMARY KEY REFERENCES se_evidence_spans,
  locator_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

UPDATE sl_schema_metadata
SET schema_version = 10
WHERE metadata_id = 1 AND schema_version = 9;
