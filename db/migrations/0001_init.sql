-- F0-01 initial schema: installation, settings, web sessions and the
-- UserControl-owned user/preferences tables. Locale and onboarding state
-- belong to UserControl (uc_*), never to app_settings.

CREATE TABLE app_installations (
  installation_id TEXT PRIMARY KEY,
  control_center_port INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE app_web_sessions (
  session_id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  csrf_token_hash TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER NOT NULL
);

CREATE TABLE uc_users (
  user_id TEXT PRIMARY KEY,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE uc_user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES uc_users (user_id),
  locale TEXT CHECK (locale IN ('zh', 'en')),
  onboarding_completed INTEGER NOT NULL DEFAULT 0 CHECK (onboarding_completed IN (0, 1)),
  updated_at_ms INTEGER NOT NULL
);
