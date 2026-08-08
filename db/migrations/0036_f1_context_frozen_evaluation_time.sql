-- Freeze the one domain-time coordinate used to evaluate every decision in a
-- Context Pack. Existing Packs were committed synchronously after evaluation,
-- so their durable creation time is the only honest historical coordinate.

CREATE TEMP TABLE migration_0036_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0036_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM app_schema_migrations WHERE version = 35)
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'cg_revisions_scope_authorization_insert'
  )
  AND EXISTS (SELECT 1 FROM pragma_table_info('ct_context_packs') WHERE name = 'created_at_ms')
  AND NOT EXISTS (SELECT 1 FROM pragma_table_info('ct_context_packs') WHERE name = 'evaluated_at_ms')
  THEN 1 ELSE 0 END;

DROP TABLE migration_0036_predecessor_guard;

ALTER TABLE ct_context_packs ADD COLUMN evaluated_at_ms INTEGER;

UPDATE ct_context_packs
SET evaluated_at_ms = created_at_ms
WHERE evaluated_at_ms IS NULL;

CREATE TRIGGER ct_context_packs_evaluated_at_insert
BEFORE INSERT ON ct_context_packs
WHEN NEW.evaluated_at_ms IS NULL
BEGIN
  SELECT RAISE(ABORT, 'Context Pack evaluated_at_ms is required');
END;

CREATE TRIGGER ct_context_packs_evaluated_at_update
BEFORE UPDATE OF evaluated_at_ms ON ct_context_packs
WHEN NEW.evaluated_at_ms IS NULL
BEGIN
  SELECT RAISE(ABORT, 'Context Pack evaluated_at_ms is required');
END;

CREATE TEMP TABLE migration_0036_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0036_integrity_guard (valid)
SELECT CASE WHEN
  NOT EXISTS (SELECT 1 FROM ct_context_packs WHERE evaluated_at_ms IS NULL)
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'ct_context_packs_evaluated_at_insert'
  )
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'ct_context_packs_evaluated_at_update'
  )
  AND NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)
  THEN 1 ELSE 0 END;

DROP TABLE migration_0036_integrity_guard;
