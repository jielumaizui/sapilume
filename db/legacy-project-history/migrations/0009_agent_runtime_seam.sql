-- F0-08: the minimal AgentRuntime seam. RunCoordinationRecord exists only
-- for turns where CONTEXT_DELIVERY is granted (capture-only or both-off
-- turns leave no persistent turn metadata here).

CREATE TABLE ar_run_coordination_records (
  run_id TEXT PRIMARY KEY,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  agent_session_generation INTEGER NOT NULL,
  project_id TEXT NOT NULL REFERENCES uc_projects (project_id),
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  context_permission_generation INTEGER NOT NULL,
  observability TEXT NOT NULL CHECK (observability IN ('OBSERVABLE', 'UNOBSERVABLE')),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'STOP_OBSERVED', 'ENDED')),
  run_stop_result TEXT,
  created_at_ms INTEGER NOT NULL,
  closed_at_ms INTEGER,
  UNIQUE (agent_registration_id, native_session_id, native_turn_id)
);

CREATE TABLE ar_context_delivery_results (
  delivery_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ar_run_coordination_records (run_id),
  outcome TEXT NOT NULL CHECK (outcome IN (
    'EMPTY_NO_CONSUMER',
    'DELIVERED_EMPTY',
    'DENIED',
    'TIMEOUT',
    'LIMIT_EXCEEDED'
  )),
  context_pack_identity TEXT,
  duration_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX ar_context_delivery_results_run ON ar_context_delivery_results (run_id);
