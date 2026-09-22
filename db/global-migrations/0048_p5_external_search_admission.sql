-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P5-06A: exact non-model search/fetch grants and local admission owners.
PRAGMA legacy_alter_table = ON;
ALTER TABLE dl_data_use_generations RENAME TO dl_data_use_generations_v47;
CREATE TABLE dl_data_use_generations (
  use_kind TEXT PRIMARY KEY CHECK (use_kind IN (
    'NEW_CONVERSATION_CAPTURE', 'CONVERSATION_HISTORY_READ', 'NEW_FILE_IMPORT',
    'MODEL_PROCESSING', 'CONTEXT_DELIVERY', 'DIRECTORY_SYNC',
    'USER_COMMAND_CAPTURE', 'EVOLUTION_ANALYSIS',
    'EXTERNAL_SEARCH_QUERY', 'EXTERNAL_PUBLIC_FETCH'
  )),
  current_generation INTEGER NOT NULL CHECK (current_generation >= 0),
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
SELECT use_kind, current_generation, updated_at_ms FROM dl_data_use_generations_v47;
INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
VALUES ('EXTERNAL_SEARCH_QUERY', 0, 0), ('EXTERNAL_PUBLIC_FETCH', 0, 0);

ALTER TABLE dl_data_use_grants RENAME TO dl_data_use_grants_v47;
CREATE TABLE dl_data_use_grants (
  permission_id TEXT PRIMARY KEY,
  use_kind TEXT NOT NULL REFERENCES dl_data_use_generations (use_kind),
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  scope_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('granted', 'revoked')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  retention_policy TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO dl_data_use_grants (
  permission_id, use_kind, user_id, scope_json, state,
  generation, retention_policy, created_at_ms, updated_at_ms
)
SELECT permission_id, use_kind, user_id, scope_json, state,
       generation, retention_policy, created_at_ms, updated_at_ms
FROM dl_data_use_grants_v47;
DROP TABLE dl_data_use_grants_v47;
DROP TABLE dl_data_use_generations_v47;
PRAGMA legacy_alter_table = OFF;
CREATE INDEX dl_data_use_grants_matching ON dl_data_use_grants (use_kind, state, user_id);

PRAGMA legacy_alter_table = ON;
ALTER TABLE se_user_command_receipts RENAME TO se_user_command_receipts_v47;
CREATE TABLE se_user_command_receipts (
  accepted_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL UNIQUE,
  feedback_id TEXT,
  typed_kind TEXT NOT NULL CHECK (typed_kind IN (
    'PLAIN', 'TASK_OUTCOME_V1', 'PAIRED_COMPARISON_V1', 'ACCEPTABILITY_V1',
    'NUDGE_FEEDBACK_V1', 'CONTROLLED_CONTEXT_INPUT',
    'COGNITION_CORRECTION_V1', 'JUDGMENT_STANDARD_COMMAND_V1',
    'JUDGMENT_REVIEW_ANSWER_V1', 'EXTERNAL_SEARCH_APPROVAL_V1',
    'EXTERNAL_SEARCH_REQUEST_V1'
  )),
  source_id TEXT NOT NULL REFERENCES se_sources (source_id) ON DELETE CASCADE,
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id) ON DELETE CASCADE,
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id) ON DELETE CASCADE,
  command_fingerprint TEXT,
  created_at_ms INTEGER NOT NULL,
  origin_run_id TEXT CHECK (origin_run_id IS NULL OR typed_kind IN ('PLAIN', 'TASK_OUTCOME_V1'))
);
INSERT INTO se_user_command_receipts (
  accepted_seq, command_id, feedback_id, typed_kind, source_id, source_revision_id,
  evidence_span_id, command_fingerprint, created_at_ms, origin_run_id
)
SELECT accepted_seq, command_id, feedback_id, typed_kind, source_id, source_revision_id,
       evidence_span_id, command_fingerprint, created_at_ms, origin_run_id
FROM se_user_command_receipts_v47;
DROP TABLE se_user_command_receipts_v47;
PRAGMA legacy_alter_table = OFF;
CREATE INDEX se_user_command_receipts_source ON se_user_command_receipts (source_id, accepted_seq);

