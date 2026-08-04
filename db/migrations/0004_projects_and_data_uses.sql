-- F0-02: Projects stay with UserControl (uc_*); DataUsePermission stays with
-- DataLifecycle (dl_*). Both F0 data uses start revoked (default deny).

CREATE TABLE uc_projects (
  project_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

-- The domain trims names before writing; this index is the authoritative
-- guard so two projects can never share a name, ignoring letter case.
CREATE UNIQUE INDEX uc_projects_name_nocase ON uc_projects (name COLLATE NOCASE);

-- The authorized default Project. It stays NULL until the user deliberately
-- selects one; readers must fail on a dangling reference, never fall back to
-- an arbitrary project.
ALTER TABLE uc_users
  ADD COLUMN default_project_id TEXT REFERENCES uc_projects (project_id);

CREATE TABLE dl_data_use_permissions (
  use_kind TEXT PRIMARY KEY
    CHECK (use_kind IN ('NEW_CONVERSATION_CAPTURE', 'CONTEXT_DELIVERY')),
  state TEXT NOT NULL CHECK (state IN ('granted', 'revoked')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  updated_at_ms INTEGER NOT NULL
);

-- Seeded revoked rows make the default-deny baseline explicit. A missing row
-- is corruption, not a hidden default. Grant/revoke commands bump the per-use
-- generation only when the state actually changes, so consumers can snapshot
-- a permission epoch (prospective revocation).
INSERT INTO dl_data_use_permissions (use_kind, state, generation, updated_at_ms)
SELECT 'NEW_CONVERSATION_CAPTURE', 'revoked', 1, CAST (strftime('%s', 'now') AS INTEGER) * 1000
UNION ALL
SELECT 'CONTEXT_DELIVERY', 'revoked', 1, CAST (strftime('%s', 'now') AS INTEGER) * 1000;
