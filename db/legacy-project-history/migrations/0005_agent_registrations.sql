-- F0-03: AgentRegistration and AgentConnectionPreference (UserControl).
-- Observed connection state is never persisted here; it is derived live by
-- the LocalAgentGateway. One registration per supported agent type.

CREATE TABLE uc_agent_registrations (
  agent_registration_id TEXT PRIMARY KEY,
  agent_type TEXT NOT NULL UNIQUE CHECK (agent_type IN ('codex')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

-- 1:1 with the registration by construction: the repository always creates
-- both rows in one transaction, and reads fail closed on a missing half.
CREATE TABLE uc_agent_connection_preferences (
  agent_registration_id TEXT PRIMARY KEY
    REFERENCES uc_agent_registrations (agent_registration_id),
  preference TEXT NOT NULL CHECK (preference IN ('enabled', 'disabled')),
  updated_at_ms INTEGER NOT NULL
);