CREATE TABLE dl_external_search_authorizations (
  authorization_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES uc_users (user_id),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  state TEXT NOT NULL CHECK (state IN ('ACTIVE', 'REVOKED')),
  envelope_json TEXT NOT NULL CHECK (json_valid(envelope_json) AND json_type(envelope_json) = 'object' AND length(CAST(envelope_json AS BLOB)) <= 8192),
  envelope_digest TEXT NOT NULL CHECK (length(envelope_digest) = 64 AND envelope_digest NOT GLOB '*[^0-9a-f]*'),
  search_permission_id TEXT NOT NULL REFERENCES dl_data_use_grants (permission_id),
  fetch_permission_id TEXT NOT NULL REFERENCES dl_data_use_grants (permission_id),
  approval_evidence_span_id TEXT NOT NULL,
  approval_command_id TEXT NOT NULL UNIQUE,
  profile_id TEXT NOT NULL,
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  data_permission_generation INTEGER NOT NULL CHECK (data_permission_generation >= 0),
  deletion_generation INTEGER NOT NULL CHECK (deletion_generation >= 0),
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  CHECK (search_permission_id <> fetch_permission_id),
  CHECK ((state = 'REVOKED') = (revoked_at_ms IS NOT NULL))
);

PRAGMA legacy_alter_table = ON;
ALTER TABLE cg_evidence_gaps RENAME TO cg_evidence_gaps_v47;
CREATE TABLE cg_evidence_gaps (
  gap_id TEXT PRIMARY KEY,
  gap_identity TEXT NOT NULL UNIQUE CHECK (length(gap_identity) = 64 AND gap_identity NOT GLOB '*[^0-9a-f]*'),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('STANDARD_REQUIREMENT', 'REVIEW_FINDING_ITEM', 'USER_REQUEST')),
  judgment_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  requirement_ordinal INTEGER NOT NULL CHECK (requirement_ordinal >= 0),
  review_finding_id TEXT REFERENCES cg_judgment_review_findings (finding_id) ON DELETE CASCADE,
  finding_item_ordinal INTEGER CHECK (finding_item_ordinal >= 0 AND finding_item_ordinal < 8),
  user_evidence_span_id TEXT REFERENCES se_evidence_spans (evidence_span_id) ON DELETE CASCADE,
  situation_digest TEXT CHECK (situation_digest IS NULL OR (length(situation_digest) = 64 AND situation_digest NOT GLOB '*[^0-9a-f]*')),
  requirement_json TEXT NOT NULL CHECK (json_valid(requirement_json) AND json_type(requirement_json) = 'object' AND length(CAST(requirement_json AS BLOB)) <= 8192),
  applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json) AND json_type(applicability_json) = 'object' AND length(CAST(applicability_json AS BLOB)) <= 8192),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'INVALIDATED')),
  source_cut_digest TEXT NOT NULL CHECK (length(source_cut_digest) = 64 AND source_cut_digest NOT GLOB '*[^0-9a-f]*'),
  causal_root_ref TEXT NOT NULL CHECK (length(causal_root_ref) BETWEEN 1 AND 512),
  auto_search_depth INTEGER NOT NULL DEFAULT 0 CHECK (auto_search_depth IN (0, 1)),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK ((target_kind = 'STANDARD_REQUIREMENT' AND review_finding_id IS NULL AND finding_item_ordinal IS NULL AND user_evidence_span_id IS NULL AND situation_digest IS NULL)
      OR (target_kind = 'REVIEW_FINDING_ITEM' AND review_finding_id IS NOT NULL AND finding_item_ordinal IS NOT NULL AND user_evidence_span_id IS NULL AND situation_digest IS NULL)
      OR (target_kind = 'USER_REQUEST' AND review_finding_id IS NULL AND finding_item_ordinal IS NULL AND user_evidence_span_id IS NOT NULL AND auto_search_depth = 0))
);
INSERT INTO cg_evidence_gaps (
  gap_id, gap_identity, target_kind, judgment_revision_id, requirement_ordinal,
  review_finding_id, finding_item_ordinal, user_evidence_span_id, situation_digest,
  requirement_json, applicability_json, state, source_cut_digest, causal_root_ref,
  auto_search_depth, generation, created_at_ms, updated_at_ms
)
SELECT gap_id, gap_identity, target_kind, judgment_revision_id, requirement_ordinal,
       review_finding_id, finding_item_ordinal, NULL, NULL,
       requirement_json, applicability_json, state, source_cut_digest, causal_root_ref,
       0, generation, created_at_ms, updated_at_ms
