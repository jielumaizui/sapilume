-- F1-07: revision relations, scope variants and semantic conflict closure.
--
-- cg_semantic_relations holds the cross-cognition relations the F1-07 commit
-- path writes after the owner verifies the model's relation judgment:
-- NARROWS (a scoped variant: same Project, Agent-narrower scope) and
-- CONTRADICTS (obvious WorldClaim contradiction; both sides stay active).
-- Semantic duplicates converge through the reinforcement lineage in
-- cg_revision_parents instead of a relation row, and SUPERSEDES stays defined
-- on that same revision-parent owner until the F1-10 CORRECT consumer — there
-- is no automatic merge/consolidation shell here.
--
-- cg_interpretations gains the durable relation claim (nullable pair): the
-- model's judgment is persisted with the interpretation so the apply phase
-- re-read after a crash verifies the exact claim the model returned.

-- Predecessor shape guard: the v23 coverage/lexical schema exists and none of
-- the 0024 objects does.
CREATE TEMP TABLE migration_0024_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0024_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cg_revision_parents')
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_cognition_fts_watermark')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'cg_semantic_relations')
  AND NOT EXISTS (SELECT 1 FROM pragma_table_info('cg_interpretations') WHERE name = 'relation_kind')
  THEN 1 ELSE 0 END;

DROP TABLE migration_0024_predecessor_guard;

-- One verified cross-cognition relation between two revisions. Revisions are
-- immutable, so the relation is an append-only fact; current-head resolution
-- always happens at read time against cg_cognitions.current_revision_id.
CREATE TABLE cg_semantic_relations (
  relation_id TEXT PRIMARY KEY,
  revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  related_revision_id TEXT NOT NULL REFERENCES cg_revisions (cognitive_revision_id),
  relation TEXT NOT NULL CHECK (relation IN ('NARROWS', 'CONTRADICTS')),
  created_by_operation_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (revision_id, related_revision_id, relation),
  CHECK (revision_id <> related_revision_id)
);

CREATE INDEX cg_semantic_relations_related ON cg_semantic_relations (related_revision_id);

-- The model's relation judgment, persisted with the interpretation it rode
-- in on. relation_kind is the wire vocabulary (SAME converges to a
-- reinforcement, never a relation row); the pair is all-or-nothing, enforced
-- by the owner write path and the read-side schema.
ALTER TABLE cg_interpretations
  ADD COLUMN relation_kind TEXT
  CHECK (relation_kind IN ('SAME', 'NARROWS', 'CONTRADICTS'));

ALTER TABLE cg_interpretations
  ADD COLUMN relation_revision_id TEXT;

-- The migration must leave the database referentially intact.
CREATE TABLE migration_0024_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0024_integrity_guard (valid)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check) THEN 1 ELSE 0 END;

DROP TABLE migration_0024_integrity_guard;
