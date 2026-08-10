-- F1-06: lexical dedupe foundation, automatic incremental coverage and long
-- conversations.
--
-- cg_distillation_states binds the durable subject identity (a tagged union:
-- ConversationStreamRef = agent + installation + native session + Project, or
-- FileDistillationRef = one source revision). The contiguous cursor is only
-- meaningful inside one subject; it is an acceptance-sequence fact for
-- conversation streams and a paragraph-span ordinal for files.
-- cg_coverage_segments records every handled window with the actual
-- SourceRevision/EvidenceSpan refs, its channel, the sequence range, the
-- context-only overlap and holes/open tails. An EXPLICIT segment never
-- advances the AUTOMATIC cursor.
--
-- app_cognition_fts is the Support-owned, rebuildable FTS5 projection of
-- current revision statements. It is never a second Cognition truth: the
-- canonical commit writes only the revision truth plus a content-free
-- projection work receipt in the same transaction, and the MAINTENANCE worker
-- advances the index and its watermark asynchronously. While receipts are
-- pending or failed the watermark lags and candidate reads fail closed.

-- Predecessor shape guard: the v22 explicit cognition schema exists and none
-- of the 0023 tables does.
CREATE TEMP TABLE migration_0023_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0023_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cg_proposals')
  AND EXISTS (SELECT 1 FROM pragma_table_info('cg_revisions') WHERE name = 'deleted_at_ms')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'cg_distillation_states')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'app_cognition_fts')
  THEN 1 ELSE 0 END;

DROP TABLE migration_0023_predecessor_guard;

-- The durable distillation subject. Exactly one branch of the tagged union is
-- populated; any Project/Agent/installation/session change opens a new
-- stream, and a file subject is exactly one source revision.
CREATE TABLE cg_distillation_states (
  subject_key TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('CONVERSATION_STREAM', 'FILE_DISTILLATION')),
  agent_registration_id TEXT,
  connector_installation_id TEXT,
  native_session_id TEXT,
  project_id TEXT NOT NULL,
  source_revision_id TEXT,
  contiguous_covered_through_seq INTEGER NOT NULL DEFAULT 0
    CHECK (contiguous_covered_through_seq >= 0),
  -- Chunk progress inside the first uncovered unit (an oversized turn/file
  -- span): how many of its ordered content spans are already covered.
  partial_covered_through_ordinal INTEGER NOT NULL DEFAULT 0
    CHECK (partial_covered_through_ordinal >= 0),
  open_tail_revision_id TEXT,
  last_covered_turn_source_id TEXT,
  processor_version TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK (
    (subject_kind = 'CONVERSATION_STREAM') = (agent_registration_id IS NOT NULL
      AND connector_installation_id IS NOT NULL AND native_session_id IS NOT NULL
      AND source_revision_id IS NULL)
  ),
  CHECK (
    (subject_kind = 'FILE_DISTILLATION') = (source_revision_id IS NOT NULL
      AND agent_registration_id IS NULL AND connector_installation_id IS NULL
      AND native_session_id IS NULL)
  )
);

-- One handled window. Refs are the actual SourceRevision/EvidenceSpan ids the
-- window used; overlap refs are context-only and never advance coverage.
-- window_status: COVERED | COVERED_NO_ADMISSIBLE | EXPLICIT_TARGET |
-- MODEL_FAILED | CHUNK_EXCEEDS_BUDGET | OPEN_TAIL. window_result_json holds
-- only ids and counts (WindowContentResult), never content.
CREATE TABLE cg_coverage_segments (
  segment_id TEXT PRIMARY KEY,
  subject_key TEXT NOT NULL REFERENCES cg_distillation_states (subject_key),
  channel TEXT NOT NULL CHECK (channel IN ('EXPLICIT', 'AUTOMATIC')),
  kind TEXT NOT NULL CHECK (kind IN ('COVERED', 'HOLE', 'OPEN_TAIL')),
  start_seq INTEGER NOT NULL CHECK (start_seq >= 0),
  end_seq INTEGER NOT NULL CHECK (end_seq >= start_seq),
  source_revision_refs_json TEXT NOT NULL,
  evidence_span_refs_json TEXT NOT NULL,
  overlap_revision_refs_json TEXT,
  window_status TEXT NOT NULL CHECK (window_status IN (
    'COVERED', 'COVERED_NO_ADMISSIBLE', 'EXPLICIT_TARGET',
    'MODEL_FAILED', 'CHUNK_EXCEEDS_BUDGET', 'OPEN_TAIL'
  )),
  window_result_json TEXT,
  operation_id TEXT,
  created_at_ms INTEGER NOT NULL,
  CHECK ((kind = 'OPEN_TAIL') = (window_status = 'OPEN_TAIL')),
  CHECK (kind <> 'HOLE' OR window_status IN ('MODEL_FAILED', 'CHUNK_EXCEEDS_BUDGET'))
);

