-- P2-04C: Context freezes exact SourceEvidence identities and coordinates for
-- each included Cognition. Quotes remain solely in SourceEvidence content.

ALTER TABLE ct_context_pack_items
ADD COLUMN evidence_state TEXT NOT NULL DEFAULT 'UNAVAILABLE_HISTORICAL'
CHECK (evidence_state IN ('PACKAGED', 'UNAVAILABLE_HISTORICAL'));

CREATE TABLE ct_context_pack_evidence_spans (
  pack_id TEXT NOT NULL,
  item_ordinal INTEGER NOT NULL CHECK (item_ordinal >= 0),
  evidence_ordinal INTEGER NOT NULL CHECK (evidence_ordinal BETWEEN 0 AND 99),
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id),
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  revision_seq INTEGER NOT NULL CHECK (revision_seq >= 1),
  fragment_ordinal INTEGER NOT NULL CHECK (fragment_ordinal >= 0),
  evidence_role TEXT NOT NULL CHECK (
    evidence_role IN ('USER', 'AGENT_GENERATED', 'DOCUMENT', 'OBSERVATION', 'COMMAND')
  ),
  link_role TEXT NOT NULL CHECK (link_role IN ('BASIS', 'COMMENT', 'CONTEXT', 'RELATION')),
  link_ordinal INTEGER NOT NULL CHECK (link_ordinal >= 0),
  start_utf8_byte INTEGER NOT NULL CHECK (start_utf8_byte >= 0),
  end_utf8_byte INTEGER NOT NULL CHECK (end_utf8_byte > start_utf8_byte),
  quote_sha256 TEXT NOT NULL CHECK (
    length(quote_sha256) = 64 AND quote_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  line_start INTEGER CHECK (line_start IS NULL OR line_start >= 1),
  line_end INTEGER CHECK (line_end IS NULL OR line_end >= line_start),
  PRIMARY KEY (pack_id, item_ordinal, evidence_ordinal),
  UNIQUE (pack_id, item_ordinal, evidence_span_id, link_role),
  FOREIGN KEY (pack_id, item_ordinal)
    REFERENCES ct_context_pack_items (pack_id, ordinal) ON DELETE CASCADE
);

CREATE INDEX ct_context_pack_evidence_spans_source
  ON ct_context_pack_evidence_spans (source_id, pack_id);

CREATE TRIGGER ct_context_pack_items_live_evidence
BEFORE INSERT ON ct_context_pack_items
WHEN NEW.evidence_state <> 'PACKAGED'
BEGIN
  SELECT RAISE(ABORT, 'new Context items require exact EvidenceSpan packaging');
END;

CREATE TRIGGER ct_context_pack_evidence_spans_exact_insert
BEFORE INSERT ON ct_context_pack_evidence_spans
WHEN NOT EXISTS (
  SELECT 1
  FROM ct_context_pack_items AS item
  JOIN cg_revision_evidence AS link
    ON link.cognitive_revision_id = item.cognitive_revision_id
   AND link.evidence_span_id = NEW.evidence_span_id
   AND link.source_revision_id = NEW.source_revision_id
   AND link.link_role = NEW.link_role
   AND link.ordinal = NEW.link_ordinal
  JOIN se_evidence_spans AS span
    ON span.evidence_span_id = link.evidence_span_id
   AND span.start_utf8_byte = NEW.start_utf8_byte
   AND span.end_utf8_byte = NEW.end_utf8_byte
   AND span.quote_sha256 = NEW.quote_sha256
   AND span.line_start IS NEW.line_start
   AND span.line_end IS NEW.line_end
  JOIN se_evidence AS evidence
    ON evidence.evidence_id = span.evidence_id
   AND evidence.fragment_ordinal = NEW.fragment_ordinal
   AND evidence.role = NEW.evidence_role
  JOIN se_source_revisions AS revision
    ON revision.source_revision_id = link.source_revision_id
   AND revision.source_id = NEW.source_id
   AND revision.revision_seq = NEW.revision_seq
  WHERE item.pack_id = NEW.pack_id AND item.ordinal = NEW.item_ordinal
    AND item.evidence_state = 'PACKAGED'
)
BEGIN
  SELECT RAISE(ABORT, 'Context evidence receipt does not match canonical owners');
END;

CREATE TRIGGER ct_context_pack_evidence_spans_immutable
BEFORE UPDATE ON ct_context_pack_evidence_spans
BEGIN
  SELECT RAISE(ABORT, 'Context evidence receipt is immutable');
END;

CREATE TRIGGER ct_context_pack_items_evidence_state_immutable
BEFORE UPDATE OF evidence_state ON ct_context_pack_items
BEGIN
  SELECT RAISE(ABORT, 'Context evidence state is immutable');
END;

UPDATE sl_schema_metadata
SET schema_version = 25
WHERE metadata_id = 1 AND schema_version = 24;
