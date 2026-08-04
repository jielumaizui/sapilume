-- F0-07: SourceEvidence authoritative store, ConnectorInbox durable
-- acceptance, DeletionGeneration/Tombstone, and minimal Durable Jobs.

-- SourceEvidence: one Source per conversation generation, one revision per
-- accepted content event, content objects addressed by digest.
CREATE TABLE se_sources (
  source_id TEXT PRIMARY KEY,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  native_session_id TEXT NOT NULL,
  source_generation INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (agent_registration_id, native_session_id, source_generation)
);

CREATE TABLE se_content_objects (
  content_id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE se_source_revisions (
  source_revision_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  revision_seq INTEGER NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED')),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  native_turn_id TEXT NOT NULL,
  stop_cycle INTEGER,
  stop_hook_active INTEGER CHECK (stop_hook_active IN (0, 1)),
  content_id TEXT NOT NULL REFERENCES se_content_objects (content_id),
  committed_at_ms INTEGER NOT NULL,
  UNIQUE (source_id, revision_seq)
);

-- LocalAgentGateway durable acceptance. Identity is the canonical tuple;
-- replay of the same identity never creates a second row.
CREATE TABLE lag_connector_inbox (
  inbox_id TEXT PRIMARY KEY,
  identity_key TEXT NOT NULL UNIQUE,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  agent_session_generation INTEGER NOT NULL,
  project_id TEXT NOT NULL REFERENCES uc_projects (project_id),
  event_kind TEXT NOT NULL CHECK (event_kind IN ('USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED')),
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  stop_cycle INTEGER,
  stop_hook_active INTEGER CHECK (stop_hook_active IN (0, 1)),
  bridge_request_id TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'committed', 'discarded', 'failed')),
  source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  source_generation INTEGER,
  permission_generation INTEGER NOT NULL,
  deletion_generation_observed INTEGER NOT NULL,
  received_at_ms INTEGER NOT NULL,
  processed_at_ms INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at_ms INTEGER
);

CREATE INDEX lag_connector_inbox_due
  ON lag_connector_inbox (status, next_retry_at_ms) WHERE status = 'accepted';

-- DataLifecycle deletion generations and tombstones (precise targets).
CREATE TABLE dl_deletion_generations (
  target_type TEXT NOT NULL,
  target_key TEXT NOT NULL,
  generation INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (target_type, target_key),
  CHECK (generation >= 1)
);

CREATE TABLE dl_deletion_tombstones (
  tombstone_id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL,
  target_key TEXT NOT NULL,
  generation INTEGER NOT NULL,
  source_generation INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);

-- Minimal Durable Jobs: accepted work that must survive a restart.
CREATE TABLE app_durable_jobs (
  job_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('connector-inbox-drain')),
  reference_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_run_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER
);

CREATE INDEX app_durable_jobs_due
  ON app_durable_jobs (status, next_run_at_ms) WHERE status = 'pending';