CREATE INDEX cg_coverage_segments_subject
  ON cg_coverage_segments (subject_key, channel, kind, start_seq);

-- Revision parent links (detailed design §13.3): F1-06 writes REINFORCEMENT
-- for a semantic successor; SUPERSEDES is enumerated on the same owner so the
-- F1-10 CORRECT consumer does not break the schema, and stays unwritten
-- until then.
CREATE TABLE cg_revision_parents (
  cognitive_revision_id TEXT PRIMARY KEY REFERENCES cg_revisions (cognitive_revision_id),
  parent_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  relation TEXT NOT NULL CHECK (relation IN ('REINFORCEMENT', 'SUPERSEDES')),
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX cg_revision_parents_parent ON cg_revision_parents (parent_revision_id);

-- The Support-owned lexical projection. Only the statement text is indexed;
-- every other column is unindexed metadata for the bounded candidate query.
-- Eligibility (current head, lifecycle, scope, deletion) is always re-judged
-- against the cg_* owner truth by the candidate caller.
CREATE VIRTUAL TABLE app_cognition_fts USING fts5(
  statement,
  revision_id UNINDEXED,
  cognition_id UNINDEXED,
  type UNINDEXED,
  scope_project_id UNINDEXED,
  scope_agent_registration_id UNINDEXED
);

-- Single-row projection watermark: the highest applied receipt sequence.
CREATE TABLE app_cognition_fts_watermark (
  watermark_id INTEGER PRIMARY KEY CHECK (watermark_id = 1),
  applied_receipt_seq INTEGER NOT NULL CHECK (applied_receipt_seq >= 0),
  updated_at_ms INTEGER NOT NULL
);

INSERT INTO app_cognition_fts_watermark (watermark_id, applied_receipt_seq, updated_at_ms)
VALUES (1, 0, 0);

-- The owner-local projection work truth (no second business state): one
-- content-free receipt per indexed revision, claimed and advanced by the
-- MAINTENANCE worker. supersedes_revision_id lets the worker drop the
-- previous current-head entry when a reinforcement successor lands.
CREATE TABLE app_cognition_fts_work_receipts (
  receipt_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  revision_id TEXT NOT NULL UNIQUE,
  cognition_id TEXT NOT NULL,
  supersedes_revision_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_run_at_ms INTEGER,
  claim_token TEXT,
  claimed_at_ms INTEGER,
  lease_until_ms INTEGER,
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  applied_at_ms INTEGER,
  CHECK ((claim_token IS NULL) = (claimed_at_ms IS NULL AND lease_until_ms IS NULL)),
  CHECK ((status = 'processing') = (claim_token IS NOT NULL)),
  CHECK ((status = 'done') = (applied_at_ms IS NOT NULL)),
  CHECK (status <> 'failed' OR last_error_code IS NOT NULL)
);

CREATE INDEX app_cognition_fts_work_receipts_due
  ON app_cognition_fts_work_receipts (status, next_run_at_ms)
  WHERE status = 'pending';

-- Automatic windows and file distillation bind their trigger to the durable
-- subject; explicit command triggers keep NULL. window_plan_json carries the
-- planned window's cursor facts (coveredThroughSeq, partial ordinal, turn
-- source) from the planning phase to the coverage commit — it is the durable
-- definition of the work, never content.
ALTER TABLE cg_triggers
  ADD COLUMN subject_key TEXT REFERENCES cg_distillation_states (subject_key);

ALTER TABLE cg_triggers
  ADD COLUMN window_plan_json TEXT;

-- The migration must leave the database referentially intact.
CREATE TABLE migration_0023_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0023_integrity_guard (valid)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check) THEN 1 ELSE 0 END;

DROP TABLE migration_0023_integrity_guard;
