-- F1-05: explicit Cognition commands and MODEL owner work.
--
-- cg_operations is the single durable state/claim/lease/retry truth of MODEL
-- work (there is no generic job table and no second receipt). The fixed
-- operation state machine is
--   received -> waiting_for_evidence | target_resolved -> interpreting
--   -> retry_pending | applying
--   -> completed | needs_target | needs_scope | blocked_model_setup
--      | blocked_permission | conflict | failed | discarded_deleted_generation
-- and the explicit command's final result projects from the operation's
-- terminal state. cg_model_calls records only ids, the consumed budget,
-- latency, status and the error code — never prompt or model content.
--
-- Proposal identity (source revision + normalized span set + statement
-- digest + type + effective scope + temporal validity) is the single dedupe
-- truth; it never contains a channel, request id or model call id. The
-- explicit command idempotency key is scoped to its channel.

-- Predecessor shape guard: the v21 inbox carries claim columns and the
-- lifecycle operations are generalized, and no cg_* table exists yet.
CREATE TEMP TABLE migration_0022_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0022_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM pragma_table_info('lag_connector_inbox') WHERE name = 'claim_token')
  AND EXISTS (SELECT 1 FROM pragma_table_info('dl_lifecycle_operations') WHERE name = 'operation_kind')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cg_operations')
  THEN 1 ELSE 0 END;

DROP TABLE migration_0022_predecessor_guard;

-- One trigger per operation. Target/context span refs are resolved id lists
-- (JSON arrays of {evidenceSpanId, sourceRevisionId, sourceId}); command,
-- target and context spans stay separate and context spans never become
-- confirmed content by themselves.
CREATE TABLE cg_triggers (
  trigger_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('EXPLICIT_COMMAND', 'AUTOMATIC_WINDOW', 'USER_REVISION')),
  source_revision_id TEXT,
  target_span_refs_json TEXT,
  context_span_refs_json TEXT,
  observed_deletion_generation INTEGER NOT NULL CHECK (observed_deletion_generation >= 0),
  processor_version TEXT NOT NULL,
  priority INTEGER NOT NULL CHECK (priority >= 0),
  created_at_ms INTEGER NOT NULL
);

-- The only durable MODEL work truth. Terminal states carry terminal_at_ms and
-- no live claim; claim fields are all-present or all-absent; retry_pending
-- and waiting_for_evidence always carry their next run, and only
-- waiting_for_evidence carries its bounded wait deadline.
CREATE TABLE cg_operations (
  operation_id TEXT PRIMARY KEY,
  trigger_id TEXT NOT NULL UNIQUE REFERENCES cg_triggers (trigger_id),
  state TEXT NOT NULL CHECK (state IN (
    'received', 'waiting_for_evidence', 'target_resolved', 'interpreting',
    'retry_pending', 'applying', 'completed', 'needs_target', 'needs_scope',
    'blocked_model_setup', 'blocked_permission', 'conflict', 'failed',
    'discarded_deleted_generation'
  )),
  input_digest TEXT NOT NULL,
  permission_snapshot_json TEXT,
  interpretation_rounds INTEGER NOT NULL DEFAULT 0 CHECK (interpretation_rounds >= 0),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  next_run_at_ms INTEGER,
  waiting_deadline_ms INTEGER,
  last_error_code TEXT,
  claim_token TEXT,
  claimed_at_ms INTEGER,
  lease_until_ms INTEGER,
  result_revision_id TEXT,
  failure_code TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  terminal_at_ms INTEGER,
  CHECK (
    (claim_token IS NULL AND claimed_at_ms IS NULL AND lease_until_ms IS NULL)
    OR (claim_token IS NOT NULL AND claimed_at_ms IS NOT NULL AND lease_until_ms IS NOT NULL)
  ),
  CHECK (
    (state IN ('completed', 'needs_target', 'needs_scope', 'blocked_model_setup',
               'blocked_permission', 'conflict', 'failed', 'discarded_deleted_generation')
      AND terminal_at_ms IS NOT NULL AND claim_token IS NULL)
    OR
    (state IN ('received', 'waiting_for_evidence', 'target_resolved', 'interpreting',
               'retry_pending', 'applying')
      AND terminal_at_ms IS NULL)
  ),
  CHECK (
    (state IN ('retry_pending', 'waiting_for_evidence') AND next_run_at_ms IS NOT NULL)
    OR (state NOT IN ('retry_pending', 'waiting_for_evidence'))
  ),
  CHECK ((state = 'waiting_for_evidence') = (waiting_deadline_ms IS NOT NULL)),
  CHECK (state <> 'failed' OR failure_code IS NOT NULL)
);

