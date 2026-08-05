-- F0 review remediation: DataLifecycle owns durable deletion propagation and
-- ConnectorInbox is the single durable state machine for accepted events.

ALTER TABLE lag_connector_inbox ADD COLUMN last_error_code TEXT;

-- Preserve retry progress from the retired duplicate job state machine.
UPDATE lag_connector_inbox
SET retry_count = MAX(
      retry_count,
      COALESCE((
        SELECT attempts
        FROM app_durable_jobs
        WHERE kind = 'connector-inbox-drain'
          AND reference_id = lag_connector_inbox.inbox_id
        ORDER BY created_at_ms DESC
        LIMIT 1
      ), 0)
    ),
    next_retry_at_ms = COALESCE(
      (
        SELECT next_run_at_ms
        FROM app_durable_jobs
        WHERE kind = 'connector-inbox-drain'
          AND reference_id = lag_connector_inbox.inbox_id
          AND status = 'pending'
        ORDER BY created_at_ms DESC
        LIMIT 1
      ),
      next_retry_at_ms,
      received_at_ms
    )
WHERE status = 'accepted';

DROP INDEX app_durable_jobs_due;
DROP TABLE app_durable_jobs;

CREATE TABLE dl_lifecycle_operations (
  operation_id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type = 'source'),
  target_key TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  agent_registration_id TEXT NOT NULL,
  connector_installation_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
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
  UNIQUE (target_type, target_key, deletion_generation)
);

CREATE TABLE dl_lifecycle_participant_results (
  operation_id TEXT NOT NULL REFERENCES dl_lifecycle_operations (operation_id) ON DELETE CASCADE,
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

CREATE INDEX dl_lifecycle_participants_due
  ON dl_lifecycle_participant_results (status, next_retry_at_ms, participant_order)
  WHERE status = 'pending';
