-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF

PRAGMA legacy_alter_table = ON;
ALTER TABLE ct_model_call_facts RENAME TO ct_model_call_facts_v56;

CREATE TABLE ct_model_call_facts (
  fact_id TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('EXPOSURE', 'QUALIFICATION')),
  subject_id TEXT NOT NULL,
  call_kind TEXT NOT NULL CHECK (call_kind IN ('QUERY_INTERPRETATION', 'QUERY_EMBEDDING', 'RERANK', 'EVIDENCE_QA', 'QA_QUALIFICATION')),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  profile_id TEXT NOT NULL REFERENCES uc_cognition_model_profiles (profile_id),
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  destination_fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('SENT', 'COMPLETED', 'FAILED', 'UNKNOWN')),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  latency_ms REAL CHECK (latency_ms IS NULL OR latency_ms >= 0),
  error_code TEXT,
  sent_at_ms INTEGER NOT NULL,
  settled_at_ms INTEGER,
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > sent_at_ms),
  UNIQUE (subject_kind, subject_id, call_kind, ordinal),
  CHECK (call_kind <> 'QUERY_INTERPRETATION' OR (subject_kind = 'EXPOSURE' AND ordinal = 1)),
  CHECK ((state = 'SENT' AND settled_at_ms IS NULL)
    OR (state IN ('COMPLETED', 'FAILED', 'UNKNOWN') AND settled_at_ms IS NOT NULL))
);

INSERT INTO ct_model_call_facts SELECT * FROM ct_model_call_facts_v56;
DROP TABLE ct_model_call_facts_v56;

CREATE INDEX ct_model_call_facts_expiry ON ct_model_call_facts (expires_at_ms, fact_id);
CREATE INDEX ct_model_call_facts_subject ON ct_model_call_facts (subject_kind, subject_id, call_kind);

CREATE UNIQUE INDEX ct_query_interpretation_once ON ct_model_call_facts (subject_kind, subject_id) WHERE call_kind = 'QUERY_INTERPRETATION';


