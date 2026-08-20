-- P2-06E: SQLite is only the active data-generation binding projection.
-- Installation topology, service state, port and active pair remain owned by
-- the SQLite-external InstallationLifecycleStore.
ALTER TABLE app_installations RENAME TO app_installations_before_lifecycle;

CREATE TABLE app_installations (
  installation_id TEXT PRIMARY KEY,
  control_center_port INTEGER NOT NULL CHECK (control_center_port BETWEEN 1 AND 65535),
  created_at_ms INTEGER NOT NULL,
  data_generation_id TEXT,
  active_pair_binding_id TEXT,
  CHECK (
    (data_generation_id IS NULL AND active_pair_binding_id IS NULL)
    OR (
      data_generation_id IS NOT NULL
      AND active_pair_binding_id IS NOT NULL
      AND length(CAST(data_generation_id AS BLOB)) BETWEEN 1 AND 128
      AND length(CAST(active_pair_binding_id AS BLOB)) BETWEEN 1 AND 128
    )
  )
);

INSERT INTO app_installations (
  installation_id, control_center_port, created_at_ms,
  data_generation_id, active_pair_binding_id
)
SELECT installation_id, control_center_port, created_at_ms, NULL, NULL
FROM app_installations_before_lifecycle;

DROP TABLE app_installations_before_lifecycle;

-- Retained uninstall revokes model and Agent credentials in one transaction.
-- The cleanup queue stays the sole retry owner for both credential classes.
ALTER TABLE uc_credential_cleanup_operations RENAME TO uc_credential_cleanup_operations_before_lifecycle;

CREATE TABLE uc_credential_cleanup_operations (
  cleanup_id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  account TEXT NOT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('MODEL_PROFILE', 'AGENT_BINDING')),
  owner_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'CLAIMED', 'COMPLETED', 'FAILED')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  lease_until_ms INTEGER,
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  UNIQUE (service, account),
  CHECK ((status = 'CLAIMED') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL)),
  CHECK ((status = 'COMPLETED') = (completed_at_ms IS NOT NULL))
);

INSERT INTO uc_credential_cleanup_operations (
  cleanup_id, service, account, owner_kind, owner_id, status, attempt_count,
  due_at_ms, claim_token, lease_until_ms, last_error_code, created_at_ms, completed_at_ms
)
SELECT cleanup_id, service, account, owner_kind, owner_id, status, attempt_count,
       due_at_ms, claim_token, lease_until_ms, last_error_code, created_at_ms, completed_at_ms
FROM uc_credential_cleanup_operations_before_lifecycle;

DROP TABLE uc_credential_cleanup_operations_before_lifecycle;

CREATE INDEX uc_credential_cleanup_due
  ON uc_credential_cleanup_operations (status, due_at_ms, cleanup_id);

UPDATE sl_schema_metadata
SET schema_version = 30
WHERE metadata_id = 1 AND schema_version = 29;
