CREATE TABLE sl_schema_metadata (
  metadata_id INTEGER PRIMARY KEY CHECK (metadata_id = 1),
  schema_family TEXT NOT NULL CHECK (schema_family = 'sapilume-global-v1'),
  payload_kind TEXT NOT NULL CHECK (payload_kind = 'RUNTIME'),
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  restore_epoch INTEGER NOT NULL DEFAULT 0 CHECK (restore_epoch >= 0),
  created_at_ms INTEGER NOT NULL
);
INSERT INTO sl_schema_metadata (
  metadata_id, schema_family, payload_kind, schema_version, restore_epoch, created_at_ms
) VALUES (
  1, 'sapilume-global-v1', 'RUNTIME', 1, 0,
  CAST(unixepoch('subsec') * 1000 AS INTEGER)
);

CREATE TABLE sl_schema_migrations (
  version INTEGER PRIMARY KEY CHECK (version >= 1),
  name TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 = lower(sha256)),
  applied_at_ms INTEGER NOT NULL
);

CREATE TABLE app_installations (
  installation_id TEXT PRIMARY KEY,
  control_center_port INTEGER NOT NULL CHECK (control_center_port BETWEEN 1 AND 65535),
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE app_web_sessions (
  session_id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  csrf_token_hash TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER NOT NULL,
  CHECK (expires_at_ms > created_at_ms)
);

CREATE TABLE app_activity_log (
  entry_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX app_activity_log_time ON app_activity_log (created_at_ms, entry_id);

CREATE TABLE app_needs_attention (
  issue_id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  object_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'dismissed', 'resolved')),
  detail TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (code, object_key)
);

