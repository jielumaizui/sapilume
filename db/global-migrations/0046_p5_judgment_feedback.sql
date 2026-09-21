-- P5-04: SourceEvidence retains feedback origin; Cognition owns typed attribution, never the USER body or objective outcome.
-- A feedback Source survives Run deletion, so its episode origin cannot depend on a live Run link.
ALTER TABLE se_user_command_receipts ADD COLUMN origin_run_id TEXT
  CHECK (origin_run_id IS NULL OR typed_kind IN ('PLAIN', 'TASK_OUTCOME_V1'));
UPDATE se_user_command_receipts AS receipt
SET origin_run_id = (
  SELECT CASE WHEN COUNT(DISTINCT link.run_id) = 1 THEN MIN(link.run_id) ELSE NULL END
  FROM ar_run_fact_links AS link
  WHERE link.kind = 'USER_FEEDBACK'
    AND link.source_id = receipt.source_id
    AND link.source_revision_id = receipt.source_revision_id
)
WHERE receipt.typed_kind IN ('PLAIN', 'TASK_OUTCOME_V1');

CREATE TABLE cg_user_reference_facts (
  reference_id TEXT PRIMARY KEY,
  user_evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id) ON DELETE CASCADE,
  target_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  presentation_pack_id TEXT,
  explicitness TEXT NOT NULL CHECK (explicitness IN ('DIRECT', 'REFERENTIAL')),
  interpretation_version TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  CHECK (explicitness <> 'REFERENTIAL' OR presentation_pack_id IS NOT NULL)
);
CREATE UNIQUE INDEX cg_user_reference_identity ON cg_user_reference_facts (
  user_evidence_span_id, target_revision_id, COALESCE(presentation_pack_id, ''), interpretation_version
);
CREATE INDEX cg_user_reference_target ON cg_user_reference_facts (target_revision_id, created_at_ms);
CREATE TRIGGER cg_user_reference_immutable BEFORE UPDATE ON cg_user_reference_facts
BEGIN SELECT RAISE(ABORT, 'User reference fact is immutable'); END;

CREATE TABLE cg_judgment_signals (
  signal_id TEXT PRIMARY KEY,
  user_evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id) ON DELETE CASCADE,
  target_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  reference_id TEXT NOT NULL REFERENCES cg_user_reference_facts (reference_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN (
    'AFFIRMS_STANDARD', 'REJECTS_STANDARD', 'NARROWS_APPLICABILITY',
    'PROVIDES_COUNTEREXAMPLE', 'REPORTS_USEFUL', 'REPORTS_NOT_RELEVANT',
    'REPORTS_TOO_FREQUENT', 'REQUESTS_MORE_EVIDENCE'
  )),
  interpretation_version TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (user_evidence_span_id, target_revision_id, kind, interpretation_version)
);
CREATE INDEX cg_judgment_signal_target ON cg_judgment_signals (target_revision_id, created_at_ms);
CREATE TRIGGER cg_judgment_signal_immutable BEFORE UPDATE ON cg_judgment_signals
BEGIN SELECT RAISE(ABORT, 'Judgment signal is immutable'); END;

UPDATE sl_schema_metadata SET schema_version = 46
WHERE metadata_id = 1 AND schema_version = 45;
