-- F0 root repair: one canonical ConnectorTurn owns connector installation,
-- native session/turn, host generation and frozen Project identity. Evidence
-- and AgentRuntime rows reference that identity instead of independently
-- reconstructing partial tuples.

ALTER TABLE lag_agent_sessions
  ADD COLUMN connector_installation_id TEXT;

ALTER TABLE uc_agent_project_mappings RENAME TO uc_agent_project_mappings_legacy_0011;

CREATE TABLE uc_agent_project_mappings (
  mapping_id TEXT PRIMARY KEY,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('cwd', 'native_session')),
  mapping_key TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES uc_projects (project_id),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK (
    (kind = 'cwd' AND connector_installation_id IS NULL) OR
    (kind = 'native_session' AND connector_installation_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX uc_agent_project_mappings_cwd
  ON uc_agent_project_mappings (agent_registration_id, mapping_key)
  WHERE kind = 'cwd';

CREATE UNIQUE INDEX uc_agent_project_mappings_native_session
  ON uc_agent_project_mappings (
    agent_registration_id, connector_installation_id, mapping_key
  )
  WHERE kind = 'native_session';

-- A legacy native-session mapping is attached only when an active binding
-- gives it an unambiguous installation. Otherwise it is explicitly marked
-- legacy-unscoped and the domain refuses to use it for a scoped lookup.
INSERT INTO uc_agent_project_mappings (
  mapping_id, agent_registration_id, connector_installation_id, kind,
  mapping_key, project_id, created_at_ms, updated_at_ms
)
SELECT mapping_id,
       agent_registration_id,
       CASE WHEN kind = 'native_session' THEN COALESCE((
         SELECT binding.agent_installation_id
         FROM uc_local_agent_bindings AS binding
         WHERE binding.agent_registration_id = legacy.agent_registration_id
           AND binding.status = 'active'
         LIMIT 1
       ), 'legacy-unscoped') ELSE NULL END,
       kind, mapping_key, project_id, created_at_ms, updated_at_ms
FROM uc_agent_project_mappings_legacy_0011 AS legacy;

DROP TABLE uc_agent_project_mappings_legacy_0011;

ALTER TABLE lag_connector_inbox RENAME TO lag_connector_inbox_legacy_0011;
ALTER TABLE se_source_revisions RENAME TO se_source_revisions_legacy_0011;
ALTER TABLE se_sources RENAME TO se_sources_legacy_0011;
ALTER TABLE ar_context_delivery_results RENAME TO ar_context_delivery_results_legacy_0011;
ALTER TABLE ar_run_coordination_records RENAME TO ar_run_coordination_records_legacy_0011;

DROP INDEX lag_connector_inbox_due;
DROP INDEX ar_context_delivery_results_run;

CREATE TABLE lag_connector_turns (
  turn_id TEXT PRIMARY KEY,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  agent_session_generation INTEGER NOT NULL CHECK (agent_session_generation >= 1),
  project_id TEXT NOT NULL REFERENCES uc_projects (project_id),
  project_resolution TEXT NOT NULL CHECK (project_resolution IN ('EXACT', 'AUTHORIZED_DEFAULT')),
  capture_permission_generation INTEGER,
  context_permission_generation INTEGER,
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'ENDED', 'DELETED')),
  opened_at_ms INTEGER NOT NULL,
  ended_at_ms INTEGER,
  deleted_at_ms INTEGER,
  UNIQUE (
    agent_registration_id,
    connector_installation_id,
    native_session_id,
    native_turn_id
  )
);

CREATE UNIQUE INDEX lag_connector_turns_one_open_native_session
  ON lag_connector_turns (
    agent_registration_id,
    connector_installation_id,
    native_session_id
  )
  WHERE state = 'OPEN';

CREATE TABLE se_sources (
  source_id TEXT PRIMARY KEY,
  turn_id TEXT REFERENCES lag_connector_turns (turn_id),
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT,
  project_id TEXT REFERENCES uc_projects (project_id),
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  provenance_scope TEXT NOT NULL CHECK (provenance_scope IN ('SCOPED', 'LEGACY_UNSCOPED')),
  created_at_ms INTEGER NOT NULL,
  CHECK (
    provenance_scope = 'LEGACY_UNSCOPED' OR
    (turn_id IS NOT NULL AND connector_installation_id != 'legacy-unscoped'
     AND native_turn_id IS NOT NULL AND project_id IS NOT NULL)
  ),
  UNIQUE (turn_id, source_generation)
);

INSERT INTO se_sources (
  source_id, turn_id, agent_registration_id, connector_installation_id,
  native_session_id, native_turn_id, project_id, source_generation,
  provenance_scope, created_at_ms
)
SELECT source_id, NULL, agent_registration_id, 'legacy-unscoped', native_session_id,
       NULL, NULL, source_generation, 'LEGACY_UNSCOPED', created_at_ms
FROM se_sources_legacy_0011;

CREATE TABLE se_source_revisions (
  source_revision_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  turn_id TEXT REFERENCES lag_connector_turns (turn_id),
  event_identity_key TEXT NOT NULL UNIQUE,
  acceptance_seq INTEGER NOT NULL CHECK (acceptance_seq >= 1),
  revision_seq INTEGER NOT NULL CHECK (revision_seq >= 1),
  event_kind TEXT NOT NULL CHECK (event_kind IN ('USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED')),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  native_turn_id TEXT NOT NULL,
  stop_cycle INTEGER,
  stop_hook_active INTEGER CHECK (stop_hook_active IN (0, 1)),
  content_id TEXT NOT NULL REFERENCES se_content_objects (content_id),
  agent_session_generation INTEGER,
  permission_generation INTEGER,
  deletion_generation_observed INTEGER,
  occurred_at_ms INTEGER,
  captured_at_ms INTEGER,
  received_at_ms INTEGER NOT NULL,
  committed_at_ms INTEGER NOT NULL,
  UNIQUE (source_id, revision_seq)
);