FROM cg_evidence_gaps_v47;
DROP TABLE cg_evidence_gaps_v47;
PRAGMA legacy_alter_table = OFF;
CREATE UNIQUE INDEX cg_evidence_gap_standard_target ON cg_evidence_gaps (judgment_revision_id, requirement_ordinal) WHERE target_kind = 'STANDARD_REQUIREMENT';
CREATE UNIQUE INDEX cg_evidence_gap_review_target ON cg_evidence_gaps (review_finding_id, finding_item_ordinal) WHERE target_kind = 'REVIEW_FINDING_ITEM';
CREATE UNIQUE INDEX cg_evidence_gap_user_target ON cg_evidence_gaps (user_evidence_span_id) WHERE target_kind = 'USER_REQUEST';
CREATE INDEX cg_evidence_gaps_state ON cg_evidence_gaps (state, judgment_revision_id, requirement_ordinal);
CREATE TRIGGER cg_evidence_gap_requires_standard BEFORE INSERT ON cg_evidence_gaps
WHEN NOT EXISTS (SELECT 1 FROM cg_judgment_standard_payloads WHERE cognitive_revision_id = NEW.judgment_revision_id)
BEGIN SELECT RAISE(ABORT, 'EvidenceGap target requires a JudgmentStandard revision'); END;
CREATE TRIGGER cg_evidence_gap_requires_finding BEFORE INSERT ON cg_evidence_gaps
WHEN NEW.target_kind = 'REVIEW_FINDING_ITEM' AND NOT EXISTS (
  SELECT 1 FROM cg_judgment_review_findings AS finding
  JOIN cg_judgment_review_opportunities AS opportunity ON opportunity.opportunity_id = finding.opportunity_id
  WHERE finding.finding_id = NEW.review_finding_id
    AND opportunity.judgment_revision_id = NEW.judgment_revision_id
    AND json_extract(finding.items_json, '$[' || NEW.finding_item_ordinal || '].kind') = 'MISSING'
    AND json_extract(finding.items_json, '$[' || NEW.finding_item_ordinal || '].requirementOrdinal') = NEW.requirement_ordinal
)
BEGIN SELECT RAISE(ABORT, 'Review gap requires its missing finding item'); END;
CREATE TRIGGER cg_evidence_gap_requires_user_request BEFORE INSERT ON cg_evidence_gaps
WHEN NEW.target_kind = 'USER_REQUEST' AND NOT EXISTS (
  SELECT 1 FROM se_user_command_receipts AS receipt
  JOIN se_evidence_spans AS span ON span.evidence_span_id = receipt.evidence_span_id
  JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
  WHERE receipt.evidence_span_id = NEW.user_evidence_span_id
    AND receipt.typed_kind = 'EXTERNAL_SEARCH_REQUEST_V1'
    AND evidence.role = 'USER'
)
BEGIN SELECT RAISE(ABORT, 'User request gap requires exact USER command span'); END;
CREATE TRIGGER cg_evidence_gap_identity_immutable BEFORE UPDATE OF gap_id, gap_identity, target_kind,
  judgment_revision_id, requirement_ordinal, review_finding_id, finding_item_ordinal,
  user_evidence_span_id, situation_digest, requirement_json, applicability_json,
  causal_root_ref, auto_search_depth, created_at_ms ON cg_evidence_gaps
