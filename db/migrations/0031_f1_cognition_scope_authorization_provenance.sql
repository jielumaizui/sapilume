-- USER_GLOBAL is only valid when UserControl accepted a concrete user basis.
-- The immutable revision stores only the basis kind and the opaque existing
-- explicit-command id; the command text remains in its owning command row.
ALTER TABLE cg_revisions
  ADD COLUMN scope_authorization_kind TEXT NULL
  CHECK (scope_authorization_kind IN ('COMMAND_TEXT', 'BROWSER_SCOPE_DIALOG'));

ALTER TABLE cg_revisions
  ADD COLUMN scope_authorization_command_id TEXT NULL;

CREATE INDEX cg_revisions_scope_authorization_command
  ON cg_revisions (scope_authorization_command_id)
  WHERE scope_authorization_command_id IS NOT NULL;