CREATE INDEX cg_operations_due
  ON cg_operations (state, next_run_at_ms, created_at_ms)
  WHERE state IN ('received', 'waiting_for_evidence', 'retry_pending');

CREATE INDEX cg_operations_lease_recovery
  ON cg_operations (lease_until_ms)
  WHERE claim_token IS NOT NULL;

-- The explicit command record and its single final-result projection (there
-- is no second result table). v10 already enumerates CORRECT/FORGET/
-- CHANGE_SCOPE on the wire so F1-10 does not break it; F1-05 never persists
-- them (OPERATION_NOT_AVAILABLE with zero writes). The command text is the
-- user-authored command itself, not telemetry. The idempotency key is unique
-- per channel; cross-channel convergence happens through proposal identity.
CREATE TABLE cg_explicit_commands (
  command_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE REFERENCES cg_operations (operation_id),
  channel TEXT NOT NULL CHECK (channel IN ('BROWSER', 'MCP', 'HOOK')),
  command_kind TEXT NOT NULL CHECK (command_kind IN ('REMEMBER', 'DISTILL', 'CORRECT', 'FORGET', 'CHANGE_SCOPE')),
  command_text TEXT NOT NULL,
  project_id TEXT REFERENCES uc_projects (project_id),
  caller_idempotency_key TEXT NOT NULL,
  agent_registration_id TEXT,
  target_hint_json TEXT,
  final_result TEXT CHECK (final_result IN (
    'SAVED', 'SAVED_WITH_LIMITS', 'NO_CHANGE', 'NEEDS_TARGET', 'NEEDS_SCOPE',
    'MODEL_SETUP_REQUIRED', 'MODEL_PERMISSION_REQUIRED', 'CONFLICT_RETRY_REQUIRED',
    'REFUSED', 'FAILED'
  )),
  final_cognition_id TEXT,
  final_detail_code TEXT,
  notification_delivered_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  finalized_at_ms INTEGER,
  UNIQUE (channel, caller_idempotency_key),
  CHECK ((final_result IS NULL) = (finalized_at_ms IS NULL)),
  CHECK (final_result IS NULL OR final_result = 'NEEDS_SCOPE' OR project_id IS NOT NULL),
  CHECK (
    (channel = 'BROWSER' AND agent_registration_id IS NULL)
    OR (channel IN ('MCP', 'HOOK') AND agent_registration_id IS NOT NULL)
  )
);

-- Model-produced interpretation candidates (one round = one logical model
-- call). The model may only reference the span/revision ids the request
-- listed; the owner re-validates every id before anything here is written.
CREATE TABLE cg_interpretations (
  interpretation_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id),
  model_call_id TEXT NOT NULL,
  round_no INTEGER NOT NULL CHECK (round_no >= 1),
  statement TEXT NOT NULL,
  proposed_type TEXT NOT NULL CHECK (proposed_type IN (
    'UserPreference', 'UserDirective', 'ProjectDecision', 'UserBelief',
    'WorldClaim', 'OperationalLearning', 'ProcedureHypothesis'
  )),
  proposed_scope TEXT NOT NULL CHECK (proposed_scope IN ('TASK_LOCAL', 'PROJECT', 'PROJECT_AGENT', 'USER_GLOBAL')),
  proposed_allowed_influence_json TEXT NOT NULL,
  persistence TEXT NOT NULL CHECK (persistence IN ('DURABLE', 'TASK_LOCAL')),
  temporal_validity TEXT NOT NULL CHECK (temporal_validity IN ('STANDING')),
  uncertainty TEXT NOT NULL CHECK (uncertainty IN ('LOW', 'MEDIUM', 'HIGH')),
  target_span_refs_json TEXT NOT NULL,
  source_revision_refs_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX cg_interpretations_operation ON cg_interpretations (operation_id);