ALTER TABLE cg_judgment_review_opportunities RENAME TO cg_judgment_review_opportunities_v56;
CREATE TABLE cg_judgment_review_opportunities (
  opportunity_id TEXT PRIMARY KEY,
  identity_digest TEXT NOT NULL UNIQUE CHECK (length(identity_digest) = 64 AND identity_digest NOT GLOB '*[^0-9a-f]*'),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('JUDGMENT_REVISION', 'OUTCOME_REF', 'EPISODE', 'EXECUTION')),
  judgment_revision_id TEXT REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  outcome_owner TEXT CHECK (outcome_owner = 'SOURCE_EVIDENCE'),
  outcome_ref TEXT,
  problem_id TEXT REFERENCES cg_problem_threads (problem_id) ON DELETE CASCADE,
  episode_id TEXT REFERENCES cg_problem_episodes (episode_id) ON DELETE CASCADE,
  execution_id TEXT REFERENCES ac_executions (execution_id) ON DELETE CASCADE,
  question_intent_json TEXT CHECK (question_intent_json IS NULL OR (json_valid(question_intent_json) AND json_type(question_intent_json) = 'object' AND length(CAST(question_intent_json AS BLOB)) <= 16384)),
  question_json TEXT CHECK (question_json IS NULL OR (json_valid(question_json) AND json_type(question_json) = 'object' AND length(CAST(question_json AS BLOB)) <= 2048)),
  trigger_owner TEXT NOT NULL CHECK (trigger_owner IN ('SOURCE_EVIDENCE', 'COGNITION')),
  trigger_ref TEXT NOT NULL,
  trigger_generation INTEGER NOT NULL CHECK (trigger_generation >= 1),
  review_kind TEXT NOT NULL CHECK (review_kind IN ('MATERIAL_CHALLENGE', 'TASK_OUTCOME', 'TEMPORAL')),
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  applicability_digest TEXT NOT NULL CHECK (length(applicability_digest) = 64 AND applicability_digest NOT GLOB '*[^0-9a-f]*'),
  policy_version INTEGER NOT NULL CHECK (policy_version IN (1, 2)),
  state TEXT NOT NULL CHECK (state IN ('QUESTION_PENDING', 'PENDING', 'ELIGIBLE', 'DEFERRED', 'DELIVERY_UNCONFIRMED', 'OFFERED', 'ANSWERED', 'ANALYSIS_PENDING', 'COMPLETED', 'DISMISSED', 'EXPIRED', 'INVALIDATED')),
  reason TEXT,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  not_before_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  next_eligible_at_ms INTEGER,
  presentation_ref TEXT,
  answer_evidence_span_id TEXT,
  claim_token TEXT,
  lease_until_ms INTEGER,
  analysis_retry_at_ms INTEGER,
  model_attempt_state TEXT CHECK (model_attempt_state IN ('SEND_INTENT_DURABLE', 'SENT', 'SENT_UNKNOWN')),
  model_attempt_json TEXT CHECK (model_attempt_json IS NULL OR (json_valid(model_attempt_json) AND json_type(model_attempt_json) = 'object' AND length(CAST(model_attempt_json AS BLOB)) <= 8192)),
  model_settled_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK (state <> 'QUESTION_PENDING' OR (question_intent_json IS NOT NULL AND question_json IS NULL AND answer_evidence_span_id IS NULL)),
  CHECK (expires_at_ms > not_before_ms),
  CHECK ((target_kind = 'JUDGMENT_REVISION' AND judgment_revision_id IS NOT NULL AND outcome_owner IS NULL AND outcome_ref IS NULL AND review_kind IN ('MATERIAL_CHALLENGE', 'TEMPORAL') AND problem_id IS NULL AND episode_id IS NULL AND execution_id IS NULL)
      OR (target_kind = 'OUTCOME_REF' AND judgment_revision_id IS NULL AND outcome_owner = 'SOURCE_EVIDENCE' AND outcome_ref IS NOT NULL AND review_kind = 'TASK_OUTCOME' AND problem_id IS NULL AND episode_id IS NULL AND execution_id IS NULL)
      OR (target_kind IN ('EPISODE', 'EXECUTION') AND judgment_revision_id IS NULL AND outcome_owner IS NULL AND outcome_ref IS NULL AND problem_id IS NOT NULL AND episode_id IS NOT NULL AND execution_id IS NOT NULL AND review_kind = 'TASK_OUTCOME')),
  CHECK ((review_kind = 'TEMPORAL' AND trigger_owner = 'COGNITION') OR (review_kind <> 'TEMPORAL' AND trigger_owner = 'SOURCE_EVIDENCE')),
  CHECK ((state = 'DEFERRED') = (next_eligible_at_ms IS NOT NULL)),
  CHECK ((claim_token IS NULL) = (lease_until_ms IS NULL)),
  CHECK (claim_token IS NULL OR state IN ('QUESTION_PENDING', 'ANALYSIS_PENDING')),
  CHECK ((model_attempt_state IS NULL) = (model_attempt_json IS NULL)),
  CHECK ((model_attempt_state IN ('SENT', 'SENT_UNKNOWN')) = (model_settled_at_ms IS NOT NULL)),
  CHECK (state NOT IN ('DELIVERY_UNCONFIRMED', 'OFFERED', 'ANSWERED', 'ANALYSIS_PENDING', 'COMPLETED') OR presentation_ref IS NOT NULL),
  CHECK (state NOT IN ('ANSWERED', 'ANALYSIS_PENDING', 'COMPLETED') OR answer_evidence_span_id IS NOT NULL)
);

