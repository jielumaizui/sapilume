-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P5-06B: SourceEvidence-owned guarded external search, Web evidence and
-- independent Cognition unresolved settlement.

PRAGMA legacy_alter_table = ON;
ALTER TABLE se_sources RENAME TO se_sources_v48;
CREATE TABLE se_sources (
  source_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  source_kind TEXT NOT NULL CHECK (
    source_kind IN ('AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB')
  ),
  stable_origin_key BLOB NOT NULL,
  origin_agent_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT,
  native_session_id TEXT,
  portable_origin_id TEXT REFERENCES se_portable_origins (portable_origin_id),
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('ACTIVE', 'DELETE_PENDING', 'CONTENT_REMOVED')),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (user_id, source_kind, stable_origin_key),
  CHECK (portable_origin_id IS NULL OR (
    origin_agent_id IS NULL AND connector_installation_id IS NULL AND native_session_id IS NULL
  )),
  CHECK (source_kind <> 'WEB' OR (
    origin_agent_id IS NULL AND connector_installation_id IS NULL AND native_session_id IS NULL
  ))
);
INSERT INTO se_sources (
  source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
  connector_installation_id, native_session_id, portable_origin_id,
  source_generation, lifecycle_state, created_at_ms
)
SELECT source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
       connector_installation_id, native_session_id, portable_origin_id,
       source_generation, lifecycle_state, created_at_ms
FROM se_sources_v48;

ALTER TABLE se_source_revisions RENAME TO se_source_revisions_v48;
CREATE TABLE se_source_revisions (
  source_revision_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  parent_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  revision_seq INTEGER NOT NULL CHECK (revision_seq >= 1),
  revision_kind TEXT NOT NULL CHECK (revision_kind IN (
    'USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED', 'FILE_IMPORTED',
    'VERIFIED_OBSERVATION_RECORDED', 'USER_COMMAND_RECORDED', 'WEB_FETCH_V1'
  )),
  completeness TEXT NOT NULL CHECK (completeness IN ('COMPLETE', 'PARTIAL')),
  content_id TEXT REFERENCES se_content_objects (content_id),
  cwd_hint TEXT,
  native_turn_id TEXT,
  portable_origin_id TEXT REFERENCES se_portable_origins (portable_origin_id),
  permission_generation_observed INTEGER NOT NULL CHECK (permission_generation_observed >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  occurred_at_ms INTEGER,
  captured_at_ms INTEGER,
  committed_at_ms INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'LIVE' CHECK (origin IN ('LIVE', 'HISTORY_BACKFILL', 'PORTABLE_RESTORE')),
  UNIQUE (source_id, revision_seq),
  CHECK (
    (origin = 'PORTABLE_RESTORE' AND portable_origin_id IS NOT NULL AND cwd_hint IS NULL AND native_turn_id IS NULL)
    OR (origin <> 'PORTABLE_RESTORE' AND portable_origin_id IS NULL)
  ),
  CHECK (revision_kind <> 'WEB_FETCH_V1' OR (
    cwd_hint IS NULL AND native_turn_id IS NULL
  ))
);
INSERT INTO se_source_revisions (
  source_revision_id, source_id, parent_source_revision_id, revision_seq,
  revision_kind, completeness, content_id, cwd_hint, native_turn_id,
  portable_origin_id, permission_generation_observed, deletion_generation_observed,
  occurred_at_ms, captured_at_ms, committed_at_ms, origin
)
SELECT source_revision_id, source_id, parent_source_revision_id, revision_seq,
       revision_kind, completeness, content_id, cwd_hint, native_turn_id,
       portable_origin_id, permission_generation_observed, deletion_generation_observed,
       occurred_at_ms, captured_at_ms, committed_at_ms, origin
FROM se_source_revisions_v48;
DROP TABLE se_source_revisions_v48;
DROP TABLE se_sources_v48;
PRAGMA legacy_alter_table = OFF;

CREATE TABLE se_portable_origins_v49 (
  portable_origin_id TEXT PRIMARY KEY CHECK (
    length(portable_origin_id) = 43 AND portable_origin_id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  origin_class TEXT NOT NULL CHECK (origin_class IN (
    'AGENT', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB', 'COGNITION_DERIVATION'
  )),
  source_kind TEXT CHECK (source_kind IN (
    'AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB'
  )),
  agent_type TEXT,
  surface TEXT,
  reader_version INTEGER CHECK (reader_version IS NULL OR reader_version >= 1),
  capture_origin TEXT CHECK (capture_origin IN ('LIVE', 'HISTORY_BACKFILL', 'MIXED')),
  fidelity TEXT NOT NULL CHECK (fidelity IN ('LIVE_CAPTURE', 'UNMAPPED_CURRENT_SCHEMA', 'CANONICAL')),
  exported_at_ms INTEGER NOT NULL CHECK (exported_at_ms >= 0),
  CHECK (
    (origin_class = 'AGENT' AND source_kind = 'AGENT_CONVERSATION'
      AND agent_type IS NOT NULL AND capture_origin IS NOT NULL)
    OR
    (origin_class IN ('FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND', 'WEB')
      AND source_kind = origin_class AND agent_type IS NULL AND surface IS NULL
      AND reader_version IS NULL AND capture_origin IS NULL)
    OR
    (origin_class = 'COGNITION_DERIVATION' AND source_kind IS NULL
      AND agent_type IS NULL AND surface IS NULL AND reader_version IS NULL AND capture_origin IS NULL)
  )
);
INSERT INTO se_portable_origins_v49
SELECT * FROM se_portable_origins;
DROP TABLE se_portable_origins;
ALTER TABLE se_portable_origins_v49 RENAME TO se_portable_origins;

PRAGMA legacy_alter_table = ON;
ALTER TABLE cg_evidence_gaps RENAME TO cg_evidence_gaps_v48;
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
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'CLOSED_UNRESOLVED', 'INVALIDATED')),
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
       review_finding_id, finding_item_ordinal, user_evidence_span_id, situation_digest,
       requirement_json, applicability_json, state, source_cut_digest, causal_root_ref,
       auto_search_depth, generation, created_at_ms, updated_at_ms
