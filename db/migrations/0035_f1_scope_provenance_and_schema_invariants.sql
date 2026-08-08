-- Repair the released 0031 contract without weakening the fail-closed reader.
-- The transactional migration runner first validates/backfills legacy rows
-- through UserControl's canonical authorization parser. This SQL then enforces
-- that no unproven USER_GLOBAL row remains.

CREATE TEMP TABLE migration_0035_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0035_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM app_schema_migrations WHERE version = 34)
  AND EXISTS (SELECT 1 FROM pragma_table_info('cg_revisions') WHERE name = 'effective_from_ms')
  AND EXISTS (SELECT 1 FROM pragma_table_info('cg_revisions') WHERE name = 'scope_authorization_kind')
  AND EXISTS (SELECT 1 FROM pragma_table_info('ct_context_decisions') WHERE name = 'cognition_id')
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'index' AND name = 'app_cognition_hive_cells_project_coordinate'
  )
  THEN 1 ELSE 0 END;

DROP TABLE migration_0035_predecessor_guard;

-- Refuse ambiguous or orphaned history after the semantic backfill.
CREATE TEMP TABLE migration_0035_authorization_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0035_authorization_guard (valid)
SELECT CASE WHEN NOT EXISTS (
  SELECT 1
  FROM cg_revisions AS revision
  WHERE revision.effective_scope = 'USER_GLOBAL'
    AND revision.scope_authorization_kind IS NULL
    AND revision.scope_authorization_command_id IS NULL
) THEN 1 ELSE 0 END;

DROP TABLE migration_0035_authorization_guard;

-- Direct SQL and future migrations must obey the same invariant as the
-- repository. Triggers avoid another large table rebuild while still making
-- the owner contract a database-enforced write invariant.
CREATE TRIGGER cg_revisions_scope_authorization_insert
BEFORE INSERT ON cg_revisions
WHEN NOT (
  (
    NEW.effective_scope = 'USER_GLOBAL'
    AND NEW.scope_authorization_kind IS NOT NULL
    AND NEW.scope_authorization_command_id IS NOT NULL
  )
  OR (
    NEW.effective_scope <> 'USER_GLOBAL'
    AND NEW.scope_authorization_kind IS NULL
    AND NEW.scope_authorization_command_id IS NULL
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid cognition scope authorization provenance');
END;

CREATE TRIGGER cg_revisions_scope_authorization_update
BEFORE UPDATE OF effective_scope, scope_authorization_kind, scope_authorization_command_id
ON cg_revisions
WHEN NOT (
  (
    NEW.effective_scope = 'USER_GLOBAL'
    AND NEW.scope_authorization_kind IS NOT NULL
    AND NEW.scope_authorization_command_id IS NOT NULL
  )
  OR (
    NEW.effective_scope <> 'USER_GLOBAL'
    AND NEW.scope_authorization_kind IS NULL
    AND NEW.scope_authorization_command_id IS NULL
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid cognition scope authorization provenance');
END;

CREATE TEMP TABLE migration_0035_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0035_integrity_guard (valid)
SELECT CASE WHEN
  NOT EXISTS (
    SELECT 1 FROM cg_revisions
    WHERE (effective_scope = 'USER_GLOBAL') <>
          (scope_authorization_kind IS NOT NULL AND scope_authorization_command_id IS NOT NULL)
       OR (scope_authorization_kind IS NULL) <> (scope_authorization_command_id IS NULL)
  )
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'cg_revisions_scope_authorization_insert'
  )
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'cg_revisions_scope_authorization_update'
  )
  AND NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)
  THEN 1 ELSE 0 END;

DROP TABLE migration_0035_integrity_guard;