INSERT INTO cg_judgment_review_opportunities (opportunity_id, identity_digest, target_kind, judgment_revision_id, outcome_owner, outcome_ref, trigger_owner, trigger_ref, trigger_generation, review_kind, restore_epoch, applicability_digest, policy_version, state, reason, generation, not_before_ms, expires_at_ms, next_eligible_at_ms, presentation_ref, answer_evidence_span_id, claim_token, lease_until_ms, analysis_retry_at_ms, model_attempt_state, model_attempt_json, model_settled_at_ms, created_at_ms, updated_at_ms)
SELECT opportunity_id, identity_digest, target_kind, judgment_revision_id, outcome_owner, outcome_ref, trigger_owner, trigger_ref, trigger_generation, review_kind, restore_epoch, applicability_digest, policy_version, state, reason, generation, not_before_ms, expires_at_ms, next_eligible_at_ms, presentation_ref, answer_evidence_span_id, claim_token, lease_until_ms, analysis_retry_at_ms, model_attempt_state, model_attempt_json, model_settled_at_ms, created_at_ms, updated_at_ms FROM cg_judgment_review_opportunities_v56;
DROP TABLE cg_judgment_review_opportunities_v56;
UPDATE cg_judgment_review_opportunities SET state = 'INVALIDATED', reason = 'REVIEW_QUESTION_POLICY_CHANGED', generation = generation + 1, next_eligible_at_ms = NULL
WHERE state IN ('PENDING', 'ELIGIBLE', 'DEFERRED', 'DELIVERY_UNCONFIRMED', 'OFFERED');

CREATE INDEX cg_judgment_review_due ON cg_judgment_review_opportunities (state, next_eligible_at_ms, not_before_ms, expires_at_ms);
CREATE INDEX cg_judgment_review_target ON cg_judgment_review_opportunities (judgment_revision_id, state);

CREATE UNIQUE INDEX cg_review_task_once ON cg_judgment_review_opportunities (episode_id, target_kind) WHERE target_kind IN ('EPISODE', 'EXECUTION');

PRAGMA legacy_alter_table = OFF;

-- Preserve the original Context owner and admit the local no-synthesis result.

PRAGMA legacy_alter_table = ON;

ALTER TABLE ct_context_packs RENAME TO ct_context_packs_v56;

CREATE TABLE "ct_context_packs" (
  pack_id TEXT PRIMARY KEY,
  pack_identity TEXT NOT NULL UNIQUE,
  request_identity TEXT NOT NULL UNIQUE,
  consumer_kind TEXT NOT NULL DEFAULT 'AGENT_RUN' CHECK (consumer_kind IN ('AGENT_RUN', 'WORKSHOP_ANALYSIS')),
  command_id TEXT REFERENCES se_user_command_receipts (command_id),
  problem_id TEXT REFERENCES cg_problem_threads (problem_id),
  execution_id TEXT REFERENCES ac_executions (execution_id),
  run_id TEXT,
  exposure_id TEXT UNIQUE,
  agent_registration_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT,
  agent_session_generation INTEGER CHECK (agent_session_generation >= 1),
  native_session_id TEXT,
  native_turn_id TEXT,
  context_permission_generation INTEGER CHECK (context_permission_generation >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  cognition_watermark INTEGER NOT NULL CHECK (cognition_watermark >= 0),
  renderer_version TEXT NOT NULL,
  rendered_content TEXT NOT NULL,
  truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
  evaluated_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  invalidated_at_ms INTEGER,
  invalidation_reason TEXT,
  legacy INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0, 1)),
  evidence_answer_state TEXT NOT NULL DEFAULT 'UNAVAILABLE_HISTORICAL' CHECK (evidence_answer_state IN (
    'ANSWER', 'ABSTAIN', 'EVIDENCE_LIST_ONLY', 'UNAVAILABLE_HISTORICAL'
  )),
  evidence_answer_reason_code TEXT CHECK (evidence_answer_reason_code IS NULL OR evidence_answer_reason_code IN (
    'INSUFFICIENT_EVIDENCE', 'NO_EVIDENCE', 'QUESTION_UNAVAILABLE',
    'PROFILE_UNAVAILABLE', 'PERMISSION_REQUIRED', 'QUALIFICATION_REQUIRED',
    'QUALIFICATION_EXPIRED', 'OWNER_STALE', 'OUTPUT_BUDGET', 'MODEL_FAILURE', 'SYNTHESIS_NOT_REQUESTED'
  )),
  evidence_qualification_id TEXT,
  evidence_binding_digest TEXT CHECK (evidence_binding_digest IS NULL OR (
    length(evidence_binding_digest) = 64 AND evidence_binding_digest NOT GLOB '*[^0-9a-f]*'
  )),
  evidence_retrieval_mode TEXT CHECK (evidence_retrieval_mode IS NULL OR (
    evidence_retrieval_mode GLOB 'L[01]V[01]N[01]R[01]' AND length(evidence_retrieval_mode) = 8
  )),
  evidence_permission_id TEXT,
  evidence_permission_generation INTEGER CHECK (evidence_permission_generation IS NULL OR evidence_permission_generation >= 1)
