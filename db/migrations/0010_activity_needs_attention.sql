-- F0-09: Activity Log and Needs Attention (support layer). Neither holds
-- business truth; both hold IDs, states, time and minimal summaries only —
-- never prompts, content or secrets.

CREATE TABLE app_activity_log (
  entry_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX app_activity_log_time ON app_activity_log (created_at_ms);

CREATE TABLE app_needs_attention (
  issue_id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  object_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'dismissed', 'resolved')),
  detail TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (code, object_key)
);