CREATE TABLE app_configuration_values (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE app_configuration_revisions (
  revision_id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  previous_value_json TEXT CHECK (previous_value_json IS NULL OR json_valid(previous_value_json)),
  value_json TEXT CHECK (value_json IS NULL OR json_valid(value_json)),
  expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
  applied_revision INTEGER NOT NULL CHECK (applied_revision >= 0),
  apply_mode TEXT NOT NULL CHECK (
    apply_mode IN ('HOT', 'NEXT_RUN', 'NEXT_OPERATION', 'REBUILD_REQUIRED', 'RESTART_REQUIRED')
  ),
  result TEXT NOT NULL CHECK (result IN ('applied', 'rejected')),
  reason_code TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX app_configuration_revisions_key
  ON app_configuration_revisions (key, created_at_ms, revision_id);

CREATE TABLE uc_users (
  user_id TEXT PRIMARY KEY,
  locale TEXT CHECK (locale IS NULL OR locale IN ('zh', 'en')),
  onboarding_step TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX uc_users_singleton ON uc_users ((1));

CREATE TABLE uc_agent_registrations (
  agent_registration_id TEXT PRIMARY KEY,
  agent_type TEXT NOT NULL,
  agent_instance_key TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (agent_type, agent_instance_key)
);

CREATE TABLE uc_agent_connection_preferences (
  agent_registration_id TEXT PRIMARY KEY
    REFERENCES uc_agent_registrations (agent_registration_id) ON DELETE CASCADE,
  preference TEXT NOT NULL CHECK (preference IN ('enabled', 'disabled')),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE uc_local_agent_bindings (
  binding_id TEXT PRIMARY KEY,
  agent_registration_id TEXT NOT NULL
    REFERENCES uc_agent_registrations (agent_registration_id),
  agent_installation_id TEXT NOT NULL,
  keychain_account TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  observed_plugin_definition_digest TEXT,
  created_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  UNIQUE (agent_registration_id, agent_installation_id, binding_id),
  CHECK ((status = 'revoked') = (revoked_at_ms IS NOT NULL))
);
CREATE UNIQUE INDEX uc_local_agent_bindings_active
  ON uc_local_agent_bindings (agent_registration_id) WHERE status = 'active';

CREATE TABLE uc_cognition_model_profiles (
  profile_id TEXT PRIMARY KEY,
  adapter_kind TEXT NOT NULL CHECK (adapter_kind = 'OPENAI_COMPATIBLE'),
  endpoint_url TEXT NOT NULL,
  model_id TEXT NOT NULL,
  processing_location TEXT NOT NULL CHECK (processing_location IN ('LOCAL', 'REMOTE')),
  credential_ref TEXT,
  credential_fingerprint TEXT,
  input_budget_tokens INTEGER NOT NULL CHECK (input_budget_tokens > 0),
  output_budget_tokens INTEGER NOT NULL CHECK (output_budget_tokens > 0),
  state TEXT NOT NULL CHECK (state IN ('candidate', 'verified', 'active', 'retired')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK ((credential_ref IS NULL) = (credential_fingerprint IS NULL))
);
CREATE UNIQUE INDEX uc_cognition_model_profiles_single_active
  ON uc_cognition_model_profiles (state) WHERE state = 'active';

CREATE TABLE uc_credential_cleanup_operations (
  cleanup_id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  account TEXT NOT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind = 'MODEL_PROFILE'),
  owner_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'CLAIMED', 'COMPLETED', 'FAILED')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  lease_until_ms INTEGER,
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  UNIQUE (service, account),
  CHECK ((status = 'CLAIMED') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL)),
  CHECK ((status = 'COMPLETED') = (completed_at_ms IS NOT NULL))
);
CREATE INDEX uc_credential_cleanup_due
  ON uc_credential_cleanup_operations (status, due_at_ms, cleanup_id);

CREATE TABLE dl_data_use_generations (
  use_kind TEXT PRIMARY KEY CHECK (
    use_kind IN ('NEW_CONVERSATION_CAPTURE', 'NEW_FILE_IMPORT', 'MODEL_PROCESSING', 'CONTEXT_DELIVERY')
  ),
  current_generation INTEGER NOT NULL CHECK (current_generation >= 0),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE dl_data_use_grants (
  permission_id TEXT PRIMARY KEY,
  use_kind TEXT NOT NULL REFERENCES dl_data_use_generations (use_kind),
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  agent_registration_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  source_id TEXT REFERENCES se_sources (source_id),
  operation_id TEXT,
  processing_location TEXT CHECK (processing_location IN ('LOCAL', 'REMOTE')),
  provider_id TEXT,
  profile_generation INTEGER CHECK (profile_generation IS NULL OR profile_generation >= 1),
  state TEXT NOT NULL CHECK (state IN ('granted', 'revoked')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  retention_policy TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX dl_data_use_grants_matching
  ON dl_data_use_grants (use_kind, state, user_id, agent_registration_id, source_id, operation_id);

CREATE TABLE dl_deletion_generations (
  target_type TEXT NOT NULL,
  target_key TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (target_type, target_key)
);

CREATE TABLE dl_deletion_tombstones (
  tombstone_id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL,
  target_key TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  source_generation INTEGER CHECK (source_generation IS NULL OR source_generation >= 1),
  source_id TEXT REFERENCES se_sources (source_id),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (target_type, target_key)
);

CREATE TABLE dl_lifecycle_operations (
  operation_id TEXT PRIMARY KEY,
  operation_kind TEXT NOT NULL CHECK (
    operation_kind IN ('DELETE_SOURCE_KEEP_COGNITION', 'DELETE_AGENT_DATA', 'REVOKE_DATA_USE')
  ),
  target_type TEXT NOT NULL,
  target_key TEXT NOT NULL,
  source_id TEXT REFERENCES se_sources (source_id),
  data_use_kind TEXT,
  agent_registration_id TEXT,
  connector_installation_id TEXT,
  native_session_id TEXT,
  native_turn_id TEXT,
  deletion_generation INTEGER CHECK (deletion_generation IS NULL OR deletion_generation >= 1),
  source_generation INTEGER CHECK (source_generation IS NULL OR source_generation >= 1),
  permission_generation INTEGER CHECK (permission_generation IS NULL OR permission_generation >= 0),
  status TEXT NOT NULL CHECK (status IN ('WAITING', 'PARTIAL', 'FAILED', 'COMPLETED')),
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  failed_at_ms INTEGER,
  CHECK ((status = 'COMPLETED') = (completed_at_ms IS NOT NULL)),
  CHECK ((status = 'FAILED') = (failed_at_ms IS NOT NULL))
);

CREATE TABLE dl_lifecycle_participant_results (
  operation_id TEXT NOT NULL
    REFERENCES dl_lifecycle_operations (operation_id) ON DELETE CASCADE,
  participant_name TEXT NOT NULL,
  participant_order INTEGER NOT NULL CHECK (participant_order >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  due_at_ms INTEGER NOT NULL,
  last_error_code TEXT,
  claim_token TEXT,
  lease_until_ms INTEGER,
  completed_at_ms INTEGER,
  failed_at_ms INTEGER,
  PRIMARY KEY (operation_id, participant_name),
  CHECK ((status = 'processing') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL))
);
CREATE INDEX dl_lifecycle_participants_due
  ON dl_lifecycle_participant_results (status, due_at_ms, participant_order, operation_id);

CREATE INDEX dl_lifecycle_operations_source
  ON dl_lifecycle_operations (source_id, created_at_ms DESC, operation_id DESC);

CREATE TABLE se_sources (
  source_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  source_kind TEXT NOT NULL CHECK (
    source_kind IN ('AGENT_CONVERSATION', 'FILE', 'VERIFIED_OBSERVATION', 'USER_COMMAND')
  ),
  stable_origin_key BLOB NOT NULL,
  origin_agent_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT,
  native_session_id TEXT,
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  lifecycle_state TEXT NOT NULL CHECK (
    lifecycle_state IN ('ACTIVE', 'DELETE_PENDING', 'CONTENT_REMOVED')
  ),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (user_id, source_kind, stable_origin_key)
);

CREATE TABLE se_source_organizations (
  source_id TEXT PRIMARY KEY REFERENCES se_sources (source_id) ON DELETE CASCADE,
  display_name TEXT,
  observed_path_hint TEXT,
  organization_revision INTEGER NOT NULL CHECK (organization_revision >= 1),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE se_content_objects (
  content_id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
  payload BLOB,
  created_at_ms INTEGER NOT NULL,
  removed_at_ms INTEGER,
  CHECK ((payload IS NULL) = (removed_at_ms IS NOT NULL))
);

CREATE TABLE se_source_revisions (
  source_revision_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  parent_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  revision_seq INTEGER NOT NULL CHECK (revision_seq >= 1),
  revision_kind TEXT NOT NULL CHECK (
    revision_kind IN (
      'USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED', 'FILE_IMPORTED',
      'VERIFIED_OBSERVATION_RECORDED', 'USER_COMMAND_RECORDED'
    )
  ),
  completeness TEXT NOT NULL CHECK (completeness IN ('COMPLETE', 'PARTIAL')),
  content_id TEXT REFERENCES se_content_objects (content_id),
  cwd_hint TEXT,
  native_turn_id TEXT,
  permission_generation_observed INTEGER NOT NULL CHECK (permission_generation_observed >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  occurred_at_ms INTEGER,
  captured_at_ms INTEGER,
  committed_at_ms INTEGER NOT NULL,
  UNIQUE (source_id, revision_seq)
);

CREATE TABLE se_evidence (
  evidence_id TEXT PRIMARY KEY,
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  role TEXT NOT NULL CHECK (role IN ('USER', 'AGENT_GENERATED', 'DOCUMENT', 'OBSERVATION', 'COMMAND')),
  fragment_ordinal INTEGER NOT NULL CHECK (fragment_ordinal >= 0),
  agent_registration_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (source_revision_id, fragment_ordinal)
);

CREATE TABLE se_evidence_spans (
  evidence_span_id TEXT PRIMARY KEY,
  evidence_id TEXT NOT NULL REFERENCES se_evidence (evidence_id),
  start_utf8_byte INTEGER NOT NULL CHECK (start_utf8_byte >= 0),
  end_utf8_byte INTEGER NOT NULL CHECK (end_utf8_byte > start_utf8_byte),
  quote_sha256 TEXT NOT NULL CHECK (length(quote_sha256) = 64),
  line_start INTEGER CHECK (line_start IS NULL OR line_start >= 1),
  line_end INTEGER CHECK (line_end IS NULL OR line_end >= line_start),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (evidence_id, start_utf8_byte, end_utf8_byte)
);

CREATE TABLE se_connector_turns (
  connector_turn_id TEXT PRIMARY KEY,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  event_kind TEXT NOT NULL CHECK (
    event_kind IN ('USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED')
  ),
  agent_session_generation_observed INTEGER NOT NULL CHECK (agent_session_generation_observed >= 1),
  permission_generation_observed INTEGER NOT NULL CHECK (permission_generation_observed >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  stop_cycle INTEGER CHECK (stop_cycle IS NULL OR stop_cycle >= 1),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
  cwd_hint TEXT,
  stop_hook_active INTEGER CHECK (stop_hook_active IS NULL OR stop_hook_active IN (0, 1)),
  occurred_at_ms INTEGER,
  captured_at_ms INTEGER NOT NULL,
  source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  accepted_at_ms INTEGER NOT NULL,
  committed_at_ms INTEGER,
  UNIQUE (
    agent_registration_id, connector_installation_id, native_session_id, native_turn_id, event_kind
  )
);
CREATE INDEX se_connector_turns_stream
  ON se_connector_turns (agent_registration_id, connector_installation_id, native_session_id);

CREATE TABLE se_connector_inbox (
  acceptance_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL UNIQUE,
  connector_turn_id TEXT NOT NULL UNIQUE REFERENCES se_connector_turns (connector_turn_id),
  bridge_request_id TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
  payload BLOB,
  status TEXT NOT NULL CHECK (
    status IN ('accepted', 'running', 'retry_wait', 'committed', 'discarded', 'failed')
  ),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  claimed_at_ms INTEGER,
  lease_until_ms INTEGER,
  last_error_code TEXT,
  received_at_ms INTEGER NOT NULL,
  processed_at_ms INTEGER,
  CHECK ((status = 'running') = (claim_token IS NOT NULL AND claimed_at_ms IS NOT NULL AND lease_until_ms IS NOT NULL)),
  CHECK ((status IN ('committed', 'discarded', 'failed')) = (processed_at_ms IS NOT NULL)),
  CHECK ((status IN ('committed', 'discarded', 'failed')) = (payload IS NULL))
);
CREATE INDEX se_connector_inbox_due
  ON se_connector_inbox (status, due_at_ms, acceptance_seq);

CREATE TABLE se_import_receipts (
  import_request_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  file_origin_id TEXT NOT NULL UNIQUE,
  import_mode TEXT NOT NULL CHECK (import_mode IN ('IMPORT_ONLY', 'IMPORT_AND_DISTILL')),
  original_sha256 TEXT CHECK (original_sha256 IS NULL OR length(original_sha256) = 64),
  canonical_sha256 TEXT CHECK (canonical_sha256 IS NULL OR length(canonical_sha256) = 64),
  distillation_operation_id TEXT REFERENCES cg_operations (operation_id),
  terminal_result TEXT,
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  source_deleted_at_ms INTEGER,
  CHECK (
    (source_deleted_at_ms IS NULL AND original_sha256 IS NOT NULL AND canonical_sha256 IS NOT NULL)
    OR (source_deleted_at_ms IS NOT NULL AND original_sha256 IS NULL AND canonical_sha256 IS NULL)
  )
);

CREATE TABLE cg_triggers (
  trigger_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (
    kind IN ('EXPLICIT_COMMAND', 'AUTOMATIC_WINDOW', 'USER_REVISION')
  ),
  source_id TEXT REFERENCES se_sources (source_id),
  source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  request_id_fingerprint TEXT,
  target_span_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(target_span_refs_json)),
  context_span_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(context_span_refs_json)),
  observed_deletion_generation INTEGER NOT NULL CHECK (observed_deletion_generation >= 0),
  processor_version TEXT NOT NULL,
  priority INTEGER NOT NULL,
  subject_key TEXT,
  window_plan_json TEXT CHECK (window_plan_json IS NULL OR json_valid(window_plan_json)),
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE cg_operations (
  operation_id TEXT PRIMARY KEY,
  trigger_id TEXT NOT NULL REFERENCES cg_triggers (trigger_id),
  state TEXT NOT NULL CHECK (
    state IN ('received', 'waiting_for_evidence', 'target_resolved', 'interpreting',
      'retry_pending', 'applying', 'completed', 'needs_target',
      'blocked_model_setup', 'blocked_permission', 'conflict', 'failed',
      'discarded_deleted_generation', 'discarded_by_restore')
  ),
  input_digest TEXT NOT NULL,
  permission_snapshot_json TEXT CHECK (
    permission_snapshot_json IS NULL OR json_valid(permission_snapshot_json)
  ),
  priority INTEGER NOT NULL DEFAULT 0,
  interpretation_rounds INTEGER NOT NULL DEFAULT 0 CHECK (interpretation_rounds >= 0),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  due_at_ms INTEGER,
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
  CHECK ((claim_token IS NULL) = (claimed_at_ms IS NULL AND lease_until_ms IS NULL)),
  CHECK ((state IN ('completed', 'needs_target', 'blocked_model_setup', 'blocked_permission',
    'conflict', 'failed', 'discarded_deleted_generation', 'discarded_by_restore')) = (terminal_at_ms IS NOT NULL))
);
CREATE INDEX cg_operations_due ON cg_operations (state, due_at_ms, priority) WHERE state IN ('received', 'waiting_for_evidence', 'retry_pending');

CREATE TABLE cg_explicit_commands (
  command_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE REFERENCES cg_operations (operation_id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('BROWSER', 'MCP', 'HOOK')),
  command_kind TEXT NOT NULL CHECK (command_kind IN ('REMEMBER', 'DISTILL', 'CORRECT', 'FORGET')),
  command_text TEXT NOT NULL,
  caller_idempotency_key TEXT NOT NULL,
  agent_registration_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  target_hint_json TEXT CHECK (target_hint_json IS NULL OR json_valid(target_hint_json)),
  final_result TEXT,
  final_cognition_id TEXT,
  final_detail_code TEXT,
  notification_delivered_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  finalized_at_ms INTEGER,
  UNIQUE (channel, caller_idempotency_key)
);

CREATE TABLE cg_model_calls (
  model_call_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id) ON DELETE CASCADE,
  round_no INTEGER NOT NULL CHECK (round_no >= 1),
  http_attempts INTEGER NOT NULL CHECK (http_attempts >= 0),
  repair_used INTEGER NOT NULL CHECK (repair_used IN (0, 1)),
  latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
  status TEXT NOT NULL CHECK (status IN ('SUCCEEDED', 'TRANSIENT_FAILURE', 'PERMANENT_FAILURE', 'ABORTED')),
  error_code TEXT,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE cg_interpretations (
  interpretation_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id) ON DELETE CASCADE,
  model_call_id TEXT NOT NULL REFERENCES cg_model_calls (model_call_id),
  round_no INTEGER NOT NULL CHECK (round_no >= 1),
  statement TEXT NOT NULL,
  proposed_type TEXT NOT NULL CHECK (
    proposed_type IN ('UserPreference', 'UserDirective', 'UserDecision', 'UserBelief', 'WorldClaim', 'OperationalLearning', 'ProcedureHypothesis')
  ),
  applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json)),
  allowed_influence_json TEXT NOT NULL CHECK (json_valid(allowed_influence_json)),
  temporal_validity TEXT NOT NULL,
  effective_from_ms INTEGER,
  expires_at_ms INTEGER,
  uncertainty REAL NOT NULL CHECK (uncertainty BETWEEN 0 AND 1),
  assertion_status TEXT NOT NULL,
  rationale_summary TEXT NOT NULL,
  target_span_refs_json TEXT NOT NULL CHECK (json_valid(target_span_refs_json)),
  source_revision_refs_json TEXT NOT NULL CHECK (json_valid(source_revision_refs_json)),
  relation_kind TEXT CHECK (relation_kind IN ('SAME', 'NARROWS', 'CONTRADICTS')),
  relation_revision_id TEXT REFERENCES cg_revisions (cognitive_revision_id),
  created_at_ms INTEGER NOT NULL,
  CHECK ((relation_kind IS NULL) = (relation_revision_id IS NULL))
);

CREATE TABLE cg_admission_decisions (
  admission_decision_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id),
  proposal_id TEXT REFERENCES cg_proposals (proposal_id),
  decision TEXT NOT NULL CHECK (decision IN ('ACCEPT', 'REJECT', 'DUPLICATE', 'MERGE', 'DEFERRED')),
  reason_code TEXT NOT NULL,
  explanation TEXT,
  result_cognition_id TEXT REFERENCES cg_cognitions (cognition_id),
  result_revision_id TEXT REFERENCES cg_revisions (cognitive_revision_id),
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE cg_proposals (
  proposal_id TEXT PRIMARY KEY,
  proposal_identity TEXT NOT NULL UNIQUE,
  operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id),
  canonical_statement TEXT NOT NULL,
  statement_digest TEXT NOT NULL,
  cognition_type TEXT NOT NULL CHECK (
    cognition_type IN ('UserPreference', 'UserDirective', 'UserDecision', 'UserBelief', 'WorldClaim', 'OperationalLearning', 'ProcedureHypothesis')
  ),
  applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json)),
  allowed_influence_json TEXT NOT NULL CHECK (json_valid(allowed_influence_json)),
  temporal_validity TEXT NOT NULL,
  effective_from_ms INTEGER,
  expires_at_ms INTEGER,
  uncertainty REAL NOT NULL CHECK (uncertainty BETWEEN 0 AND 1),
  assertion_status TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK (disposition IN ('COMMITTED', 'NO_CHANGE_IDEMPOTENT', 'DEFERRED')),
  cognition_id TEXT REFERENCES cg_cognitions (cognition_id),
  terminal_admission_decision_id TEXT UNIQUE
    REFERENCES cg_admission_decisions (admission_decision_id),
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE cg_cognitions (
  cognition_id TEXT PRIMARY KEY,
  current_revision_id TEXT UNIQUE REFERENCES cg_revisions (cognitive_revision_id),
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('ACTIVE', 'WITHDRAWN')),
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE cg_revisions (
  cognitive_revision_id TEXT PRIMARY KEY,
  cognition_id TEXT NOT NULL REFERENCES cg_cognitions (cognition_id),
  revision_no INTEGER NOT NULL CHECK (revision_no >= 1),
  statement TEXT NOT NULL,
  cognition_type TEXT NOT NULL CHECK (
    cognition_type IN ('UserPreference', 'UserDirective', 'UserDecision', 'UserBelief', 'WorldClaim', 'OperationalLearning')
  ),
  applicability_json TEXT NOT NULL CHECK (json_valid(applicability_json)),
  allowed_influence_json TEXT NOT NULL CHECK (json_valid(allowed_influence_json)),
  temporal_validity TEXT NOT NULL,
  effective_from_ms INTEGER,
  expires_at_ms INTEGER,
  uncertainty REAL NOT NULL CHECK (uncertainty BETWEEN 0 AND 1),
  assertion_status TEXT NOT NULL,
  created_by_operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id),
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('ACTIVE', 'RETRACTED')),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (cognition_id, revision_no)
);