, expires_at_ms INTEGER,
  CHECK (
    (consumer_kind = 'AGENT_RUN' AND command_id IS NULL AND problem_id IS NULL AND execution_id IS NULL
      AND run_id IS NOT NULL AND exposure_id IS NOT NULL AND agent_registration_id IS NOT NULL
      AND connector_installation_id IS NOT NULL AND agent_session_generation IS NOT NULL
      AND native_session_id IS NOT NULL AND native_turn_id IS NOT NULL
      AND context_permission_generation IS NOT NULL)
    OR
    (consumer_kind = 'WORKSHOP_ANALYSIS' AND command_id IS NOT NULL AND problem_id IS NOT NULL
      AND execution_id IS NOT NULL AND run_id IS NULL AND exposure_id IS NULL
      AND agent_registration_id IS NULL AND connector_installation_id IS NULL
      AND agent_session_generation IS NULL AND native_session_id IS NULL
      AND native_turn_id IS NULL AND context_permission_generation IS NULL)
  )
);

INSERT INTO ct_context_packs (pack_id, pack_identity, request_identity, consumer_kind, command_id, problem_id, execution_id, run_id, exposure_id, agent_registration_id, connector_installation_id, agent_session_generation, native_session_id, native_turn_id, context_permission_generation, deletion_generation_observed, cognition_watermark, renderer_version, rendered_content, truncated, evaluated_at_ms, created_at_ms, invalidated_at_ms, invalidation_reason, legacy, evidence_answer_state, evidence_answer_reason_code, evidence_qualification_id, evidence_binding_digest, evidence_retrieval_mode, evidence_permission_id, evidence_permission_generation, expires_at_ms) SELECT pack_id, pack_identity, request_identity, consumer_kind, command_id, problem_id, execution_id, run_id, exposure_id, agent_registration_id, connector_installation_id, agent_session_generation, native_session_id, native_turn_id, context_permission_generation, deletion_generation_observed, cognition_watermark, renderer_version, rendered_content, truncated, evaluated_at_ms, created_at_ms, invalidated_at_ms, invalidation_reason, legacy, evidence_answer_state, evidence_answer_reason_code, evidence_qualification_id, evidence_binding_digest, evidence_retrieval_mode, evidence_permission_id, evidence_permission_generation, expires_at_ms FROM ct_context_packs_v56;

DROP TABLE ct_context_packs_v56;

CREATE INDEX ct_context_packs_expiry ON ct_context_packs (expires_at_ms, pack_id);

CREATE INDEX ct_context_packs_retention ON ct_context_packs (created_at_ms, pack_id);

CREATE INDEX ct_context_packs_run_idx ON ct_context_packs (run_id, created_at_ms, pack_id);

