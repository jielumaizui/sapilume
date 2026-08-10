-- F0-06: ProjectResolution inputs. The registration-level authorized default
-- Project and explicit Agent/CWD (or native-session) to Project mappings.
-- Resolution never guesses: conflicting hits are AMBIGUOUS, no hit without a
-- default is UNBOUND.

ALTER TABLE uc_agent_registrations
  ADD COLUMN default_project_id TEXT REFERENCES uc_projects (project_id);

CREATE TABLE uc_agent_project_mappings (
  mapping_id TEXT PRIMARY KEY,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  kind TEXT NOT NULL CHECK (kind IN ('cwd', 'native_session')),
  mapping_key TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES uc_projects (project_id),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (agent_registration_id, kind, mapping_key)
);