FROM cg_evidence_gaps_v48;
DROP TABLE cg_evidence_gaps_v48;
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
    AND receipt.typed_kind = 'EXTERNAL_SEARCH_REQUEST_V1' AND evidence.role = 'USER'
)
BEGIN SELECT RAISE(ABORT, 'User request gap requires exact USER command span'); END;
CREATE TRIGGER cg_evidence_gap_identity_immutable BEFORE UPDATE OF gap_id, gap_identity, target_kind,
  judgment_revision_id, requirement_ordinal, review_finding_id, finding_item_ordinal,
  user_evidence_span_id, situation_digest, requirement_json, applicability_json,
  causal_root_ref, auto_search_depth, created_at_ms ON cg_evidence_gaps
BEGIN SELECT RAISE(ABORT, 'EvidenceGap identity is immutable'); END;
CREATE TRIGGER cg_evidence_gap_transition_guard BEFORE UPDATE OF state, source_cut_digest, generation ON cg_evidence_gaps
WHEN NEW.generation <> OLD.generation + 1 OR OLD.state = 'INVALIDATED'
  OR (OLD.state = 'OPEN' AND NEW.state NOT IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'CLOSED_UNRESOLVED', 'INVALIDATED'))
  OR (OLD.state = 'PARTIALLY_ADDRESSED' AND NEW.state NOT IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED', 'CLOSED_UNRESOLVED', 'INVALIDATED'))
  OR (OLD.state = 'ADDRESSED' AND NEW.state NOT IN ('OPEN', 'INVALIDATED'))
  OR (OLD.state = 'CLOSED_UNRESOLVED' AND NEW.state NOT IN ('OPEN', 'INVALIDATED'))
  OR (NEW.state IN ('OPEN', 'PARTIALLY_ADDRESSED', 'ADDRESSED') AND NEW.source_cut_digest = OLD.source_cut_digest)
BEGIN SELECT RAISE(ABORT, 'EvidenceGap transition is invalid'); END;

CREATE TABLE se_external_search_budget_buckets (
  user_id TEXT PRIMARY KEY REFERENCES uc_users (user_id),
  day_key TEXT NOT NULL,
  month_key TEXT NOT NULL,
  automatic_day_consumed INTEGER NOT NULL DEFAULT 0 CHECK (automatic_day_consumed >= 0),
  automatic_day_reserved INTEGER NOT NULL DEFAULT 0 CHECK (automatic_day_reserved >= 0),
  automatic_month_consumed INTEGER NOT NULL DEFAULT 0 CHECK (automatic_month_consumed >= 0),
  automatic_month_reserved INTEGER NOT NULL DEFAULT 0 CHECK (automatic_month_reserved >= 0),
  total_day_consumed INTEGER NOT NULL DEFAULT 0 CHECK (total_day_consumed >= 0),
  total_day_reserved INTEGER NOT NULL DEFAULT 0 CHECK (total_day_reserved >= 0),
  total_month_consumed INTEGER NOT NULL DEFAULT 0 CHECK (total_month_consumed >= 0),
  total_month_reserved INTEGER NOT NULL DEFAULT 0 CHECK (total_month_reserved >= 0),
  fetch_day_consumed INTEGER NOT NULL DEFAULT 0 CHECK (fetch_day_consumed >= 0),
  fetch_day_reserved INTEGER NOT NULL DEFAULT 0 CHECK (fetch_day_reserved >= 0),
  fetch_bytes_consumed INTEGER NOT NULL DEFAULT 0 CHECK (fetch_bytes_consumed >= 0),
  fetch_bytes_reserved INTEGER NOT NULL DEFAULT 0 CHECK (fetch_bytes_reserved >= 0),
  known_cost_microusd_consumed INTEGER NOT NULL DEFAULT 0 CHECK (known_cost_microusd_consumed >= 0),
  known_cost_microusd_reserved INTEGER NOT NULL DEFAULT 0 CHECK (known_cost_microusd_reserved >= 0),
  last_observed_at_ms INTEGER NOT NULL CHECK (last_observed_at_ms >= 0),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE se_external_search_pool_usage (
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  profile_id TEXT NOT NULL,
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  quota_pool_ref TEXT NOT NULL,
  allowance_digest TEXT NOT NULL CHECK (length(allowance_digest) = 64 AND allowance_digest NOT GLOB '*[^0-9a-f]*'),
  allowance_observed_at_ms INTEGER NOT NULL CHECK (allowance_observed_at_ms >= 0),
  confirmed_remaining_credits INTEGER NOT NULL CHECK (confirmed_remaining_credits >= 0),
  reset_at_ms INTEGER CHECK (reset_at_ms IS NULL OR reset_at_ms >= 0),
  consumed_credits INTEGER NOT NULL DEFAULT 0 CHECK (consumed_credits >= 0),
  reserved_credits INTEGER NOT NULL DEFAULT 0 CHECK (reserved_credits >= 0),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (user_id, quota_pool_ref)
);

CREATE TABLE se_external_search_operations (
  operation_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('USER_REQUEST', 'AUTOMATIC_CHECKPOINT')),
  priority_rank INTEGER NOT NULL CHECK (priority_rank IN (0, 1, 2)),
  bypass_count INTEGER NOT NULL DEFAULT 0 CHECK (bypass_count BETWEEN 0 AND 5),
  status TEXT NOT NULL CHECK (status IN (
    'QUEUED', 'SEARCHING', 'FETCHING', 'RECONCILING',
    'COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED', 'INVALIDATED'
  )),
  gap_id TEXT NOT NULL,
  gap_generation INTEGER NOT NULL CHECK (gap_generation >= 1),
  judgment_revision_id TEXT NOT NULL,
  checkpoint_id TEXT NOT NULL,
  initial_plan_id TEXT NOT NULL,
  initial_plan_digest TEXT NOT NULL CHECK (length(initial_plan_digest) = 64 AND initial_plan_digest NOT GLOB '*[^0-9a-f]*'),
  current_plan_id TEXT NOT NULL,
  current_plan_digest TEXT NOT NULL CHECK (length(current_plan_digest) = 64 AND current_plan_digest NOT GLOB '*[^0-9a-f]*'),
  current_plan_generation INTEGER NOT NULL CHECK (current_plan_generation BETWEEN 1 AND 2),
  round_cursor INTEGER NOT NULL CHECK (round_cursor BETWEEN 1 AND 2),
  causal_root_ref TEXT NOT NULL CHECK (length(causal_root_ref) BETWEEN 1 AND 512),
  auto_search_depth INTEGER NOT NULL CHECK (auto_search_depth IN (0, 1)),
  profile_id TEXT NOT NULL,
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  destination_fingerprint TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  credential_slot_ordinal INTEGER NOT NULL CHECK (credential_slot_ordinal BETWEEN 1 AND 3),
  quota_pool_ref TEXT NOT NULL,
  authorization_id TEXT NOT NULL,
  authorization_generation INTEGER NOT NULL CHECK (authorization_generation >= 1),
  search_permission_id TEXT NOT NULL,
  fetch_permission_id TEXT NOT NULL,
  data_permission_generation INTEGER NOT NULL CHECK (data_permission_generation >= 0),
  deletion_generation INTEGER NOT NULL CHECK (deletion_generation >= 0),
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  send_intent_count INTEGER NOT NULL DEFAULT 0 CHECK (send_intent_count BETWEEN 0 AND 2),
  metadata_result_count INTEGER NOT NULL DEFAULT 0 CHECK (metadata_result_count BETWEEN 0 AND 10),
  fetch_count INTEGER NOT NULL DEFAULT 0 CHECK (fetch_count BETWEEN 0 AND 5),
  readable_source_count INTEGER NOT NULL DEFAULT 0 CHECK (readable_source_count BETWEEN 0 AND 5),
  reserved_search_requests INTEGER NOT NULL CHECK (reserved_search_requests BETWEEN 0 AND 2),
  reserved_search_credits INTEGER NOT NULL CHECK (reserved_search_credits BETWEEN 0 AND 2),
  reserved_fetch_requests INTEGER NOT NULL CHECK (reserved_fetch_requests BETWEEN 0 AND 5),
  reserved_fetch_bytes INTEGER NOT NULL CHECK (reserved_fetch_bytes >= 0),
  reserved_cost_microusd INTEGER NOT NULL CHECK (reserved_cost_microusd >= 0),
  maximum_fetch_bytes INTEGER NOT NULL CHECK (maximum_fetch_bytes >= 0),
  budget_day_key TEXT NOT NULL,
  budget_month_key TEXT NOT NULL,
  budget_settled_attempt_seq INTEGER NOT NULL DEFAULT 0 CHECK (budget_settled_attempt_seq >= 0),
  result_set_digest TEXT CHECK (result_set_digest IS NULL OR (length(result_set_digest) = 64 AND result_set_digest NOT GLOB '*[^0-9a-f]*')),
  terminal_reason TEXT,
  wait_reason TEXT CHECK (wait_reason IS NULL OR wait_reason IN ('PROVIDER_RATE_LIMITED', 'ALL_QUOTA_POOLS_EXHAUSTED', 'PRODUCT_BUDGET_EXHAUSTED')),
  claim_token TEXT,
  claimed_at_ms INTEGER,
  lease_until_ms INTEGER,
  not_before_ms INTEGER,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (gap_id, gap_generation),
  CHECK ((claim_token IS NULL AND claimed_at_ms IS NULL AND lease_until_ms IS NULL)
      OR (claim_token IS NOT NULL AND claimed_at_ms IS NOT NULL AND lease_until_ms IS NOT NULL)),
  CHECK (status IN ('SEARCHING', 'FETCHING') OR claim_token IS NULL),
  CHECK (status = 'QUEUED' OR wait_reason IS NULL)
);
CREATE INDEX se_external_search_operations_due ON se_external_search_operations (status, not_before_ms, priority_rank, bypass_count, operation_seq);
CREATE UNIQUE INDEX se_external_search_auto_root ON se_external_search_operations (judgment_revision_id, causal_root_ref)
WHERE trigger_kind = 'AUTOMATIC_CHECKPOINT';

CREATE TABLE cg_external_evidence_settlements (
  operation_id TEXT PRIMARY KEY REFERENCES se_external_search_operations (operation_id) ON DELETE CASCADE,
  gap_id TEXT NOT NULL REFERENCES cg_evidence_gaps (gap_id) ON DELETE CASCADE,
  checkpoint_id TEXT NOT NULL REFERENCES cg_judgment_evidence_checkpoints (checkpoint_id) ON DELETE CASCADE,
  settled_gap_generation INTEGER NOT NULL CHECK (settled_gap_generation >= 2),
  state TEXT NOT NULL CHECK (state IN ('PARTIALLY_ADDRESSED', 'ADDRESSED', 'CLOSED_UNRESOLVED')),
  reason_code TEXT NOT NULL CHECK (reason_code IN ('PARTIAL_COVERAGE', 'FULL_COVERAGE', 'NO_QUALIFYING_EVIDENCE')),
  source_cut_digest TEXT NOT NULL CHECK (length(source_cut_digest) = 64 AND source_cut_digest NOT GLOB '*[^0-9a-f]*'),
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX cg_external_evidence_settlements_checkpoint ON cg_external_evidence_settlements (checkpoint_id, created_at_ms);
CREATE TRIGGER cg_external_evidence_settlement_immutable BEFORE UPDATE ON cg_external_evidence_settlements
BEGIN SELECT RAISE(ABORT, 'ExternalEvidenceSettlement is immutable'); END;

CREATE TABLE cg_external_evidence_relation_attempts (
  operation_id TEXT NOT NULL REFERENCES se_external_search_operations (operation_id) ON DELETE CASCADE,
  round_ordinal INTEGER NOT NULL CHECK (round_ordinal BETWEEN 1 AND 2),
  state TEXT NOT NULL CHECK (state IN ('SEND_INTENT_DURABLE', 'SUCCEEDED', 'SENT_UNKNOWN')),
  input_digest TEXT NOT NULL CHECK (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
  source_cut_digest TEXT NOT NULL CHECK (length(source_cut_digest) = 64 AND source_cut_digest NOT GLOB '*[^0-9a-f]*'),
  permission_id TEXT NOT NULL,
  permission_generation INTEGER NOT NULL CHECK (permission_generation >= 1),
  profile_id TEXT NOT NULL,
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  destination_fingerprint TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  settled_at_ms INTEGER,
  PRIMARY KEY (operation_id, round_ordinal),
  CHECK ((state = 'SEND_INTENT_DURABLE') = (settled_at_ms IS NULL))
);

CREATE TABLE cg_external_evidence_relation_candidates (
  operation_id TEXT NOT NULL,
  round_ordinal INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  source_revision_id TEXT NOT NULL,
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  evidence_span_id TEXT NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('SUPPORTS', 'CHALLENGES', 'UNRELATED')),
  coverage TEXT NOT NULL CHECK (coverage IN ('COMPLETE', 'PARTIAL', 'NONE')),
  PRIMARY KEY (operation_id, evidence_span_id),
  FOREIGN KEY (operation_id, round_ordinal) REFERENCES cg_external_evidence_relation_attempts (operation_id, round_ordinal) ON DELETE CASCADE,
  CHECK (relation <> 'UNRELATED' OR coverage = 'NONE')
);
CREATE INDEX cg_external_evidence_relation_candidates_source ON cg_external_evidence_relation_candidates (source_id);

CREATE TABLE se_external_search_attempts (
  attempt_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT NOT NULL UNIQUE,
  operation_id TEXT NOT NULL REFERENCES se_external_search_operations (operation_id) ON DELETE CASCADE,
  attempt_kind TEXT NOT NULL CHECK (attempt_kind IN ('SEARCH', 'FETCH')),
  round_ordinal INTEGER NOT NULL CHECK (round_ordinal BETWEEN 1 AND 2),
  result_id TEXT,
  request_identity TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN (
    'RESERVED', 'SEND_INTENT_DURABLE', 'SENT', 'SUCCEEDED',
    'FAILED_RETRYABLE', 'FAILED_TERMINAL', 'SENT_UNKNOWN', 'CANCELLED_BEFORE_SEND'
  )),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  destination_json TEXT NOT NULL CHECK (json_valid(destination_json) AND json_type(destination_json) = 'object' AND length(CAST(destination_json AS BLOB)) <= 4096),
  input_snapshot_json TEXT CHECK (input_snapshot_json IS NULL OR (json_valid(input_snapshot_json) AND json_type(input_snapshot_json) = 'object' AND length(CAST(input_snapshot_json AS BLOB)) <= 8192)),
  accepted_input_cut_json TEXT CHECK (accepted_input_cut_json IS NULL OR (json_valid(accepted_input_cut_json) AND json_type(accepted_input_cut_json) = 'object' AND length(CAST(accepted_input_cut_json AS BLOB)) <= 8192)),
  credential_ref TEXT,
  credential_slot_ordinal INTEGER CHECK (credential_slot_ordinal IS NULL OR credential_slot_ordinal BETWEEN 1 AND 3),
  quota_pool_ref TEXT,
  reserved_credits INTEGER NOT NULL DEFAULT 0 CHECK (reserved_credits BETWEEN 0 AND 1),
  reserved_requests INTEGER NOT NULL DEFAULT 1 CHECK (reserved_requests = 1),
  reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  actual_credits INTEGER CHECK (actual_credits IS NULL OR actual_credits BETWEEN 0 AND 1),
  actual_bytes INTEGER CHECK (actual_bytes IS NULL OR actual_bytes >= 0),
  known_cost_microusd INTEGER CHECK (known_cost_microusd IS NULL OR known_cost_microusd >= 0),
  response_status INTEGER CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599),
  response_digest TEXT CHECK (response_digest IS NULL OR (length(response_digest) = 64 AND response_digest NOT GLOB '*[^0-9a-f]*')),
  error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  intent_at_ms INTEGER,
  sent_at_ms INTEGER,
  settled_at_ms INTEGER,
  CHECK ((state IN ('RESERVED', 'CANCELLED_BEFORE_SEND')) = (intent_at_ms IS NULL)),
  CHECK (state IN ('RESERVED', 'SEND_INTENT_DURABLE', 'CANCELLED_BEFORE_SEND') OR accepted_input_cut_json IS NOT NULL),
  CHECK ((attempt_kind = 'SEARCH' AND result_id IS NULL AND credential_ref IS NOT NULL AND credential_slot_ordinal IS NOT NULL AND quota_pool_ref IS NOT NULL)
      OR (attempt_kind = 'FETCH' AND result_id IS NOT NULL AND credential_ref IS NULL AND credential_slot_ordinal IS NULL AND quota_pool_ref IS NULL))
);
CREATE INDEX se_external_search_attempts_operation ON se_external_search_attempts (operation_id, attempt_seq);
CREATE TRIGGER se_external_search_send_limit BEFORE UPDATE OF state ON se_external_search_attempts
WHEN NEW.attempt_kind = 'SEARCH' AND NEW.state = 'SEND_INTENT_DURABLE' AND OLD.state = 'RESERVED'
  AND (SELECT send_intent_count FROM se_external_search_operations WHERE operation_id = NEW.operation_id) >= 2