INSERT INTO se_source_revisions (
  source_revision_id, source_id, turn_id, event_identity_key, acceptance_seq,
  revision_seq,
  event_kind, role, native_turn_id, stop_cycle, stop_hook_active, content_id,
  agent_session_generation, permission_generation, deletion_generation_observed,
  occurred_at_ms, captured_at_ms, received_at_ms, committed_at_ms
)
SELECT source_revision_id, source_id, NULL, 'legacy:' || source_revision_id,
       revision_seq, revision_seq, event_kind, role, native_turn_id, stop_cycle,
       stop_hook_active, content_id, NULL, NULL, NULL, NULL, NULL,
       committed_at_ms, committed_at_ms
FROM se_source_revisions_legacy_0011;

CREATE TABLE lag_connector_inbox (
  acceptance_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL UNIQUE,
  identity_key TEXT NOT NULL UNIQUE,
  turn_id TEXT REFERENCES lag_connector_turns (turn_id),
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  agent_session_generation INTEGER NOT NULL,
  project_id TEXT NOT NULL REFERENCES uc_projects (project_id),
  project_resolution TEXT NOT NULL CHECK (project_resolution IN ('EXACT', 'AUTHORIZED_DEFAULT', 'LEGACY_UNSCOPED')),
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
  occurred_at_ms INTEGER,
  captured_at_ms INTEGER NOT NULL,
  received_at_ms INTEGER NOT NULL,
  processed_at_ms INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at_ms INTEGER
);

INSERT INTO lag_connector_inbox (
  acceptance_seq, inbox_id, identity_key, turn_id, agent_registration_id,
  connector_installation_id, agent_session_generation, project_id,
  project_resolution, event_kind, native_session_id, native_turn_id,
  stop_cycle, stop_hook_active, bridge_request_id, payload_sha256, payload,
  status, source_revision_id, source_generation, permission_generation,
  deletion_generation_observed, occurred_at_ms, captured_at_ms, received_at_ms,
  processed_at_ms, retry_count, next_retry_at_ms
)
SELECT rowid, inbox_id, identity_key, NULL, agent_registration_id,
       'legacy-unscoped', agent_session_generation, project_id,
       'LEGACY_UNSCOPED', event_kind, native_session_id, native_turn_id,
       stop_cycle, stop_hook_active, bridge_request_id, payload_sha256,
       NULL,
       CASE WHEN status = 'accepted' THEN 'discarded' ELSE status END,
       source_revision_id, source_generation, permission_generation,
       deletion_generation_observed, NULL, received_at_ms, received_at_ms,
       CASE WHEN status = 'accepted' THEN received_at_ms ELSE processed_at_ms END,
       retry_count, CASE WHEN status = 'accepted' THEN NULL ELSE next_retry_at_ms END
FROM lag_connector_inbox_legacy_0011;

CREATE INDEX lag_connector_inbox_due
  ON lag_connector_inbox (status, next_retry_at_ms, acceptance_seq)
  WHERE status = 'accepted';

CREATE TABLE ar_run_coordination_records (
  run_id TEXT PRIMARY KEY,
  turn_id TEXT REFERENCES lag_connector_turns (turn_id) UNIQUE,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  agent_session_generation INTEGER NOT NULL,
  project_id TEXT NOT NULL REFERENCES uc_projects (project_id),
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  context_permission_generation INTEGER NOT NULL,
  deletion_generation_observed INTEGER NOT NULL DEFAULT 0,
  observability TEXT NOT NULL CHECK (observability IN ('OBSERVABLE', 'UNOBSERVABLE')),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'STOP_OBSERVED', 'ENDED')),
  run_stop_result TEXT,
  created_at_ms INTEGER NOT NULL,
  closed_at_ms INTEGER
);

INSERT INTO ar_run_coordination_records (
  run_id, turn_id, agent_registration_id, connector_installation_id,
  agent_session_generation, project_id, native_session_id, native_turn_id,
  context_permission_generation, deletion_generation_observed, observability,
  state, run_stop_result, created_at_ms, closed_at_ms
)
SELECT run_id, NULL, agent_registration_id, 'legacy-unscoped',
       agent_session_generation, project_id, native_session_id, native_turn_id,
       context_permission_generation, 0, observability, state, run_stop_result,
       created_at_ms, closed_at_ms
FROM ar_run_coordination_records_legacy_0011;

CREATE TABLE ar_context_delivery_results (
  delivery_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ar_run_coordination_records (run_id),
  outcome TEXT NOT NULL CHECK (outcome IN (
    'EMPTY_NO_CONSUMER',
    'DELIVERED',
    'TRUNCATED',
    'DELIVERED_EMPTY',
    'DENIED',
    'TIMEOUT',
    'LIMIT_EXCEEDED'
  )),
  context_pack_identity TEXT,
  duration_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);

INSERT INTO ar_context_delivery_results (
  delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms
)
SELECT delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms
FROM ar_context_delivery_results_legacy_0011;

CREATE INDEX ar_context_delivery_results_run ON ar_context_delivery_results (run_id);

DROP TABLE lag_connector_inbox_legacy_0011;
DROP TABLE se_source_revisions_legacy_0011;
DROP TABLE se_sources_legacy_0011;
DROP TABLE ar_context_delivery_results_legacy_0011;
DROP TABLE ar_run_coordination_records_legacy_0011;
