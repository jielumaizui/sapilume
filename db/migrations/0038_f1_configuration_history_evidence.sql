-- Make configuration history self-explanatory: every attempt records the
-- previous saved value and a stable outcome reason. Historical rejected rows
-- cannot be classified more precisely, so they are marked honestly instead
-- of being guessed as a conflict or validation failure.

CREATE TEMP TABLE migration_0038_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0038_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM app_schema_migrations WHERE version = 37)
  AND EXISTS (SELECT 1 FROM pragma_table_info('app_configuration_revisions') WHERE name = 'value_json')
  AND NOT EXISTS (SELECT 1 FROM pragma_table_info('app_configuration_revisions') WHERE name = 'previous_value_json')
  AND NOT EXISTS (SELECT 1 FROM pragma_table_info('app_configuration_revisions') WHERE name = 'reason_code')
  THEN 1 ELSE 0 END;

DROP TABLE migration_0038_predecessor_guard;

ALTER TABLE app_configuration_revisions ADD COLUMN previous_value_json TEXT;
ALTER TABLE app_configuration_revisions ADD COLUMN reason_code TEXT;

UPDATE app_configuration_revisions AS current
SET previous_value_json = (
  SELECT prior.value_json
  FROM app_configuration_revisions AS prior
  WHERE prior.key = current.key
    AND prior.result = 'applied'
    AND (
      prior.created_at_ms < current.created_at_ms
      OR (prior.created_at_ms = current.created_at_ms AND prior.rowid < current.rowid)
    )
  ORDER BY prior.created_at_ms DESC, prior.rowid DESC
  LIMIT 1
),
reason_code = CASE
  WHEN current.result = 'applied' THEN 'APPLIED'
  ELSE 'HISTORICAL_REJECTED_REASON_UNAVAILABLE'
END;

CREATE TRIGGER app_configuration_revisions_evidence_insert
BEFORE INSERT ON app_configuration_revisions
WHEN NEW.reason_code IS NULL OR NEW.reason_code NOT IN (
  'APPLIED',
  'VALUE_INVALID',
  'REVISION_CONFLICT',
  'HISTORICAL_REJECTED_REASON_UNAVAILABLE'
)
BEGIN
  SELECT RAISE(ABORT, 'configuration history reason_code is invalid');
END;

CREATE TRIGGER app_configuration_revisions_evidence_update
BEFORE UPDATE OF reason_code ON app_configuration_revisions
WHEN NEW.reason_code IS NULL OR NEW.reason_code NOT IN (
  'APPLIED',
  'VALUE_INVALID',
  'REVISION_CONFLICT',
  'HISTORICAL_REJECTED_REASON_UNAVAILABLE'
)
BEGIN
  SELECT RAISE(ABORT, 'configuration history reason_code is invalid');
END;

CREATE TEMP TABLE migration_0038_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0038_integrity_guard (valid)
SELECT CASE WHEN
  NOT EXISTS (SELECT 1 FROM app_configuration_revisions WHERE reason_code IS NULL)
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'app_configuration_revisions_evidence_insert'
  )
  AND NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)
  THEN 1 ELSE 0 END;

DROP TABLE migration_0038_integrity_guard;