BEGIN SELECT RAISE(ABORT, 'EvidenceGap identity is immutable'); END;
CREATE TRIGGER cg_evidence_gap_transition_guard BEFORE UPDATE OF state, source_cut_digest, generation ON cg_evidence_gaps
WHEN NEW.generation <> OLD.generation + 1 OR OLD.state = 'INVALIDATED'
  OR (OLD.state = 'OPEN' AND NEW.state NOT IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'INVALIDATED'))
  OR (OLD.state = 'PARTIALLY_ADDRESSED' AND NEW.state NOT IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'INVALIDATED'))
  OR (OLD.state = 'ADDRESSED' AND NEW.state NOT IN ('OPEN', 'INVALIDATED'))
  OR (NEW.state IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED') AND NEW.source_cut_digest = OLD.source_cut_digest)
BEGIN SELECT RAISE(ABORT, 'EvidenceGap transition is invalid'); END;

CREATE TABLE cg_judgment_evidence_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('USER_REQUEST_ADMISSION', 'LOCAL_PRECHECK', 'AUTOMATIC_SEARCH_CHECKPOINT')),
  judgment_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  user_evidence_span_id TEXT REFERENCES se_evidence_spans (evidence_span_id) ON DELETE CASCADE,
  target_gap_id TEXT REFERENCES cg_evidence_gaps (gap_id) ON DELETE CASCADE,
  target_gap_generation INTEGER CHECK (target_gap_generation IS NULL OR target_gap_generation >= 1),
  checkpoint_ordinal INTEGER CHECK (checkpoint_ordinal IS NULL OR checkpoint_ordinal IN (2, 3, 6, 9)),
  distinct_situation_count INTEGER CHECK (distinct_situation_count IS NULL OR distinct_situation_count >= 2),
  owner_fact_refs_json TEXT NOT NULL CHECK (json_valid(owner_fact_refs_json) AND json_type(owner_fact_refs_json) = 'array' AND length(CAST(owner_fact_refs_json AS BLOB)) <= 16384),
  result TEXT NOT NULL CHECK (result IN ('PRECHECK_RECORDED', 'NO_MATERIAL_EVIDENCE_CHANGE', 'PUBLIC_QUERY_APPROVAL_REQUIRED', 'SEARCH_PLANNED', 'SEARCH_EXHAUSTED_UNRESOLVED')),
  created_at_ms INTEGER NOT NULL,
  CHECK ((kind = 'USER_REQUEST_ADMISSION' AND user_evidence_span_id IS NOT NULL AND target_gap_id IS NULL AND target_gap_generation IS NULL
          AND checkpoint_ordinal IS NULL AND distinct_situation_count IS NULL)
      OR (kind = 'LOCAL_PRECHECK' AND user_evidence_span_id IS NULL AND target_gap_id IS NULL AND target_gap_generation IS NULL
          AND checkpoint_ordinal = 2 AND distinct_situation_count = 2 AND result = 'PRECHECK_RECORDED')
      OR (kind = 'AUTOMATIC_SEARCH_CHECKPOINT' AND user_evidence_span_id IS NULL AND checkpoint_ordinal IN (3, 6, 9)
          AND distinct_situation_count = checkpoint_ordinal
          AND ((result = 'PUBLIC_QUERY_APPROVAL_REQUIRED' AND target_gap_id IS NOT NULL AND target_gap_generation IS NOT NULL)
            OR (result <> 'PUBLIC_QUERY_APPROVAL_REQUIRED' AND target_gap_id IS NULL AND target_gap_generation IS NULL)))),
  UNIQUE (user_evidence_span_id, judgment_revision_id)
);
CREATE UNIQUE INDEX cg_judgment_evidence_checkpoint_ordinal ON cg_judgment_evidence_checkpoints (judgment_revision_id, checkpoint_ordinal)
WHERE checkpoint_ordinal IS NOT NULL;
CREATE TRIGGER cg_judgment_evidence_checkpoint_immutable BEFORE UPDATE ON cg_judgment_evidence_checkpoints
BEGIN SELECT RAISE(ABORT, 'JudgmentEvidenceCheckpoint is immutable'); END;

CREATE TABLE cg_judgment_evidence_summaries (
  checkpoint_id TEXT PRIMARY KEY REFERENCES cg_judgment_evidence_checkpoints (checkpoint_id) ON DELETE CASCADE,
  judgment_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  summary_json TEXT NOT NULL CHECK (json_valid(summary_json) AND json_type(summary_json) = 'object'
    AND length(CAST(summary_json AS BLOB)) <= 16384),
  canonical_digest TEXT NOT NULL CHECK (length(canonical_digest) = 64 AND canonical_digest NOT GLOB '*[^0-9a-f]*'),
  created_at_ms INTEGER NOT NULL
);
CREATE TRIGGER cg_judgment_evidence_summary_immutable BEFORE UPDATE ON cg_judgment_evidence_summaries
BEGIN SELECT RAISE(ABORT, 'JudgmentEvidenceSummary is immutable'); END;