CREATE INDEX ct_context_packs_workshop ON ct_context_packs (execution_id, created_at_ms DESC, pack_id) WHERE consumer_kind = 'WORKSHOP_ANALYSIS';

CREATE TRIGGER ct_context_packs_evidence_answer_immutable
BEFORE UPDATE OF evidence_answer_state, evidence_answer_reason_code,
  evidence_qualification_id, evidence_binding_digest, evidence_retrieval_mode,
  evidence_permission_id, evidence_permission_generation ON ct_context_packs
BEGIN
  SELECT RAISE(ABORT, 'Context Evidence Answer state is immutable');
END;

CREATE TRIGGER ct_context_packs_exact_evidence_qualification
BEFORE INSERT ON ct_context_packs
WHEN NEW.evidence_answer_state IN ('ANSWER', 'ABSTAIN') AND NOT EXISTS (
  SELECT 1 FROM ct_evidence_qa_qualifications AS qualification
  WHERE qualification.qualification_id = NEW.evidence_qualification_id
    AND qualification.binding_digest = NEW.evidence_binding_digest
    AND qualification.retrieval_mode = NEW.evidence_retrieval_mode
)
BEGIN
  SELECT RAISE(ABORT, 'Context Evidence Answer qualification does not match');
END;

CREATE TRIGGER ct_context_packs_fixed_expiry
BEFORE INSERT ON ct_context_packs
WHEN NEW.expires_at_ms IS NULL OR NEW.expires_at_ms <= NEW.created_at_ms
BEGIN SELECT RAISE(ABORT, 'Context Pack requires a fixed expiry'); END;

CREATE TRIGGER ct_context_packs_live_evidence_answer
BEFORE INSERT ON ct_context_packs
WHEN NEW.evidence_answer_state = 'UNAVAILABLE_HISTORICAL' OR NOT (
  (NEW.evidence_answer_state = 'ANSWER'
    AND NEW.evidence_answer_reason_code IS NULL
    AND NEW.evidence_qualification_id IS NOT NULL
    AND NEW.evidence_binding_digest IS NOT NULL
    AND NEW.evidence_retrieval_mode IS NOT NULL
    AND NEW.evidence_permission_id IS NOT NULL
    AND NEW.evidence_permission_generation IS NOT NULL)
  OR
  (NEW.evidence_answer_state = 'ABSTAIN'
    AND NEW.evidence_answer_reason_code = 'INSUFFICIENT_EVIDENCE'
    AND NEW.evidence_qualification_id IS NOT NULL
    AND NEW.evidence_binding_digest IS NOT NULL
    AND NEW.evidence_retrieval_mode IS NOT NULL
    AND NEW.evidence_permission_id IS NOT NULL
    AND NEW.evidence_permission_generation IS NOT NULL)
  OR
  (NEW.evidence_answer_state = 'EVIDENCE_LIST_ONLY'
    AND NEW.evidence_answer_reason_code IS NOT NULL
    AND NEW.evidence_answer_reason_code <> 'INSUFFICIENT_EVIDENCE'
    AND NEW.evidence_qualification_id IS NULL
    AND NEW.evidence_binding_digest IS NULL
    AND NEW.evidence_retrieval_mode IS NULL
    AND NEW.evidence_permission_id IS NULL
    AND NEW.evidence_permission_generation IS NULL)
)
BEGIN
  SELECT RAISE(ABORT, 'invalid live Context Evidence Answer state');
END;

CREATE TRIGGER ct_p5_decision_binding_invalidated AFTER UPDATE OF invalidated_at_ms ON ct_context_packs
WHEN NEW.invalidated_at_ms IS NOT NULL
BEGIN
  UPDATE ct_p5_decision_pack_bindings SET invalidated_at_ms = NEW.invalidated_at_ms WHERE pack_id = NEW.pack_id;
END;

PRAGMA legacy_alter_table = OFF;

UPDATE sl_schema_metadata SET schema_version = 57 WHERE metadata_id = 1;
