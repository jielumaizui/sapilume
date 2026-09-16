-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P4-01: fixed Context lifetime, bounded selection metadata, and one feedback
-- command that may link several Runs without copying its Source body.
PRAGMA legacy_alter_table = ON;

ALTER TABLE ct_context_packs ADD COLUMN expires_at_ms INTEGER;
UPDATE ct_context_packs
SET expires_at_ms = created_at_ms + 86400000 * (
  SELECT CASE
    WHEN json_valid(value_json) AND json_type(value_json) = 'integer'
      AND CAST(value_json AS INTEGER) BETWEEN 1 AND 30
      THEN CAST(value_json AS INTEGER)
    ELSE 30
  END
  FROM app_configuration_values
  WHERE key = 'context.pack_receipt_retention_days'
)
WHERE EXISTS (
  SELECT 1 FROM app_configuration_values
  WHERE key = 'context.pack_receipt_retention_days'
);
UPDATE ct_context_packs
SET expires_at_ms = created_at_ms + 30 * 86400000
WHERE expires_at_ms IS NULL;
CREATE INDEX ct_context_packs_expiry ON ct_context_packs (expires_at_ms, pack_id);
CREATE TRIGGER ct_context_packs_fixed_expiry
BEFORE INSERT ON ct_context_packs
WHEN NEW.expires_at_ms IS NULL OR NEW.expires_at_ms <= NEW.created_at_ms
BEGIN SELECT RAISE(ABORT, 'Context Pack requires a fixed expiry'); END;

CREATE TABLE ct_context_selection_frames (
  pack_id TEXT PRIMARY KEY REFERENCES ct_context_packs (pack_id) ON DELETE CASCADE,
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json) AND length(CAST(metadata_json AS BLOB)) <= 32768),
  query_binding_json TEXT NOT NULL CHECK (json_valid(query_binding_json)),
  expires_at_ms INTEGER NOT NULL
);

ALTER TABLE ct_work_receipts ADD COLUMN claim_token TEXT;
ALTER TABLE ct_work_receipts ADD COLUMN lease_until_ms INTEGER;
ALTER TABLE ct_work_receipts ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX ct_pack_expiry_due ON ct_work_receipts (receipt_kind, state, due_at_ms, receipt_id);
INSERT OR IGNORE INTO ct_work_receipts (
  receipt_id, receipt_kind, pack_id, state, due_at_ms, created_at_ms
)
SELECT 'pack-expiry:' || pack_id, 'PACK_EXPIRY', pack_id, 'pending', expires_at_ms, created_at_ms
FROM ct_context_packs;

ALTER TABLE ar_run_fact_links RENAME TO ar_run_fact_links_v36;
CREATE TABLE ar_run_fact_links (
  link_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ar_run_coordination_records (run_id) ON DELETE CASCADE,
  exposure_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('SOURCE_TURN', 'SOURCE_RESULT', 'CONTEXT_COGNITION', 'USER_FEEDBACK')),
  source_id TEXT,
  source_revision_id TEXT,
  evidence_span_id TEXT,
  native_session_id TEXT,
  native_turn_id TEXT,
  cognition_id TEXT,
  cognitive_revision_id TEXT,
  ordinal INTEGER CHECK (ordinal IS NULL OR ordinal BETWEEN 0 AND 19),
  command_id TEXT,
  created_at_ms INTEGER NOT NULL,
  CHECK ((kind IN ('SOURCE_TURN', 'SOURCE_RESULT')
          AND exposure_id IS NULL AND command_id IS NULL
          AND source_id IS NOT NULL AND source_revision_id IS NOT NULL AND evidence_span_id IS NOT NULL
          AND native_session_id IS NOT NULL AND native_turn_id IS NOT NULL
          AND cognition_id IS NULL AND cognitive_revision_id IS NULL AND ordinal IS NULL)
      OR (kind = 'CONTEXT_COGNITION'
          AND exposure_id IS NOT NULL AND command_id IS NULL
          AND source_id IS NULL AND source_revision_id IS NULL AND evidence_span_id IS NULL
          AND native_session_id IS NULL AND native_turn_id IS NULL
          AND cognition_id IS NOT NULL AND cognitive_revision_id IS NOT NULL AND ordinal IS NOT NULL)
      OR (kind = 'USER_FEEDBACK'
          AND command_id IS NOT NULL
          AND source_id IS NOT NULL AND source_revision_id IS NOT NULL AND evidence_span_id IS NOT NULL
          AND native_session_id IS NULL AND native_turn_id IS NULL
          AND cognition_id IS NULL AND cognitive_revision_id IS NULL AND ordinal IS NULL)),
  UNIQUE (exposure_id, ordinal)
);
INSERT INTO ar_run_fact_links (
  link_id, run_id, exposure_id, kind, source_id, source_revision_id,
  evidence_span_id, native_session_id, native_turn_id, cognition_id,
  cognitive_revision_id, ordinal, command_id, created_at_ms
)
SELECT link_id, run_id, exposure_id, kind, source_id, source_revision_id,
       evidence_span_id, native_session_id, native_turn_id, cognition_id,
       cognitive_revision_id, ordinal, command_id, created_at_ms
FROM ar_run_fact_links_v36;
DROP TABLE ar_run_fact_links_v36;
CREATE INDEX ar_run_fact_links_run_created_idx
  ON ar_run_fact_links (run_id, created_at_ms, link_id);
CREATE INDEX ar_run_feedback_source_idx
  ON ar_run_fact_links (source_id, run_id) WHERE kind = 'USER_FEEDBACK';
CREATE UNIQUE INDEX ar_run_feedback_command_run_unique
  ON ar_run_fact_links (command_id, run_id) WHERE kind = 'USER_FEEDBACK';

CREATE TABLE se_user_command_receipts (
  accepted_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL UNIQUE,
  feedback_id TEXT,
  typed_kind TEXT NOT NULL CHECK (typed_kind IN ('PLAIN', 'TASK_OUTCOME_V1')),
  source_id TEXT NOT NULL REFERENCES se_sources (source_id) ON DELETE CASCADE,
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id) ON DELETE CASCADE,
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id) ON DELETE CASCADE,
  command_fingerprint TEXT,
  created_at_ms INTEGER NOT NULL
);
INSERT INTO se_user_command_receipts (
  command_id, feedback_id, typed_kind, source_id, source_revision_id,
  evidence_span_id, command_fingerprint, created_at_ms
)
SELECT link.command_id, NULL, 'PLAIN', link.source_id, link.source_revision_id,
       link.evidence_span_id, NULL, link.created_at_ms
FROM ar_run_fact_links AS link
JOIN se_sources AS source ON source.source_id = link.source_id
JOIN se_source_revisions AS revision ON revision.source_revision_id = link.source_revision_id
JOIN se_evidence_spans AS span ON span.evidence_span_id = link.evidence_span_id
WHERE link.kind = 'USER_FEEDBACK';
CREATE INDEX se_user_command_receipts_source ON se_user_command_receipts (source_id, accepted_seq);

UPDATE sl_schema_metadata SET schema_version = 37
WHERE metadata_id = 1 AND schema_version = 36;
