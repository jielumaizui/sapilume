-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P3-04: AgentRuntime-owned end coordination and three bounded suggestion dismissals.
PRAGMA legacy_alter_table = ON;
ALTER TABLE ar_run_coordination_records RENAME TO ar_run_coordination_records_v35;

CREATE TABLE ar_run_coordination_records (
  run_id TEXT PRIMARY KEY,
  run_key TEXT NOT NULL UNIQUE,
  turn_id TEXT UNIQUE,
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  fidelity TEXT NOT NULL CHECK (fidelity = 'TURN_BOUNDED'),
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  agent_session_generation INTEGER NOT NULL CHECK (agent_session_generation >= 1),
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  initial_context_eligible INTEGER NOT NULL CHECK (initial_context_eligible IN (0, 1)),
  context_permission_generation INTEGER NOT NULL CHECK (context_permission_generation >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  refresh_limit INTEGER NOT NULL DEFAULT 2 CHECK (refresh_limit BETWEEN 0 AND 2),
  context_config_revision INTEGER NOT NULL DEFAULT 0 CHECK (context_config_revision >= 0),
  context_timeout_ms INTEGER NOT NULL DEFAULT 1500 CHECK (context_timeout_ms BETWEEN 250 AND 1500),
  context_max_items INTEGER NOT NULL DEFAULT 20 CHECK (context_max_items BETWEEN 1 AND 20),
  context_max_chars INTEGER NOT NULL DEFAULT 2200 CHECK (context_max_chars BETWEEN 256 AND 2200),
  observability TEXT NOT NULL CHECK (observability IN ('OBSERVABLE', 'UNOBSERVABLE')),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'ENDED')),
  stop_observed_at_ms INTEGER,
  close_reason TEXT CHECK (close_reason IS NULL OR close_reason IN (
    'NATIVE_TURN_END', 'USER_END_COORDINATION', 'RESTORE', 'LEGACY_TERMINAL'
  )),
  stop_event_id TEXT,
  terminal_event_id TEXT,
  run_stop_result TEXT,
  end_command_id TEXT UNIQUE,
  dismissed_reasons TEXT NOT NULL DEFAULT '[]' CHECK (dismissed_reasons IN (
    '[]',
    '["DELIVERY_ACCESS_UNAVAILABLE"]',
    '["CONTEXT_ATTEMPT_FAILED"]',
    '["EVIDENCE_GAP_OR_CONFLICT"]',
    '["DELIVERY_ACCESS_UNAVAILABLE","CONTEXT_ATTEMPT_FAILED"]',
    '["DELIVERY_ACCESS_UNAVAILABLE","EVIDENCE_GAP_OR_CONFLICT"]',
    '["CONTEXT_ATTEMPT_FAILED","EVIDENCE_GAP_OR_CONFLICT"]',
    '["DELIVERY_ACCESS_UNAVAILABLE","CONTEXT_ATTEMPT_FAILED","EVIDENCE_GAP_OR_CONFLICT"]'
  )),
  created_at_ms INTEGER NOT NULL,
  last_observed_at_ms INTEGER NOT NULL,
  closed_at_ms INTEGER,
  CHECK ((state = 'OPEN' AND close_reason IS NULL AND closed_at_ms IS NULL AND end_command_id IS NULL)
      OR (state = 'ENDED' AND close_reason IS NOT NULL AND closed_at_ms IS NOT NULL
          AND (close_reason = 'USER_END_COORDINATION') = (end_command_id IS NOT NULL)))
);

INSERT INTO ar_run_coordination_records (
  run_id, run_key, turn_id, restore_epoch, revision, fidelity,
  agent_registration_id, connector_installation_id, agent_session_generation,
  native_session_id, native_turn_id, initial_context_eligible,
  context_permission_generation, deletion_generation_observed,
  refresh_limit, context_config_revision, context_timeout_ms, context_max_items, context_max_chars,
  observability, state, stop_observed_at_ms, close_reason,
  stop_event_id, terminal_event_id, run_stop_result, end_command_id, dismissed_reasons,
  created_at_ms, last_observed_at_ms, closed_at_ms
)
SELECT
  run_id, run_key, turn_id, restore_epoch, revision, fidelity,
  agent_registration_id, connector_installation_id, agent_session_generation,
  native_session_id, native_turn_id, initial_context_eligible,
  context_permission_generation, deletion_generation_observed,
  refresh_limit, context_config_revision, context_timeout_ms, context_max_items, context_max_chars,
  observability, state, stop_observed_at_ms, close_reason,
  stop_event_id, terminal_event_id, run_stop_result, NULL, '[]',
  created_at_ms, last_observed_at_ms, closed_at_ms
FROM ar_run_coordination_records_v35;

DROP TABLE ar_run_coordination_records_v35;
PRAGMA legacy_alter_table = OFF;

CREATE INDEX ar_run_created_idx
  ON ar_run_coordination_records (created_at_ms DESC, run_id DESC);
CREATE INDEX ar_run_agent_state_created_idx
  ON ar_run_coordination_records (agent_registration_id, state, created_at_ms DESC, run_id DESC);
CREATE INDEX ar_run_agent_created_idx
  ON ar_run_coordination_records (agent_registration_id, created_at_ms DESC, run_id DESC);
CREATE INDEX ar_run_state_created_idx
  ON ar_run_coordination_records (state, created_at_ms DESC, run_id DESC);
CREATE INDEX ar_run_open_observable_idx
  ON ar_run_coordination_records (agent_registration_id, run_id) WHERE state = 'OPEN' AND observability = 'OBSERVABLE';

UPDATE sl_schema_metadata
SET schema_version = 36
WHERE metadata_id = 1 AND schema_version = 35;