CREATE TABLE cg_revision_evidence (
  cognitive_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id),
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  link_role TEXT NOT NULL CHECK (link_role IN ('BASIS', 'COMMENT', 'CONTEXT', 'RELATION')),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  PRIMARY KEY (cognitive_revision_id, evidence_span_id, link_role)
);

CREATE TABLE cg_revision_parents (
  cognitive_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id) ON DELETE CASCADE,
  parent_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  relation TEXT NOT NULL CHECK (relation IN ('REVISES', 'MERGES', 'RETRACTS')),
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (cognitive_revision_id, parent_revision_id, relation)
);

CREATE TABLE cg_relations (
  relation_id TEXT PRIMARY KEY,
  from_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  to_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  relation_type TEXT NOT NULL CHECK (
    relation_type IN ('SUPPORTS', 'CONTRADICTS', 'REFINES', 'NARROWS', 'SUPERSEDES', 'APPLIES_TO', 'RELATED')
  ),
  admission_decision_id TEXT NOT NULL REFERENCES cg_admission_decisions (admission_decision_id),
  created_by_operation_id TEXT NOT NULL REFERENCES cg_operations (operation_id),
  explanation TEXT,
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('ACTIVE', 'HISTORICAL')),
  created_at_ms INTEGER NOT NULL,
  CHECK (from_revision_id <> to_revision_id),
  CHECK (relation_type NOT IN ('CONTRADICTS', 'RELATED') OR from_revision_id < to_revision_id),
  UNIQUE (from_revision_id, to_revision_id, relation_type)
);