BEGIN SELECT RAISE(ABORT, 'External evidence search send-intent limit exceeded'); END;

CREATE TABLE se_external_search_results (
  result_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES se_external_search_operations (operation_id) ON DELETE CASCADE,
  round_ordinal INTEGER NOT NULL CHECK (round_ordinal BETWEEN 1 AND 2),
  result_ordinal INTEGER NOT NULL CHECK (result_ordinal BETWEEN 1 AND 5),
  title TEXT NOT NULL CHECK (length(CAST(title AS BLOB)) <= 2048),
  canonical_url TEXT NOT NULL CHECK (length(CAST(canonical_url AS BLOB)) <= 4096),
  published_at_ms INTEGER,
  provider_score REAL,
  metadata_digest TEXT NOT NULL CHECK (length(metadata_digest) = 64 AND metadata_digest NOT GLOB '*[^0-9a-f]*'),
  provenance_group_key TEXT NOT NULL CHECK (length(provenance_group_key) = 64 AND provenance_group_key NOT GLOB '*[^0-9a-f]*'),
  fetch_state TEXT NOT NULL CHECK (fetch_state IN ('NOT_ATTEMPTED', 'FETCHED', 'REJECTED', 'FAILED')),
  rejection_reason TEXT,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (operation_id, round_ordinal, result_ordinal)
);

