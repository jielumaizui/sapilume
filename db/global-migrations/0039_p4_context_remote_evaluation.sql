-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P4-03: typed user selection and remote attempt facts keep their original owners.
PRAGMA legacy_alter_table = ON;
ALTER TABLE se_user_command_receipts RENAME TO se_user_command_receipts_v38;
CREATE TABLE se_user_command_receipts (
  accepted_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL UNIQUE,
  feedback_id TEXT,
  typed_kind TEXT NOT NULL CHECK (typed_kind IN ('PLAIN', 'TASK_OUTCOME_V1', 'PAIRED_COMPARISON_V1', 'ACCEPTABILITY_V1', 'NUDGE_FEEDBACK_V1', 'CONTROLLED_CONTEXT_INPUT')),
  source_id TEXT NOT NULL REFERENCES se_sources (source_id) ON DELETE CASCADE,
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id) ON DELETE CASCADE,
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans (evidence_span_id) ON DELETE CASCADE,
  command_fingerprint TEXT,
  created_at_ms INTEGER NOT NULL
);
INSERT INTO se_user_command_receipts (
  accepted_seq, command_id, feedback_id, typed_kind, source_id, source_revision_id,
  evidence_span_id, command_fingerprint, created_at_ms
)
SELECT accepted_seq, command_id, feedback_id, typed_kind, source_id, source_revision_id,
       evidence_span_id, command_fingerprint, created_at_ms
FROM se_user_command_receipts_v38;
DROP TABLE se_user_command_receipts_v38;
PRAGMA legacy_alter_table = OFF;
CREATE INDEX se_user_command_receipts_source ON se_user_command_receipts (source_id, accepted_seq);

-- Remote attempt facts belong to the existing Evolution work owner.
-- A reserved or sent attempt is charged even if a process dies before settlement.
ALTER TABLE ev_work ADD COLUMN next_step TEXT NOT NULL DEFAULT 'LOCAL'
  CHECK (next_step IN ('LOCAL', 'SELECT', 'RERANK_BASELINE', 'RERANK_CANDIDATE',
    'QA_BASELINE', 'QA_CANDIDATE', 'QUALIFY_CANDIDATE', 'SETTLE'));
ALTER TABLE ev_work ADD COLUMN current_unit_ordinal INTEGER NOT NULL DEFAULT 0
  CHECK (current_unit_ordinal BETWEEN 0 AND 100);
ALTER TABLE ev_work ADD COLUMN wait_reason TEXT
  CHECK (wait_reason IS NULL OR wait_reason IN ('WAIT_NEXT_DAY', 'BUDGET_CONFIGURATION_REQUIRED'));
ALTER TABLE ev_work ADD COLUMN qualification_progress_json TEXT
  CHECK (qualification_progress_json IS NULL OR (json_valid(qualification_progress_json) AND length(CAST(qualification_progress_json AS BLOB)) <= 4096));
ALTER TABLE ev_evaluation_units ADD COLUMN baseline_selection_json TEXT
  CHECK (baseline_selection_json IS NULL OR (json_valid(baseline_selection_json) AND length(CAST(baseline_selection_json AS BLOB)) <= 65536));
ALTER TABLE ev_evaluation_units ADD COLUMN candidate_selection_json TEXT
  CHECK (candidate_selection_json IS NULL OR (json_valid(candidate_selection_json) AND length(CAST(candidate_selection_json AS BLOB)) <= 65536));
ALTER TABLE ev_evaluation_units ADD COLUMN baseline_remaining_ms REAL
  CHECK (baseline_remaining_ms IS NULL OR baseline_remaining_ms BETWEEN 0 AND 1500);
ALTER TABLE ev_evaluation_units ADD COLUMN candidate_remaining_ms REAL
  CHECK (candidate_remaining_ms IS NULL OR candidate_remaining_ms BETWEEN 0 AND 1500);

