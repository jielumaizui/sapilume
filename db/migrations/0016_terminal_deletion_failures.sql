-- F0 review remediation: durable deletion propagation must have an honest,
-- bounded terminal failure instead of remaining pending and retrying forever.

CREATE TABLE dl_lifecycle_operations_v2 (
  operation_id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type = 'source'),
  target_key TEXT NOT NULL,
  identity_scope TEXT NOT NULL CHECK (identity_scope IN ('TURN_SCOPED', 'LEGACY_UNSCOPED')),
  turn_id TEXT,
  agent_registration_id TEXT NOT NULL,
  connector_installation_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT,
  project_id TEXT NOT NULL,
  deletion_generation INTEGER NOT NULL CHECK (deletion_generation >= 1),
  source_generation INTEGER NOT NULL CHECK (source_generation >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  failed_at_ms INTEGER,
  CHECK (
    (status = 'pending' AND completed_at_ms IS NULL AND failed_at_ms IS NULL)
    OR (status = 'completed' AND completed_at_ms IS NOT NULL AND failed_at_ms IS NULL)
    OR (status = 'failed' AND completed_at_ms IS NULL AND failed_at_ms IS NOT NULL)
  ),
  CHECK (
    (identity_scope = 'TURN_SCOPED'
      AND turn_id IS NOT NULL AND native_turn_id IS NOT NULL
      AND target_key = turn_id || char(0) || agent_registration_id || char(0)
        || connector_installation_id || char(0) || native_session_id || char(0)
        || native_turn_id || char(0) || project_id)
    OR
    (identity_scope = 'LEGACY_UNSCOPED'
      AND turn_id IS NULL AND native_turn_id IS NULL
      AND target_key = agent_registration_id || char(0) || native_session_id)
  ),
  UNIQUE (target_type, target_key, deletion_generation)
);

CREATE TABLE dl_lifecycle_participant_results_v2 (
  operation_id TEXT NOT NULL REFERENCES dl_lifecycle_operations_v2 (operation_id) ON DELETE CASCADE,
  participant_name TEXT NOT NULL,
  participant_order INTEGER NOT NULL CHECK (participant_order >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'blocked')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_retry_at_ms INTEGER,
  last_error_code TEXT,
  completed_at_ms INTEGER,
  failed_at_ms INTEGER,
  CHECK (
    (status = 'pending' AND next_retry_at_ms IS NOT NULL
      AND completed_at_ms IS NULL AND failed_at_ms IS NULL)
    OR (status = 'completed' AND next_retry_at_ms IS NULL
      AND last_error_code IS NULL AND completed_at_ms IS NOT NULL AND failed_at_ms IS NULL)
    OR (status IN ('failed', 'blocked') AND next_retry_at_ms IS NULL
      AND last_error_code IS NOT NULL AND completed_at_ms IS NULL AND failed_at_ms IS NOT NULL)
  ),
  PRIMARY KEY (operation_id, participant_name),
  UNIQUE (operation_id, participant_order)
);

-- The predecessor schema did not enforce completion-shape invariants. Refuse
-- corrupt persisted state instead of inventing timestamps or retry outcomes.
CREATE TEMP TABLE migration_0016_state_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0016_state_guard (valid)
SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM dl_lifecycle_operations
  WHERE (status = 'pending' AND completed_at_ms IS NOT NULL)
     OR (status = 'completed' AND completed_at_ms IS NULL)
) THEN 1 ELSE 0 END;

DELETE FROM migration_0016_state_guard;
INSERT INTO migration_0016_state_guard (valid)
SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM dl_lifecycle_participant_results
  WHERE (status = 'pending' AND completed_at_ms IS NOT NULL)
     OR (status = 'completed' AND completed_at_ms IS NULL)
) THEN 1 ELSE 0 END;

DROP TABLE migration_0016_state_guard;

INSERT INTO dl_lifecycle_operations_v2 (
  operation_id, target_type, target_key, identity_scope, turn_id, agent_registration_id,
  connector_installation_id, native_session_id, native_turn_id, project_id,
  deletion_generation, source_generation, status, created_at_ms,
  completed_at_ms, failed_at_ms
)
SELECT operation_id, target_type, target_key, 'LEGACY_UNSCOPED', NULL,
       agent_registration_id, connector_installation_id, native_session_id,
       NULL, project_id,
       deletion_generation, source_generation, status, created_at_ms,
       completed_at_ms, NULL
FROM dl_lifecycle_operations;

INSERT INTO dl_lifecycle_participant_results_v2 (
  operation_id, participant_name, participant_order, status, attempts,
  next_retry_at_ms, last_error_code, completed_at_ms, failed_at_ms
)
SELECT operation_id, participant_name, participant_order, status, attempts,
       CASE WHEN status = 'pending' THEN next_retry_at_ms ELSE NULL END,
       CASE WHEN status = 'pending' THEN last_error_code ELSE NULL END,
       completed_at_ms, NULL
FROM dl_lifecycle_participant_results;

DROP TABLE dl_lifecycle_participant_results;
DROP TABLE dl_lifecycle_operations;

ALTER TABLE dl_lifecycle_operations_v2 RENAME TO dl_lifecycle_operations;
ALTER TABLE dl_lifecycle_participant_results_v2 RENAME TO dl_lifecycle_participant_results;

CREATE INDEX dl_lifecycle_participants_due
  ON dl_lifecycle_participant_results (status, next_retry_at_ms, participant_order)
  WHERE status = 'pending';