-- One proposal per interpreted candidate, keyed by its channel-independent
-- identity. Disposition records the honest outcome; a COMMITTED proposal
-- carries the cognition it produced.
CREATE TABLE cg_proposals (
  proposal_id TEXT PRIMARY KEY,
  proposal_identity TEXT NOT NULL UNIQUE,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id),
  canonical_statement TEXT NOT NULL,
  statement_digest TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN (
    'UserPreference', 'UserDirective', 'ProjectDecision', 'UserBelief',
    'WorldClaim', 'OperationalLearning', 'ProcedureHypothesis'
  )),
  effective_scope TEXT NOT NULL CHECK (effective_scope IN ('PROJECT', 'PROJECT_AGENT', 'USER_GLOBAL')),
  scope_project_id TEXT NOT NULL,
  scope_agent_registration_id TEXT,
  effective_allowed_influence_json TEXT NOT NULL,
  temporal_validity TEXT NOT NULL CHECK (temporal_validity IN ('STANDING')),
  disposition TEXT NOT NULL CHECK (disposition IN ('COMMITTED', 'NO_CHANGE_IDEMPOTENT', 'DEFERRED')),
  cognition_id TEXT,
  created_at_ms INTEGER NOT NULL,
  CHECK ((disposition = 'COMMITTED') = (cognition_id IS NOT NULL)),
  CHECK (
    (effective_scope = 'PROJECT_AGENT') = (scope_agent_registration_id IS NOT NULL)
  )
);

CREATE INDEX cg_proposals_operation ON cg_proposals (operation_id);

-- current_revision_id is the only current-head truth; there is no current
-- projection table. Head updates are CAS at the owner layer.
CREATE TABLE cg_cognitions (
  cognition_id TEXT PRIMARY KEY,
  current_revision_id TEXT NOT NULL UNIQUE,
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('ACTIVE', 'WITHDRAWN')),
  created_at_ms INTEGER NOT NULL
);

-- Revisions are immutable; a real privacy delete may erase the payload later
-- (F1-10) while keeping the minimal id/deleted/reason columns.
CREATE TABLE cg_revisions (
  cognitive_revision_id TEXT PRIMARY KEY,
  cognition_id TEXT NOT NULL REFERENCES cg_cognitions (cognition_id),
  revision_no INTEGER NOT NULL CHECK (revision_no >= 1),
  statement TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN (
    'UserPreference', 'UserDirective', 'ProjectDecision', 'UserBelief',
    'WorldClaim', 'OperationalLearning', 'ProcedureHypothesis'
  )),
  effective_scope TEXT NOT NULL CHECK (effective_scope IN ('PROJECT', 'PROJECT_AGENT', 'USER_GLOBAL')),
  scope_project_id TEXT NOT NULL,
  scope_agent_registration_id TEXT,
  allowed_influence_json TEXT NOT NULL,
  temporal_validity TEXT NOT NULL CHECK (temporal_validity IN ('STANDING')),
  uncertainty TEXT NOT NULL CHECK (uncertainty IN ('LOW', 'MEDIUM', 'HIGH')),
  assertion TEXT NOT NULL CHECK (assertion IN ('USER_CONFIRMED', 'AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED')),
  created_by_operation_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  deleted_at_ms INTEGER,
  delete_reason_code TEXT,
  UNIQUE (cognition_id, revision_no),
  CHECK ((deleted_at_ms IS NULL) = (delete_reason_code IS NULL)),
  CHECK (
    (effective_scope = 'PROJECT_AGENT') = (scope_agent_registration_id IS NOT NULL)
  )
);

CREATE INDEX cg_revisions_head ON cg_revisions (cognition_id, revision_no);

-- Evidence links of one revision. BASIS spans are the confirmed content the
-- revision stands on; SUPPORT spans join with their real consumer.
CREATE TABLE cg_revision_evidence (
  cognitive_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  evidence_span_id TEXT NOT NULL,
  source_revision_id TEXT NOT NULL,
  link_role TEXT NOT NULL CHECK (link_role IN ('BASIS', 'SUPPORT')),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  PRIMARY KEY (cognitive_revision_id, evidence_span_id, link_role)
);

-- Only ids, the consumed shared budget, latency, status and the error code.
-- No prompt, command, span or model body ever enters this table.
CREATE TABLE cg_model_calls (
  model_call_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id),
  round_no INTEGER NOT NULL CHECK (round_no >= 1),
  http_attempts INTEGER NOT NULL CHECK (http_attempts >= 0),
  repair_used INTEGER NOT NULL CHECK (repair_used IN (0, 1)),
  latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
  status TEXT NOT NULL CHECK (status IN ('SUCCEEDED', 'TRANSIENT_FAILURE', 'PERMANENT_FAILURE', 'ABORTED')),
  error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  CHECK ((status = 'SUCCEEDED') = (error_code IS NULL))
);

CREATE INDEX cg_model_calls_operation ON cg_model_calls (operation_id);

-- The migration must leave the database referentially intact.
CREATE TABLE migration_0022_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0022_integrity_guard (valid)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check) THEN 1 ELSE 0 END;

DROP TABLE migration_0022_integrity_guard;
