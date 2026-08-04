-- FirstRunOnboarding is resumable: the current step persists so a user who
-- closes the page mid-flow returns to where they left off. Distinct from the
-- auto-open-once marker (app_settings) and from onboarding_completed.

ALTER TABLE uc_user_preferences
  ADD COLUMN onboarding_step TEXT NOT NULL DEFAULT 'bookmark'
    CHECK (onboarding_step IN ('bookmark', 'language', 'done'));

-- Databases created before this migration may already have finished
-- onboarding; keep their step consistent with the completed flag.
UPDATE uc_user_preferences SET onboarding_step = 'done' WHERE onboarding_completed = 1;
