-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- User corrections change Cognition association, never the historical Action binding.
PRAGMA legacy_alter_table = ON;
ALTER TABLE se_user_command_receipts RENAME TO se_user_command_receipts_v61;
CREATE TABLE se_user_command_receipts (
  accepted_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL UNIQUE,
  feedback_id TEXT,
  typed_kind TEXT NOT NULL CHECK (typed_kind IN (
    'PLAIN', 'TASK_OUTCOME_V1', 'PAIRED_COMPARISON_V1', 'ACCEPTABILITY_V1',
    'NUDGE_FEEDBACK_V1', 'CONTROLLED_CONTEXT_INPUT',
    'COGNITION_CORRECTION_V1', 'JUDGMENT_STANDARD_COMMAND_V1',
    'JUDGMENT_REVIEW_ANSWER_V1', 'EXTERNAL_SEARCH_APPROVAL_V1',
    'EXTERNAL_SEARCH_REQUEST_V1', 'PROBLEM_GOAL_V1',
    'PROBLEM_OBSERVATION_V1', 'PROBLEM_OUTCOME_V1', 'PROBLEM_ASSOCIATION_V1'
  )),
  source_id TEXT NOT NULL REFERENCES se_sources (source_id) ON DELETE CASCADE,
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id) ON DELETE CASCADE,
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id) ON DELETE CASCADE,
  command_fingerprint TEXT,
  created_at_ms INTEGER NOT NULL,
  origin_run_id TEXT CHECK (origin_run_id IS NULL OR typed_kind IN ('PLAIN', 'TASK_OUTCOME_V1'))
);
INSERT INTO se_user_command_receipts (
  accepted_seq, command_id, feedback_id, typed_kind, source_id, source_revision_id,
  evidence_span_id, command_fingerprint, created_at_ms, origin_run_id
)
SELECT accepted_seq, command_id, feedback_id, typed_kind, source_id, source_revision_id,
       evidence_span_id, command_fingerprint, created_at_ms, origin_run_id
FROM se_user_command_receipts_v61;
DROP TABLE se_user_command_receipts_v61;
PRAGMA legacy_alter_table = OFF;
CREATE INDEX se_user_command_receipts_source ON se_user_command_receipts (source_id, accepted_seq);

CREATE TABLE cg_problem_association_revisions (
  command_id TEXT PRIMARY KEY REFERENCES se_user_command_receipts(command_id),
  episode_id TEXT NOT NULL REFERENCES cg_problem_episodes(episode_id),
  from_problem_id TEXT NOT NULL REFERENCES cg_problem_threads(problem_id),
  to_problem_id TEXT NOT NULL REFERENCES cg_problem_threads(problem_id),
  accepted_episode_revision INTEGER NOT NULL CHECK(accepted_episode_revision >= 2),
  evidence_source_id TEXT NOT NULL REFERENCES se_sources(source_id),
  evidence_source_revision_id TEXT NOT NULL REFERENCES se_source_revisions(source_revision_id),
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans(evidence_span_id),
  created_at_ms INTEGER NOT NULL,
  UNIQUE(episode_id, accepted_episode_revision)
);
CREATE INDEX cg_problem_association_source ON cg_problem_association_revisions(evidence_source_id, episode_id);
ALTER TABLE cg_problem_episodes ADD COLUMN association_command_id TEXT REFERENCES cg_problem_association_revisions(command_id);
ALTER TABLE cg_problem_episodes ADD COLUMN association_valid INTEGER NOT NULL DEFAULT 1 CHECK(association_valid IN (0,1));

ALTER TABLE cg_problem_outcomes ADD COLUMN association_command_id TEXT REFERENCES cg_problem_association_revisions(command_id);

UPDATE sl_schema_metadata SET schema_version = 62 WHERE metadata_id = 1;