CREATE TABLE cg_distillation_states (
  subject_key TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL,
  agent_registration_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT,
  native_session_id TEXT,
  source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  contiguous_covered_through_seq INTEGER NOT NULL DEFAULT 0 CHECK (contiguous_covered_through_seq >= 0),
  partial_covered_through_ordinal INTEGER NOT NULL DEFAULT 0 CHECK (partial_covered_through_ordinal >= 0),
  open_tail_revision_id TEXT,
  last_covered_turn_source_id TEXT REFERENCES se_sources (source_id),
  processor_version TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE cg_coverage_segments (
  segment_id TEXT PRIMARY KEY,
  subject_key TEXT NOT NULL REFERENCES cg_distillation_states (subject_key),
  channel TEXT NOT NULL,
  kind TEXT NOT NULL,
  start_seq INTEGER NOT NULL CHECK (start_seq >= 0),
  end_seq INTEGER NOT NULL CHECK (end_seq >= start_seq),
  source_revision_refs_json TEXT NOT NULL CHECK (json_valid(source_revision_refs_json)),
  evidence_span_refs_json TEXT NOT NULL CHECK (json_valid(evidence_span_refs_json)),
  overlap_revision_refs_json TEXT CHECK (
    overlap_revision_refs_json IS NULL OR json_valid(overlap_revision_refs_json)
  ),
  window_status TEXT NOT NULL,
  window_result_json TEXT CHECK (window_result_json IS NULL OR json_valid(window_result_json)),
  operation_id TEXT REFERENCES cg_operations (operation_id),
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE ct_context_packs (
  pack_id TEXT PRIMARY KEY,
  pack_identity TEXT NOT NULL UNIQUE,
  request_identity TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL UNIQUE,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  agent_session_generation INTEGER NOT NULL CHECK (agent_session_generation >= 1),
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  context_permission_generation INTEGER NOT NULL CHECK (context_permission_generation >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  cognition_watermark INTEGER NOT NULL CHECK (cognition_watermark >= 0),
  renderer_version TEXT NOT NULL,
  rendered_content TEXT NOT NULL,
  truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
  evaluated_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  invalidated_at_ms INTEGER,
  invalidation_reason TEXT
);

CREATE TABLE ct_context_pack_items (
  pack_id TEXT NOT NULL REFERENCES ct_context_packs (pack_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  cognition_id TEXT NOT NULL REFERENCES cg_cognitions (cognition_id),
  cognitive_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  cognition_type TEXT NOT NULL,
  statement TEXT NOT NULL,
  applicability_summary TEXT NOT NULL,
  allowed_influence_json TEXT NOT NULL CHECK (json_valid(allowed_influence_json)),
  temporal_summary TEXT NOT NULL,
  uncertainty REAL NOT NULL CHECK (uncertainty BETWEEN 0 AND 1),
  conflict_notice TEXT,
  provenance_health TEXT NOT NULL CHECK (provenance_health IN ('HEALTHY', 'DEGRADED', 'MISSING')),
  inclusion_codes_json TEXT NOT NULL CHECK (json_valid(inclusion_codes_json)),
  PRIMARY KEY (pack_id, ordinal),
  UNIQUE (pack_id, cognition_id)
);

CREATE TABLE ct_context_decisions (
  decision_id TEXT PRIMARY KEY,
  pack_id TEXT NOT NULL REFERENCES ct_context_packs (pack_id) ON DELETE CASCADE,
  cognition_id TEXT,
  cognitive_revision_id TEXT,
  outcome TEXT NOT NULL,
  reason_codes_json TEXT NOT NULL CHECK (json_valid(reason_codes_json)),
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE ct_context_pack_sources (
  pack_id TEXT NOT NULL REFERENCES ct_context_packs (pack_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  PRIMARY KEY (pack_id, source_id)
);

CREATE TABLE ct_work_receipts (
  receipt_id TEXT PRIMARY KEY,
  receipt_kind TEXT NOT NULL,
  pack_id TEXT NOT NULL REFERENCES ct_context_packs (pack_id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'failed')),
  due_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  last_error_code TEXT
);

CREATE TABLE ar_run_coordination_records (
  run_id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL UNIQUE,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  agent_session_generation INTEGER NOT NULL CHECK (agent_session_generation >= 1),
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  context_permission_generation INTEGER NOT NULL CHECK (context_permission_generation >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  observability TEXT NOT NULL,
  state TEXT NOT NULL,
  run_stop_result TEXT,
  created_at_ms INTEGER NOT NULL,
  closed_at_ms INTEGER
);

CREATE TABLE ar_context_delivery_results (
  delivery_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ar_run_coordination_records (run_id),
  outcome TEXT NOT NULL CHECK (
    outcome IN ('PREPARED', 'EMPTY', 'TIMEOUT', 'INDEX_STALE', 'UNAVAILABLE', 'REJECTED')
  ),
  context_pack_identity TEXT,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX ar_run_coordination_session_lookup_idx
  ON ar_run_coordination_records (
    agent_registration_id,
    connector_installation_id,
    native_session_id,
    agent_session_generation,
    state,
    created_at_ms DESC,
    run_id DESC
  );

CREATE TABLE app_projection_work_receipts (
  projection_kind TEXT NOT NULL CHECK (projection_kind IN ('SOURCES', 'WORKSHOP', 'HIVE')),
  receipt_id TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_object_id TEXT NOT NULL,
  owner_watermark INTEGER NOT NULL CHECK (owner_watermark >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  lease_until_ms INTEGER,
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  applied_at_ms INTEGER,
  PRIMARY KEY (projection_kind, receipt_id),
  UNIQUE (projection_kind, owner_kind, owner_object_id, owner_watermark),
  CHECK ((status = 'processing') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL))
);

-- Filesystem GapMarkers are at-least-once. This Support-owned receipt makes
-- their projection into Activity/NeedsAttention exactly once across a crash
-- after the SQLite commit but before the claimed diagnostics file is removed.
CREATE TABLE app_gap_marker_projection_receipts (
  marker_id TEXT PRIMARY KEY,
  projected_at_ms INTEGER NOT NULL
);

CREATE INDEX app_projection_work_due
  ON app_projection_work_receipts (projection_kind, status, due_at_ms, receipt_id);

CREATE TABLE app_projection_watermarks (
  projection_kind TEXT PRIMARY KEY CHECK (projection_kind IN ('SOURCES', 'WORKSHOP', 'HIVE')),
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  owner_watermark INTEGER NOT NULL DEFAULT 0 CHECK (owner_watermark >= 0),
  readiness TEXT NOT NULL CHECK (readiness IN ('CURRENT', 'UPDATING', 'DEGRADED', 'FAILED')),
  backlog_count INTEGER NOT NULL DEFAULT 0 CHECK (backlog_count >= 0),
  last_error_code TEXT,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE app_projection_changes (
  projection_kind TEXT NOT NULL REFERENCES app_projection_watermarks (projection_kind),
  change_seq INTEGER NOT NULL CHECK (change_seq >= 1),
  entity_id TEXT NOT NULL,
  change_kind TEXT NOT NULL CHECK (change_kind IN ('upsert', 'delete')),
  PRIMARY KEY (projection_kind, change_seq)
);

CREATE TABLE app_source_library_rows (
  source_id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL,
  latest_revision_id TEXT NOT NULL,
  latest_revision_seq INTEGER NOT NULL CHECK (latest_revision_seq >= 1),
  latest_revision_kind TEXT NOT NULL,
  display_name TEXT,
  received_at_ms INTEGER NOT NULL,
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  lifecycle_state TEXT NOT NULL,
  evidence_span_count INTEGER NOT NULL CHECK (evidence_span_count >= 0),
  referenced_operation_count INTEGER NOT NULL CHECK (referenced_operation_count >= 0),
  coverage_state TEXT NOT NULL CHECK (coverage_state IN ('WAITING', 'PROCESSED', 'FAILED')),
  row_updated_at_ms INTEGER NOT NULL
);

CREATE TABLE app_cognition_workshop_rows (
  operation_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  final_result TEXT,
  detail_code TEXT,
  result_revision_id TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  row_updated_at_ms INTEGER NOT NULL
);

CREATE TABLE app_cognition_hive_cells (
  cognition_id TEXT PRIMARY KEY,
  cognitive_revision_id TEXT NOT NULL,
  title TEXT NOT NULL,
  cognition_type TEXT NOT NULL,
  axial_q INTEGER NOT NULL,
  axial_r INTEGER NOT NULL,
  tile_q INTEGER NOT NULL,
  tile_r INTEGER NOT NULL,
  layout_version INTEGER NOT NULL CHECK (layout_version >= 1),
  row_updated_at_ms INTEGER NOT NULL,
  UNIQUE (axial_q, axial_r)
);

CREATE TABLE app_cognition_hive_edges (
  relation_id TEXT PRIMARY KEY,
  cognition_id TEXT NOT NULL REFERENCES app_cognition_hive_cells (cognition_id) ON DELETE CASCADE,
  related_cognition_id TEXT NOT NULL REFERENCES app_cognition_hive_cells (cognition_id) ON DELETE CASCADE,
  relation_type TEXT NOT NULL,
  CHECK (cognition_id <> related_cognition_id)
);
CREATE INDEX app_cognition_hive_edges_from ON app_cognition_hive_edges (cognition_id, relation_id);
CREATE INDEX app_cognition_hive_edges_to ON app_cognition_hive_edges (related_cognition_id, relation_id);

CREATE TABLE app_cognition_hive_layout_meta (
  metadata_id INTEGER PRIMARY KEY CHECK (metadata_id = 1),
  layout_version INTEGER NOT NULL CHECK (layout_version >= 1),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE app_cognition_fts_work_receipts (
  receipt_id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL,
  owner_object_id TEXT NOT NULL,
  owner_watermark INTEGER NOT NULL CHECK (owner_watermark >= 0),
  supersedes_revision_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  lease_until_ms INTEGER,
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  applied_at_ms INTEGER,
  UNIQUE (owner_kind, owner_object_id, owner_watermark),
  CHECK ((status = 'processing') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL))
);

CREATE INDEX app_cognition_fts_work_due_idx
ON app_cognition_fts_work_receipts (status, due_at_ms, owner_watermark, receipt_id);

CREATE TABLE app_cognition_fts_watermark (
  metadata_id INTEGER PRIMARY KEY CHECK (metadata_id = 1),
  owner_watermark INTEGER NOT NULL CHECK (owner_watermark >= 0),
  readiness TEXT NOT NULL CHECK (readiness IN ('CURRENT', 'UPDATING', 'DEGRADED', 'FAILED')),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE app_display_cache_epochs (
  space_kind TEXT PRIMARY KEY CHECK (space_kind IN ('SOURCES', 'WORKSHOP', 'HIVE')),
  epoch INTEGER NOT NULL CHECK (epoch >= 0),
  updated_at_ms INTEGER NOT NULL
);

CREATE VIRTUAL TABLE app_cognition_fts USING fts5(
  statement,
  revision_id UNINDEXED,
  cognition_id UNINDEXED,
  cognition_type UNINDEXED
);

INSERT INTO app_projection_watermarks (
  projection_kind, schema_version, owner_watermark, readiness, backlog_count, updated_at_ms
) VALUES
  ('SOURCES', 1, 0, 'CURRENT', 0, 0),
  ('WORKSHOP', 1, 0, 'CURRENT', 0, 0),
  ('HIVE', 1, 0, 'CURRENT', 0, 0);

INSERT INTO dl_data_use_generations (use_kind, current_generation, updated_at_ms)
VALUES
  ('NEW_CONVERSATION_CAPTURE', 0, 0),
  ('NEW_FILE_IMPORT', 0, 0),
  ('MODEL_PROCESSING', 0, 0),
  ('CONTEXT_DELIVERY', 0, 0);

INSERT INTO app_cognition_hive_layout_meta (metadata_id, layout_version, updated_at_ms)
VALUES (1, 1, 0);

INSERT INTO app_cognition_fts_watermark (metadata_id, owner_watermark, readiness, updated_at_ms)
VALUES (1, 0, 'CURRENT', 0);

INSERT INTO app_display_cache_epochs (space_kind, epoch, updated_at_ms)
VALUES ('SOURCES', 0, 0), ('WORKSHOP', 0, 0), ('HIVE', 0, 0);