CREATE TABLE se_web_source_receipts (
  receipt_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES se_external_search_operations (operation_id),
  result_id TEXT NOT NULL UNIQUE REFERENCES se_external_search_results (result_id),
  source_id TEXT NOT NULL UNIQUE REFERENCES se_sources (source_id),
  source_revision_id TEXT NOT NULL UNIQUE REFERENCES se_source_revisions (source_revision_id),
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id),
  representation_class TEXT NOT NULL CHECK (representation_class = 'READABLE_WEB_DOCUMENT_V1'),
  canonical_url TEXT NOT NULL,
  retrieved_at_ms INTEGER NOT NULL,
  published_at_ms INTEGER,
  author TEXT,
  publisher TEXT,
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
  licensing_class TEXT NOT NULL CHECK (licensing_class = 'DECLARED_CC0'),
  retention_class TEXT NOT NULL CHECK (retention_class = 'EXCERPT'),
  expires_at_ms INTEGER,
  provenance_group_key TEXT NOT NULL CHECK (length(provenance_group_key) = 64 AND provenance_group_key NOT GLOB '*[^0-9a-f]*'),
  CHECK (expires_at_ms IS NOT NULL)
);

CREATE TABLE se_portable_web_sources (
  source_id TEXT PRIMARY KEY REFERENCES se_sources (source_id),
  canonical_url TEXT NOT NULL CHECK (length(canonical_url) BETWEEN 1 AND 4096),
  retrieved_at_ms INTEGER NOT NULL CHECK (retrieved_at_ms >= 0),
  published_at_ms INTEGER CHECK (published_at_ms IS NULL OR published_at_ms >= 0),
  author TEXT,
  publisher TEXT,
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'),
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > retrieved_at_ms),
  provenance_group_key TEXT NOT NULL CHECK (length(provenance_group_key) = 64 AND provenance_group_key NOT GLOB '*[^0-9a-f]*')
);
CREATE INDEX se_web_source_receipts_operation ON se_web_source_receipts (operation_id, source_id);
CREATE INDEX se_web_source_receipts_expiry ON se_web_source_receipts (expires_at_ms, source_id);
CREATE INDEX se_portable_web_sources_expiry ON se_portable_web_sources (expires_at_ms, source_id);

