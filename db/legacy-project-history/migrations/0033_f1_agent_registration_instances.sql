-- F1-11: AgentRegistration identifies one installed instance, not merely an
-- Agent type. Historical P1 registrations are the one real Codex instance and
-- therefore receive the stable primary key. Synthetic fixture registrations
-- are inserted only by the fixed corpus; this migration creates no binding,
-- session or credential state for them.

CREATE TEMP TABLE migration_0033_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0033_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM pragma_table_info('uc_agent_registrations') WHERE name = 'agent_type')
  AND EXISTS (SELECT 1 FROM pragma_table_info('uc_agent_registrations') WHERE name = 'default_project_id')
  AND NOT EXISTS (
    SELECT 1 FROM pragma_table_info('uc_agent_registrations') WHERE name = 'agent_instance_key'
  )
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'uc_agent_connection_preferences')
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lag_agent_sessions')
  THEN 1 ELSE 0 END;

DROP TABLE migration_0033_predecessor_guard;

CREATE TEMP TABLE migration_0033_expected_rows (
  row_count INTEGER NOT NULL
);

INSERT INTO migration_0033_expected_rows (row_count)
SELECT COUNT(*) FROM uc_agent_registrations;

CREATE TABLE uc_agent_registrations_f1_11_v2 (
  agent_registration_id TEXT PRIMARY KEY,
  agent_type TEXT NOT NULL CHECK (agent_type IN ('codex')),
  agent_instance_key TEXT NOT NULL CHECK (length(agent_instance_key) BETWEEN 1 AND 128),
  default_project_id TEXT REFERENCES uc_projects (project_id),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (agent_type, agent_instance_key)
);

INSERT INTO uc_agent_registrations_f1_11_v2 (
  agent_registration_id,
  agent_type,
  agent_instance_key,
  default_project_id,
  created_at_ms,
  updated_at_ms
)
SELECT
  agent_registration_id,
  agent_type,
  'primary',
  default_project_id,
  created_at_ms,
  updated_at_ms
FROM uc_agent_registrations;

DROP TABLE uc_agent_registrations;
ALTER TABLE uc_agent_registrations_f1_11_v2 RENAME TO uc_agent_registrations;

CREATE TEMP TABLE migration_0033_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0033_integrity_guard (valid)
SELECT CASE WHEN
  (SELECT row_count FROM migration_0033_expected_rows) = (SELECT COUNT(*) FROM uc_agent_registrations)
  AND NOT EXISTS (
    SELECT 1
    FROM uc_agent_registrations
    WHERE agent_instance_key <> 'primary'
  )
  AND NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)
  THEN 1 ELSE 0 END;

DROP TABLE migration_0033_integrity_guard;
DROP TABLE migration_0033_expected_rows;