CREATE TABLE ev_model_attempts (
  attempt_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES ev_work (work_id) ON DELETE CASCADE,
  unit_key TEXT NOT NULL,
  arm TEXT NOT NULL CHECK (arm IN ('BASELINE', 'CANDIDATE', 'SHARED', 'QUALIFICATION')),
  call_kind TEXT NOT NULL CHECK (call_kind IN ('QUERY_EMBEDDING', 'RERANK', 'EVIDENCE_QA', 'QA_QUALIFICATION')),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  profile_id TEXT NOT NULL REFERENCES uc_cognition_model_profiles (profile_id),
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  destination_fingerprint TEXT NOT NULL,
  budget_revision INTEGER NOT NULL CHECK (budget_revision >= 0),
  budget_day TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('RESERVED', 'SENT', 'COMPLETED', 'FAILED', 'UNKNOWN')),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  latency_ms REAL CHECK (latency_ms IS NULL OR latency_ms >= 0),
  error_code TEXT,
  reserved_at_ms INTEGER NOT NULL,
  sent_at_ms INTEGER,
  settled_at_ms INTEGER,
  UNIQUE (work_id, unit_key, arm, call_kind, ordinal),
  CHECK ((state = 'RESERVED' AND sent_at_ms IS NULL AND settled_at_ms IS NULL)
    OR (state = 'SENT' AND sent_at_ms IS NOT NULL AND settled_at_ms IS NULL)
    OR (state IN ('COMPLETED', 'FAILED', 'UNKNOWN') AND settled_at_ms IS NOT NULL))
);
CREATE INDEX ev_model_attempts_work_state ON ev_model_attempts (work_id, state, attempt_id);

-- Context owns production QA/query/rerank usage. EV preview uses only ev_model_attempts.
CREATE TABLE ct_model_call_facts (
  fact_id TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('EXPOSURE', 'QUALIFICATION')),
  subject_id TEXT NOT NULL,
  call_kind TEXT NOT NULL CHECK (call_kind IN ('QUERY_EMBEDDING', 'RERANK', 'EVIDENCE_QA', 'QA_QUALIFICATION')),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  profile_id TEXT NOT NULL REFERENCES uc_cognition_model_profiles (profile_id),
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  destination_fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('SENT', 'COMPLETED', 'FAILED', 'UNKNOWN')),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  latency_ms REAL CHECK (latency_ms IS NULL OR latency_ms >= 0),
  error_code TEXT,
  sent_at_ms INTEGER NOT NULL,
  settled_at_ms INTEGER,
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > sent_at_ms),
  UNIQUE (subject_kind, subject_id, call_kind, ordinal),
  CHECK ((state = 'SENT' AND settled_at_ms IS NULL)
    OR (state IN ('COMPLETED', 'FAILED', 'UNKNOWN') AND settled_at_ms IS NOT NULL))
);
CREATE INDEX ct_model_call_facts_expiry ON ct_model_call_facts (expires_at_ms, fact_id);
CREATE INDEX ct_model_call_facts_subject ON ct_model_call_facts (subject_kind, subject_id, call_kind);

-- Qualification can be prepared for an exact verified candidate. Production
-- answer selection still resolves only the active profile in Context code.
DROP TRIGGER ct_evidence_qa_qualifications_exact_profile;
CREATE TRIGGER ct_evidence_qa_qualifications_exact_profile
BEFORE INSERT ON ct_evidence_qa_qualifications
WHEN NOT EXISTS (
  SELECT 1 FROM uc_cognition_model_profiles AS profile
  WHERE profile.profile_id = NEW.profile_id
    AND profile.model_role = 'LLM'
    AND profile.state IN ('verified', 'active')
    AND profile.generation = NEW.profile_generation
    AND profile.model_id = NEW.model_id
)
BEGIN
  SELECT RAISE(ABORT, 'Evidence QA qualification profile is not current');
END;

UPDATE sl_schema_metadata SET schema_version = 39
WHERE metadata_id = 1 AND schema_version = 38;