CREATE TABLE se_external_search_circuits (
  credential_ref TEXT NOT NULL,
  quota_pool_ref TEXT NOT NULL,
  destination_fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('CLOSED', 'OPEN_UNTIL', 'OPEN_USER_ACTION_REQUIRED')),
  consecutive_failures INTEGER NOT NULL CHECK (consecutive_failures >= 0),
  reason_code TEXT,
  opened_at_ms INTEGER,
  retry_after_ms INTEGER,
  reset_generation INTEGER NOT NULL CHECK (reset_generation >= 0),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (credential_ref, quota_pool_ref, destination_fingerprint),
  CHECK ((state = 'CLOSED') = (opened_at_ms IS NULL)),
  CHECK (state = 'OPEN_UNTIL' OR retry_after_ms IS NULL)
);

CREATE TRIGGER cg_external_evidence_plan_invalidates_operation AFTER DELETE ON cg_external_evidence_query_plans
BEGIN
  UPDATE se_external_search_operations
  SET status = 'INVALIDATED', wait_reason = NULL, terminal_reason = 'QUERY_PLAN_INVALIDATED',
      claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
      generation = generation + 1, updated_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER)
  WHERE (initial_plan_id = OLD.plan_id OR current_plan_id = OLD.plan_id)
    AND status IN ('QUEUED', 'SEARCHING', 'FETCHING', 'RECONCILING');
  UPDATE se_external_search_attempts
  SET input_snapshot_json = NULL, accepted_input_cut_json = NULL
  WHERE operation_id IN (
    SELECT operation_id FROM se_external_search_operations
    WHERE (initial_plan_id = OLD.plan_id OR current_plan_id = OLD.plan_id)
      AND status = 'INVALIDATED'
  );
END;

-- 06A only previewed client-declared allowance. It is not provider-verified 06B budget input.
UPDATE app_configuration_values
SET value_json = json_set(value_json, '$.confirmedCreditAllowance', json('null'))
WHERE key = 'p5.external_search_profile';

UPDATE sl_schema_metadata SET schema_version = 49
WHERE metadata_id = 1 AND schema_version = 48;
