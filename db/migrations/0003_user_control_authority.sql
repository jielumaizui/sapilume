-- UserControl has one authoritative row. Locale and FirstRunOnboarding state
-- can no longer become detached from the local user or disagree with a
-- second completion flag.

CREATE TEMP TABLE uc_user_control_migration_guard (
  state TEXT NOT NULL
    CONSTRAINT USER_CONTROL_STATE_CORRUPT CHECK (state = 'valid')
);

INSERT INTO uc_user_control_migration_guard (state)
SELECT CASE WHEN (SELECT COUNT(*) FROM uc_users) > 1 OR EXISTS (
  SELECT 1
  FROM uc_users AS users
  LEFT JOIN uc_user_preferences AS preferences
    ON preferences.user_id = users.user_id
  WHERE preferences.user_id IS NULL
     OR preferences.onboarding_step IS NULL
     OR preferences.onboarding_step NOT IN ('bookmark', 'language', 'done')
     OR (preferences.locale IS NOT NULL AND preferences.locale NOT IN ('zh', 'en'))
     OR (preferences.onboarding_step = 'done' AND preferences.locale IS NULL)
) THEN 'corrupt' ELSE 'valid' END;

DROP TABLE uc_user_control_migration_guard;

CREATE TABLE uc_users_v2 (
  user_id TEXT PRIMARY KEY,
  locale TEXT CHECK (locale IN ('zh', 'en')),
  onboarding_step TEXT NOT NULL CHECK (onboarding_step IN ('bookmark', 'language', 'done')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK (onboarding_step != 'done' OR locale IS NOT NULL)
);

-- LEFT JOIN is deliberate: a missing preference row produces NULL for the
-- NOT NULL state columns and aborts this transaction instead of inventing a
-- default. The persisted step is canonical; onboarding_completed is retired.
INSERT INTO uc_users_v2 (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
SELECT users.user_id,
       preferences.locale,
       preferences.onboarding_step,
       users.created_at_ms,
       preferences.updated_at_ms
FROM uc_users AS users
LEFT JOIN uc_user_preferences AS preferences
  ON preferences.user_id = users.user_id;

DROP TABLE uc_user_preferences;
DROP TABLE uc_users;
ALTER TABLE uc_users_v2 RENAME TO uc_users;
CREATE UNIQUE INDEX uc_users_singleton ON uc_users ((1));