CREATE TABLE cg_external_evidence_query_plans (
  plan_id TEXT PRIMARY KEY,
  plan_generation INTEGER NOT NULL CHECK (plan_generation BETWEEN 1 AND 2),
  parent_plan_id TEXT REFERENCES cg_external_evidence_query_plans (plan_id),
  gap_id TEXT NOT NULL REFERENCES cg_evidence_gaps (gap_id) ON DELETE CASCADE,
  gap_generation INTEGER NOT NULL CHECK (gap_generation >= 1),
  checkpoint_id TEXT NOT NULL REFERENCES cg_judgment_evidence_checkpoints (checkpoint_id) ON DELETE CASCADE,
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json) AND json_type(snapshot_json) = 'object' AND length(CAST(snapshot_json AS BLOB)) <= 8192),
  canonical_digest TEXT NOT NULL CHECK (length(canonical_digest) = 64 AND canonical_digest NOT GLOB '*[^0-9a-f]*'),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (gap_id, gap_generation, plan_generation),
  CHECK ((plan_generation = 1 AND parent_plan_id IS NULL) OR (plan_generation = 2 AND parent_plan_id IS NOT NULL))
);
CREATE TRIGGER cg_external_evidence_query_plan_immutable BEFORE UPDATE ON cg_external_evidence_query_plans
BEGIN SELECT RAISE(ABORT, 'ExternalEvidenceQueryPlan is immutable'); END;

-- The Pack body has a 30-day retention limit, while the 3/6/9 delivered-
-- situation cadence spans more than 30 days under the existing weekly budget.
-- Keep only Context-owned content-free identity bindings until their Run is
-- deleted; the canonical handoff and render facts remain with their owners.
CREATE TABLE ct_p5_decision_pack_bindings (
  pack_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  exposure_id TEXT NOT NULL UNIQUE,
  situations_json TEXT NOT NULL CHECK (json_valid(situations_json) AND json_type(situations_json) = 'array'
    AND length(CAST(situations_json AS BLOB)) <= 2048),
  invalidated_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL
);
INSERT INTO ct_p5_decision_pack_bindings (pack_id, run_id, exposure_id, situations_json, invalidated_at_ms, created_at_ms)
SELECT frame.pack_id, pack.run_id, pack.exposure_id,
       (SELECT json_group_array(json_object(
          'revisionId', json_extract(standard.value, '$.revisionId'),
          'situationEvidenceKey', json_extract(standard.value, '$.situationEvidenceKey')
        )) FROM json_each(frame.receipt_json, '$.standards') AS standard
        WHERE json_type(standard.value, '$.situationEvidenceKey') = 'text'),
       pack.invalidated_at_ms, pack.created_at_ms
FROM ct_p5_decision_frames AS frame
JOIN ct_context_packs AS pack ON pack.pack_id = frame.pack_id
WHERE frame.block_id IS NOT NULL;
CREATE INDEX ct_p5_decision_bindings_revision ON ct_p5_decision_pack_bindings (run_id, pack_id);
CREATE TRIGGER ct_p5_decision_binding_invalidated AFTER UPDATE OF invalidated_at_ms ON ct_context_packs
WHEN NEW.invalidated_at_ms IS NOT NULL
BEGIN
  UPDATE ct_p5_decision_pack_bindings SET invalidated_at_ms = NEW.invalidated_at_ms WHERE pack_id = NEW.pack_id;
END;

CREATE TABLE ct_p5_render_receipts_next (
  pack_id TEXT PRIMARY KEY REFERENCES ct_p5_decision_pack_bindings (pack_id) ON DELETE CASCADE,
  block_id TEXT NOT NULL,
  surface_subject TEXT NOT NULL CHECK (surface_subject = 'RUN_INSPECTOR'),
  renderer_generation INTEGER NOT NULL CHECK (renderer_generation >= 1),
  rendered_at_ms INTEGER NOT NULL
);
INSERT INTO ct_p5_render_receipts_next (pack_id, block_id, surface_subject, renderer_generation, rendered_at_ms)
SELECT pack_id, block_id, surface_subject, renderer_generation, rendered_at_ms FROM ct_p5_render_receipts;
DROP TABLE ct_p5_render_receipts;
ALTER TABLE ct_p5_render_receipts_next RENAME TO ct_p5_render_receipts;
CREATE TRIGGER ct_p5_render_receipt_current BEFORE INSERT ON ct_p5_render_receipts
WHEN NOT EXISTS (
  SELECT 1 FROM ct_p5_decision_frames AS frame
  JOIN ct_context_packs AS pack ON pack.pack_id = frame.pack_id
  WHERE frame.pack_id = NEW.pack_id AND frame.block_id = NEW.block_id
    AND pack.invalidated_at_ms IS NULL AND pack.expires_at_ms > NEW.rendered_at_ms
)
BEGIN SELECT RAISE(ABORT, 'Decision render requires a current exact block'); END;

UPDATE sl_schema_metadata SET schema_version = 48
WHERE metadata_id = 1 AND schema_version = 47;
