-- F0-05: LocalAgentBinding metadata (UserControl) and AgentSession
-- generations (LocalAgentGateway). Binding secrets never live in the
-- database: uc_local_agent_bindings stores only the Keychain account
-- reference and the SHA-256 fingerprint used to authenticate exchange calls.

CREATE TABLE uc_local_agent_bindings (
  binding_id TEXT PRIMARY KEY,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  agent_installation_id TEXT NOT NULL,
  keychain_account TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  created_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER
);

-- At most one active binding per registration; revoked rows keep history.
CREATE UNIQUE INDEX uc_local_agent_bindings_active
  ON uc_local_agent_bindings (agent_registration_id) WHERE status = 'active';

-- One row per (registration, generation); at most one open generation per
-- registration. A generation spans any number of concurrent native sessions;
-- their last-seen markers live in the JSON map column (transient gateway
-- diagnostics, not domain truth).
CREATE TABLE lag_agent_sessions (
  agent_session_id TEXT PRIMARY KEY,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  generation INTEGER NOT NULL,
  native_sessions_last_seen TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  closed_at_ms INTEGER,
  UNIQUE (agent_registration_id, generation)
);

CREATE UNIQUE INDEX lag_agent_sessions_open
  ON lag_agent_sessions (agent_registration_id) WHERE closed_at_ms IS NULL;
