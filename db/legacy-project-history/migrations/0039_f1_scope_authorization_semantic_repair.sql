-- Forward-only semantic repair for USER_GLOBAL provenance written by 0035.
-- The migration runner has already re-derived every USER_GLOBAL row through
-- UserControl's canonical authorization policy before this SQL is executed.

CREATE TEMP TABLE migration_0039_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0039_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM app_schema_migrations WHERE version = 38)
  AND EXISTS (SELECT 1 FROM pragma_table_info('cg_revisions') WHERE name = 'scope_authorization_kind')
  AND EXISTS (SELECT 1 FROM pragma_table_info('app_configuration_revisions') WHERE name = 'reason_code')
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'cg_revisions_scope_authorization_insert'
  )
  AND EXISTS (
    SELECT 1 FROM sqlite_master
    WHERE type = 'trigger' AND name = 'cg_revisions_scope_authorization_update'
  )
  THEN 1 ELSE 0 END;

DROP TABLE migration_0039_predecessor_guard;

CREATE TEMP TABLE migration_0039_semantic_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0039_semantic_guard (valid)
SELECT CASE WHEN NOT EXISTS (
  SELECT 1
  FROM cg_revisions AS revision
  LEFT JOIN cg_explicit_commands AS command
    ON command.command_id = revision.scope_authorization_command_id
   AND command.operation_id = revision.created_by_operation_id
  WHERE revision.effective_scope = 'USER_GLOBAL'
    AND (
      command.command_id IS NULL
      OR revision.scope_authorization_kind NOT IN ('COMMAND_TEXT', 'BROWSER_SCOPE_DIALOG')
    )
) THEN 1 ELSE 0 END;

DROP TABLE migration_0039_semantic_guard;

CREATE TEMP TABLE migration_0039_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0039_integrity_guard (valid)
SELECT CASE WHEN
  NOT EXISTS (
    SELECT 1 FROM cg_revisions
    WHERE (effective_scope = 'USER_GLOBAL') <>
          (scope_authorization_kind IS NOT NULL AND scope_authorization_command_id IS NOT NULL)
       OR (scope_authorization_kind IS NULL) <> (scope_authorization_command_id IS NULL)
  )
  AND NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)
  THEN 1 ELSE 0 END;

DROP TABLE migration_0039_integrity_guard;
