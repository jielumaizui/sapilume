-- F1-01: generalize SourceEvidence into Project-safe Source, Evidence and
-- exact UTF-8 EvidenceSpan. Forward-only deepening of the v17 conversation
-- store: ConnectorTurn facts move to se_conversation_sources, every committed
-- revision gains one Evidence with a canonical full-body span, and legacy
-- rows keep their capture-time Project only where the surviving evidence is
-- unique. No default Project is ever guessed.

-- Predecessor shape guard: this migration only runs on the frozen v17 shape.
-- The migration runner atomically appends nullable turn columns when it sees
-- the released session-scoped v17 Source shape, so both known predecessor
-- forms are normalized before this raw SQL is parsed.
CREATE TABLE migration_0018_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0018_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM pragma_table_info('se_sources') WHERE name = 'provenance_scope')
  AND EXISTS (SELECT 1 FROM pragma_table_info('lag_connector_turns') WHERE name = 'last_stop_cycle')
  AND EXISTS (SELECT 1 FROM pragma_table_info('lag_connector_inbox') WHERE name = 'last_error_code')
  AND NOT EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'se_evidence'
  )
THEN 1 ELSE 0 END;

DROP TABLE migration_0018_predecessor_guard;

-- State-contract triggers referencing the rebuilt tables are dropped before
-- the rename so no body is silently rewritten; they are recreated below.
-- lag_connector_inbox is rebuilt alongside the se_* family: with foreign
-- keys enforced, ALTER TABLE RENAME would rewrite its REFERENCES clause onto
-- the legacy table name, so a copy-based rebuild is the only shape that
-- keeps the durable acceptance buffer's rows and identities exactly intact.
DROP TRIGGER lag_connector_inbox_state_contract_insert;
DROP TRIGGER lag_connector_inbox_state_contract_update;
DROP TRIGGER se_source_revisions_state_contract_insert;
DROP TRIGGER se_source_revisions_state_contract_update;
DROP INDEX se_source_revisions_stop_cycle_unique;
DROP INDEX lag_connector_inbox_due;

ALTER TABLE lag_connector_inbox RENAME TO lag_connector_inbox_legacy_0018;
ALTER TABLE se_sources RENAME TO se_sources_legacy_0018;
ALTER TABLE se_source_revisions RENAME TO se_source_revisions_legacy_0018;
ALTER TABLE se_content_objects RENAME TO se_content_objects_legacy_0018;

-- Per-revision Project resolution. Modern rows double-check the recorded
-- source Project against the canonical ConnectorTurn Project; rows missing
-- one modern reference use the present side plus any still-surviving
-- ConnectorInbox receipt as cross evidence. Terminal receipts may already be
-- purged, so absence of a receipt is not proof of anything by itself.
CREATE TABLE migration_0018_resolution (
  source_revision_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  turn_id TEXT,
  native_turn_id TEXT,
  evidence_state TEXT NOT NULL CHECK (evidence_state IN ('RESOLVED', 'CONFLICT', 'UNRESOLVED')),
  resolved_project_id TEXT,
  fragment_project_id TEXT
);

INSERT INTO migration_0018_resolution (
  source_revision_id, source_id, turn_id, native_turn_id,
  evidence_state, resolved_project_id
)
SELECT
  revision.source_revision_id,
  revision.source_id,
  revision.turn_id,
  CASE WHEN revision.turn_id IS NULL THEN NULL ELSE turn.native_turn_id END,
  CASE
    WHEN source.provenance_scope = 'SCOPED' AND turn.turn_id IS NOT NULL THEN
      CASE WHEN source.project_id = turn.project_id THEN 'RESOLVED' ELSE 'CONFLICT' END
    WHEN source.provenance_scope = 'SCOPED' THEN
      CASE
        WHEN inbox.project_count IS NULL OR inbox.project_count = 0 THEN 'RESOLVED'
        WHEN inbox.project_count = 1 AND inbox.project_id = source.project_id THEN 'RESOLVED'
        ELSE 'CONFLICT'
      END
    WHEN turn.turn_id IS NOT NULL THEN
      CASE
        WHEN inbox.project_count IS NULL OR inbox.project_count = 0 THEN 'RESOLVED'
        WHEN inbox.project_count = 1 AND inbox.project_id = turn.project_id THEN 'RESOLVED'
        ELSE 'CONFLICT'
      END
    ELSE
      CASE
        WHEN inbox.project_count = 1 THEN 'RESOLVED'
        WHEN inbox.project_count IS NULL OR inbox.project_count = 0 THEN 'UNRESOLVED'
        ELSE 'CONFLICT'
      END
  END,
  CASE
    WHEN source.provenance_scope = 'SCOPED' AND turn.turn_id IS NOT NULL THEN
      CASE WHEN source.project_id = turn.project_id THEN source.project_id ELSE NULL END
    WHEN source.provenance_scope = 'SCOPED' THEN
      CASE
        WHEN inbox.project_count IS NULL OR inbox.project_count = 0 THEN source.project_id
        WHEN inbox.project_count = 1 AND inbox.project_id = source.project_id THEN source.project_id
        ELSE NULL
      END
    WHEN turn.turn_id IS NOT NULL THEN
      CASE
        WHEN inbox.project_count IS NULL OR inbox.project_count = 0 THEN turn.project_id
        WHEN inbox.project_count = 1 AND inbox.project_id = turn.project_id THEN turn.project_id
        ELSE NULL
      END
    ELSE
      CASE WHEN inbox.project_count = 1 THEN inbox.project_id ELSE NULL END
  END
FROM se_source_revisions_legacy_0018 AS revision
JOIN se_sources_legacy_0018 AS source ON source.source_id = revision.source_id
LEFT JOIN lag_connector_turns AS turn ON turn.turn_id = revision.turn_id
LEFT JOIN (
  SELECT source_revision_id,
         COUNT(DISTINCT project_id) AS project_count,
         MIN(project_id) AS project_id
  FROM lag_connector_inbox_legacy_0018
  WHERE source_revision_id IS NOT NULL
  GROUP BY source_revision_id
) AS inbox ON inbox.source_revision_id = revision.source_revision_id;

-- Fragment assignment: revisions with unique evidence join that Project's
-- fragment; unevidenced revisions ride along only when their source resolved
-- to exactly one Project without any conflict; everything else forms an
-- unresolved fragment. A source with several Projects splits its lineage.
UPDATE migration_0018_resolution
SET fragment_project_id = CASE
  WHEN evidence_state = 'RESOLVED' THEN resolved_project_id
  WHEN evidence_state = 'CONFLICT' THEN NULL
  WHEN (
    SELECT COUNT(DISTINCT resolved.resolved_project_id)
    FROM migration_0018_resolution AS resolved
    WHERE resolved.source_id = migration_0018_resolution.source_id
      AND resolved.evidence_state = 'RESOLVED'
  ) = 1
  AND NOT EXISTS (
    SELECT 1 FROM migration_0018_resolution AS conflicted
    WHERE conflicted.source_id = migration_0018_resolution.source_id
      AND conflicted.evidence_state = 'CONFLICT'
  ) THEN (
    SELECT MIN(single.resolved_project_id)
    FROM migration_0018_resolution AS single
    WHERE single.source_id = migration_0018_resolution.source_id
      AND single.evidence_state = 'RESOLVED'
  )
  ELSE NULL
END;

CREATE TABLE migration_0018_fragments (
  source_id TEXT NOT NULL,
  fragment_project_key TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  fragment_project_id TEXT,
  turn_id TEXT,
  native_turn_id TEXT,
  new_source_id TEXT NOT NULL,
  keeps_identity INTEGER NOT NULL CHECK (keeps_identity IN (0, 1)),
  base_key TEXT,
  CHECK (
    (turn_id IS NULL AND native_turn_id IS NULL)
    OR (turn_id IS NOT NULL AND native_turn_id IS NOT NULL)
  ),
  PRIMARY KEY (source_id, fragment_project_key, conversation_key)
);

INSERT INTO migration_0018_fragments (
  source_id, fragment_project_key, conversation_key, fragment_project_id,
  turn_id, native_turn_id, new_source_id, keeps_identity
)
SELECT source_id,
       CASE WHEN fragment_project_id IS NULL THEN 'N' ELSE 'V' || hex(fragment_project_id) END,
       CASE WHEN turn_id IS NULL THEN 'N' ELSE 'V' || hex(turn_id) END,
       fragment_project_id,
       turn_id,
       native_turn_id,
       lower(hex(randomblob(16))),
       0
FROM migration_0018_resolution
GROUP BY source_id, fragment_project_id, turn_id, native_turn_id;

-- A source without revisions still migrates: a scoped source keeps its
-- recorded Project, an unscoped one has no evidence and stays unresolved. A
-- current v17 Source's recorded canonical turn wins. The released historical
-- v17 shape has null normalized turn fields, so it carries a turn only when
-- the surviving common source fields identify exactly one ConnectorTurn;
-- choosing among several would invent truth.
INSERT INTO migration_0018_fragments (
  source_id, fragment_project_key, conversation_key, fragment_project_id,
  turn_id, native_turn_id, new_source_id, keeps_identity
)
SELECT source.source_id,
       CASE WHEN source.project_id IS NULL THEN 'N' ELSE 'V' || hex(source.project_id) END,
       CASE WHEN candidate.turn_id IS NULL THEN 'N' ELSE 'V' || hex(candidate.turn_id) END,
       source.project_id,
       candidate.turn_id,
       candidate.native_turn_id,
       source.source_id,
       1
FROM se_sources_legacy_0018 AS source
LEFT JOIN (
  SELECT source.source_id,
         CASE
           WHEN MAX(source_turn.turn_id) IS NOT NULL THEN MAX(source_turn.turn_id)
           WHEN COUNT(turn.turn_id) = 1 THEN MIN(turn.turn_id)
         END AS turn_id,
         CASE
           WHEN MAX(source_turn.turn_id) IS NOT NULL THEN MAX(source_turn.native_turn_id)
           WHEN COUNT(turn.turn_id) = 1 THEN MIN(turn.native_turn_id)
         END AS native_turn_id
  FROM se_sources_legacy_0018 AS source
  LEFT JOIN lag_connector_turns AS source_turn ON source_turn.turn_id = source.turn_id
  LEFT JOIN lag_connector_turns AS turn
    ON turn.agent_registration_id = source.agent_registration_id
   AND turn.connector_installation_id = source.connector_installation_id
   AND turn.native_session_id = source.native_session_id
   AND turn.project_id IS source.project_id
  GROUP BY source.source_id
) AS candidate ON candidate.source_id = source.source_id
WHERE NOT EXISTS (
  SELECT 1 FROM migration_0018_resolution AS resolution
  WHERE resolution.source_id = source.source_id
);

-- The fragment holding the source's first revision keeps the historical
-- source_id and lineage key; every other fragment is a new split lineage.
UPDATE migration_0018_fragments
SET keeps_identity = 1, new_source_id = source_id
WHERE EXISTS (
  SELECT 1
  FROM migration_0018_resolution AS resolution
  JOIN se_source_revisions_legacy_0018 AS revision
    ON revision.source_revision_id = resolution.source_revision_id
  WHERE resolution.source_id = migration_0018_fragments.source_id
    AND resolution.fragment_project_id IS migration_0018_fragments.fragment_project_id
    AND resolution.turn_id IS migration_0018_fragments.turn_id
    AND resolution.native_turn_id IS migration_0018_fragments.native_turn_id
    AND revision.revision_seq = (
      SELECT MIN(peer.revision_seq)
      FROM se_source_revisions_legacy_0018 AS peer
      WHERE peer.source_id = migration_0018_fragments.source_id
    )
);

-- Conversation lineage keys keep the existing tuple semantics: turn-scoped
-- sources use the canonical six-part identity (so old turn-scoped
-- DeletionTombstones still recognize them), legacy sources use the
-- agent/native-session pair (so legacy Tombstones still recognize them).
UPDATE migration_0018_fragments
SET base_key = (
  SELECT CASE WHEN migration_0018_fragments.turn_id IS NOT NULL THEN
           migration_0018_fragments.turn_id || char(0) || source.agent_registration_id || char(0)
           || source.connector_installation_id || char(0) || source.native_session_id
           || char(0) || migration_0018_fragments.native_turn_id || char(0) || source.project_id
         ELSE
           source.agent_registration_id || char(0) || source.native_session_id
         END
  FROM se_sources_legacy_0018 AS source
  WHERE source.source_id = migration_0018_fragments.source_id
);

CREATE TABLE se_sources (
  source_id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('AGENT_CONVERSATION', 'MANUAL_FILE')),
  source_key TEXT NOT NULL,
  project_id TEXT REFERENCES uc_projects (project_id),
  project_status TEXT NOT NULL CHECK (
    project_status IN ('RESOLVED', 'LEGACY_PROJECT_UNRESOLVED')
  ),
  source_generation INTEGER NOT NULL CHECK (source_generation >= 1),
  created_at_ms INTEGER NOT NULL,
  CHECK (
    (project_status = 'RESOLVED' AND project_id IS NOT NULL)
    OR (project_status = 'LEGACY_PROJECT_UNRESOLVED' AND project_id IS NULL)
  ),
  UNIQUE (source_kind, source_key, source_generation)
);

INSERT INTO se_sources (
  source_id, source_kind, source_key, project_id, project_status,
  source_generation, created_at_ms
)
SELECT
  fragment.new_source_id,
  'AGENT_CONVERSATION',
  CASE WHEN fragment.keeps_identity = 1 OR fragment.turn_id IS NOT NULL THEN fragment.base_key
       ELSE fragment.base_key || char(0) || 'project' || char(0)
            || COALESCE(fragment.fragment_project_id, 'unresolved')
  END,
  fragment.fragment_project_id,
  CASE WHEN fragment.fragment_project_id IS NULL
       THEN 'LEGACY_PROJECT_UNRESOLVED' ELSE 'RESOLVED' END,
  source.source_generation,
  source.created_at_ms
FROM migration_0018_fragments AS fragment
JOIN se_sources_legacy_0018 AS source ON source.source_id = fragment.source_id;

CREATE TABLE se_conversation_sources (
  source_id TEXT PRIMARY KEY REFERENCES se_sources (source_id),
  turn_id TEXT REFERENCES lag_connector_turns (turn_id),
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT,
  created_at_ms INTEGER NOT NULL,
  CHECK (
    (turn_id IS NOT NULL AND native_turn_id IS NOT NULL)
    OR (turn_id IS NULL AND native_turn_id IS NULL)
  )
);

INSERT INTO se_conversation_sources (
  source_id, turn_id, agent_registration_id, connector_installation_id,
  native_session_id, native_turn_id, created_at_ms
)
SELECT
  fragment.new_source_id,
  fragment.turn_id,
  source.agent_registration_id,
  source.connector_installation_id,
  source.native_session_id,
  fragment.native_turn_id,
  source.created_at_ms
FROM migration_0018_fragments AS fragment
JOIN se_sources_legacy_0018 AS source ON source.source_id = fragment.source_id;

CREATE TABLE se_content_objects (
  content_id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms)
SELECT content_id, sha256, payload, created_at_ms FROM se_content_objects_legacy_0018;

CREATE TABLE se_source_revisions (
  source_revision_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  parent_source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  revision_seq INTEGER NOT NULL CHECK (revision_seq >= 1),
  project_id TEXT REFERENCES uc_projects (project_id),
  revision_kind TEXT NOT NULL CHECK (
    revision_kind IN ('USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED')
  ),
  completeness TEXT NOT NULL CHECK (completeness IN ('COMPLETE')),
  turn_id TEXT REFERENCES lag_connector_turns (turn_id),
  event_identity_key TEXT NOT NULL UNIQUE,
  acceptance_seq INTEGER NOT NULL CHECK (acceptance_seq >= 1),
  native_turn_id TEXT NOT NULL,
  stop_cycle INTEGER,
  stop_hook_active INTEGER CHECK (stop_hook_active IN (0, 1)),
  content_id TEXT NOT NULL REFERENCES se_content_objects (content_id),
  agent_session_generation INTEGER,
  permission_generation INTEGER,
  deletion_generation_observed INTEGER,
  occurred_at_ms INTEGER,
  captured_at_ms INTEGER,
  received_at_ms INTEGER NOT NULL,
  committed_at_ms INTEGER NOT NULL,
  UNIQUE (source_id, revision_seq)
);

INSERT INTO se_source_revisions (
  source_revision_id, source_id, parent_source_revision_id, revision_seq,
  project_id, revision_kind, completeness, turn_id, event_identity_key,
  acceptance_seq, native_turn_id, stop_cycle, stop_hook_active, content_id,
  agent_session_generation, permission_generation, deletion_generation_observed,
  occurred_at_ms, captured_at_ms, received_at_ms, committed_at_ms
)
SELECT
  revision.source_revision_id,
  fragment.new_source_id,
  NULL,
  revision.revision_seq,
  fragment.fragment_project_id,
  revision.event_kind,
  'COMPLETE',
  revision.turn_id,
  revision.event_identity_key,
  revision.acceptance_seq,
  revision.native_turn_id,
  revision.stop_cycle,
  revision.stop_hook_active,
  revision.content_id,
  revision.agent_session_generation,
  revision.permission_generation,
  revision.deletion_generation_observed,
  revision.occurred_at_ms,
  revision.captured_at_ms,
  revision.received_at_ms,
  revision.committed_at_ms
FROM se_source_revisions_legacy_0018 AS revision
JOIN migration_0018_resolution AS resolution
  ON resolution.source_revision_id = revision.source_revision_id
JOIN migration_0018_fragments AS fragment
  ON fragment.source_id = revision.source_id
 AND fragment.fragment_project_id IS resolution.fragment_project_id
 AND fragment.turn_id IS resolution.turn_id
 AND fragment.native_turn_id IS resolution.native_turn_id;

-- Chain every revision to its predecessor inside the migrated lineage.
UPDATE se_source_revisions
SET parent_source_revision_id = (
  SELECT parent.source_revision_id
  FROM se_source_revisions AS parent
  WHERE parent.source_id = se_source_revisions.source_id
    AND parent.revision_seq = (
      SELECT MAX(peer.revision_seq)
      FROM se_source_revisions AS peer
      WHERE peer.source_id = se_source_revisions.source_id
        AND peer.revision_seq < se_source_revisions.revision_seq
    )
)
WHERE revision_seq > 1;

CREATE TABLE se_evidence (
  evidence_id TEXT PRIMARY KEY,
  source_revision_id TEXT NOT NULL REFERENCES se_source_revisions (source_revision_id),
  role TEXT NOT NULL CHECK (
    role IN ('USER', 'AGENT_GENERATED', 'DOCUMENT', 'VERIFIED_OBSERVATION')
  ),
  fragment_ordinal INTEGER NOT NULL CHECK (fragment_ordinal >= 1),
  project_id TEXT REFERENCES uc_projects (project_id),
  agent_registration_id TEXT REFERENCES uc_agent_registrations (agent_registration_id),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (source_revision_id, fragment_ordinal)
);

-- One Evidence per committed revision. An assistant Stop is AGENT_GENERATED
-- and never becomes a user statement.
INSERT INTO se_evidence (
  evidence_id, source_revision_id, role, fragment_ordinal, project_id,
  agent_registration_id, created_at_ms
)
SELECT
  lower(hex(randomblob(16))),
  revision.source_revision_id,
  CASE WHEN revision.revision_kind = 'USER_PROMPT_SUBMITTED'
       THEN 'USER' ELSE 'AGENT_GENERATED' END,
  1,
  revision.project_id,
  conversation.agent_registration_id,
  revision.committed_at_ms
FROM se_source_revisions AS revision
JOIN se_conversation_sources AS conversation
  ON conversation.source_id = revision.source_id;

CREATE TABLE se_evidence_spans (
  evidence_span_id TEXT PRIMARY KEY,
  evidence_id TEXT NOT NULL REFERENCES se_evidence (evidence_id),
  start_utf8_byte INTEGER NOT NULL CHECK (start_utf8_byte >= 0),
  end_utf8_byte INTEGER NOT NULL CHECK (end_utf8_byte >= 0),
  quote_sha256 TEXT NOT NULL,
  line_start INTEGER CHECK (line_start >= 1),
  line_end INTEGER CHECK (line_end >= 1),
  created_at_ms INTEGER NOT NULL,
  CHECK (end_utf8_byte >= start_utf8_byte)
);

-- The canonical span covers the full body as a half-open UTF-8 byte range.
-- A full-body quote hashes exactly to the content object's digest; counting
-- the payload CAST AS BLOB yields UTF-8 bytes, not UTF-16 code units.
INSERT INTO se_evidence_spans (
  evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256,
  line_start, line_end, created_at_ms
)
SELECT
  lower(hex(randomblob(16))),
  evidence.evidence_id,
  0,
  length(CAST(content.payload AS BLOB)),
  content.sha256,
  NULL,
  NULL,
  evidence.created_at_ms
FROM se_evidence AS evidence
JOIN se_source_revisions AS revision
  ON revision.source_revision_id = evidence.source_revision_id
JOIN se_content_objects AS content ON content.content_id = revision.content_id;

CREATE TABLE se_source_aliases (
  alias_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES se_sources (source_id),
  alias_key TEXT NOT NULL,
  legacy_source_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (alias_key, source_id)
);

-- Split lineages keep the pre-split identity reachable through an alias;
-- the fragment that kept the historical source_id needs none.
INSERT INTO se_source_aliases (alias_id, source_id, alias_key, legacy_source_id, created_at_ms)
SELECT
  lower(hex(randomblob(16))),
  fragment.new_source_id,
  fragment.base_key,
  source.source_id,
  source.created_at_ms
FROM migration_0018_fragments AS fragment
JOIN se_sources_legacy_0018 AS source ON source.source_id = fragment.source_id
WHERE fragment.keeps_identity = 0;

-- The durable acceptance buffer is rebuilt with its REFERENCES clause bound
-- to the generalized revision table; every row, acceptance sequence and
-- identity is carried over unchanged.
CREATE TABLE lag_connector_inbox (
  acceptance_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id TEXT NOT NULL UNIQUE,
  identity_key TEXT NOT NULL UNIQUE,
  turn_id TEXT REFERENCES lag_connector_turns (turn_id),
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  agent_session_generation INTEGER NOT NULL,
  project_id TEXT NOT NULL REFERENCES uc_projects (project_id),
  project_resolution TEXT NOT NULL CHECK (project_resolution IN ('EXACT', 'AUTHORIZED_DEFAULT', 'LEGACY_UNSCOPED')),
  event_kind TEXT NOT NULL CHECK (event_kind IN ('USER_PROMPT_SUBMITTED', 'ASSISTANT_STOP_OBSERVED')),
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  stop_cycle INTEGER,
  stop_hook_active INTEGER CHECK (stop_hook_active IN (0, 1)),
  bridge_request_id TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'committed', 'discarded', 'failed')),
  source_revision_id TEXT REFERENCES se_source_revisions (source_revision_id),
  source_generation INTEGER,
  permission_generation INTEGER NOT NULL,
  deletion_generation_observed INTEGER NOT NULL,
  occurred_at_ms INTEGER,
  captured_at_ms INTEGER NOT NULL,
  received_at_ms INTEGER NOT NULL,
  processed_at_ms INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at_ms INTEGER,
  last_error_code TEXT
);

INSERT INTO lag_connector_inbox (
  acceptance_seq, inbox_id, identity_key, turn_id, agent_registration_id,
  connector_installation_id, agent_session_generation, project_id,
  project_resolution, event_kind, native_session_id, native_turn_id,
  stop_cycle, stop_hook_active, bridge_request_id, payload_sha256, payload,
  status, source_revision_id, source_generation, permission_generation,
  deletion_generation_observed, occurred_at_ms, captured_at_ms, received_at_ms,
  processed_at_ms, retry_count, next_retry_at_ms, last_error_code
)
SELECT
  acceptance_seq, inbox_id, identity_key, turn_id, agent_registration_id,
  connector_installation_id, agent_session_generation, project_id,
  project_resolution, event_kind, native_session_id, native_turn_id,
  stop_cycle, stop_hook_active, bridge_request_id, payload_sha256, payload,
  status, source_revision_id, source_generation, permission_generation,
  deletion_generation_observed, occurred_at_ms, captured_at_ms, received_at_ms,
  processed_at_ms, retry_count, next_retry_at_ms, last_error_code
FROM lag_connector_inbox_legacy_0018;

CREATE INDEX lag_connector_inbox_due
  ON lag_connector_inbox (status, next_retry_at_ms, acceptance_seq)
  WHERE status = 'accepted';

CREATE UNIQUE INDEX se_source_revisions_stop_cycle_unique
  ON se_source_revisions (source_id, stop_cycle)
  WHERE revision_kind = 'ASSISTANT_STOP_OBSERVED';

-- Owner-boundary state contracts for the rebuilt tables. A revision's
-- Project must be its source's Project (both NULL when unresolved).
CREATE TRIGGER se_source_revisions_state_contract_insert
BEFORE INSERT ON se_source_revisions
WHEN COALESCE((
  (
    (NEW.revision_kind = 'USER_PROMPT_SUBMITTED'
      AND NEW.stop_cycle IS NULL AND NEW.stop_hook_active IS NULL)
    OR
    (NEW.revision_kind = 'ASSISTANT_STOP_OBSERVED'
      AND NEW.stop_cycle >= 1 AND NEW.stop_hook_active IN (0, 1))
  )
  AND EXISTS (
    SELECT 1 FROM se_sources AS source
    WHERE source.source_id = NEW.source_id
      AND source.project_id IS NEW.project_id
  )
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid SourceRevision event state');
END;

CREATE TRIGGER se_source_revisions_state_contract_update
BEFORE UPDATE OF revision_kind, stop_cycle, stop_hook_active, source_id, project_id
ON se_source_revisions
WHEN COALESCE((
  (
    (NEW.revision_kind = 'USER_PROMPT_SUBMITTED'
      AND NEW.stop_cycle IS NULL AND NEW.stop_hook_active IS NULL)
    OR
    (NEW.revision_kind = 'ASSISTANT_STOP_OBSERVED'
      AND NEW.stop_cycle >= 1 AND NEW.stop_hook_active IN (0, 1))
  )
  AND EXISTS (
    SELECT 1 FROM se_sources AS source
    WHERE source.source_id = NEW.source_id
      AND source.project_id IS NEW.project_id
  )
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid SourceRevision event state');
END;

-- Evidence role must agree with its revision kind and Project.
CREATE TRIGGER se_evidence_state_contract_insert
BEFORE INSERT ON se_evidence
WHEN NOT EXISTS (
  SELECT 1 FROM se_source_revisions AS revision
  WHERE revision.source_revision_id = NEW.source_revision_id
    AND revision.project_id IS NEW.project_id
    AND (
      (NEW.role = 'USER' AND revision.revision_kind = 'USER_PROMPT_SUBMITTED')
      OR (NEW.role = 'AGENT_GENERATED' AND revision.revision_kind = 'ASSISTANT_STOP_OBSERVED')
    )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid Evidence state');
END;

CREATE TRIGGER se_evidence_state_contract_update
BEFORE UPDATE OF source_revision_id, role, project_id ON se_evidence
WHEN NOT EXISTS (
  SELECT 1 FROM se_source_revisions AS revision
  WHERE revision.source_revision_id = NEW.source_revision_id
    AND revision.project_id IS NEW.project_id
    AND (
      (NEW.role = 'USER' AND revision.revision_kind = 'USER_PROMPT_SUBMITTED')
      OR (NEW.role = 'AGENT_GENERATED' AND revision.revision_kind = 'ASSISTANT_STOP_OBSERVED')
    )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid Evidence state');
END;

-- ConnectorInbox state contracts, rewritten against the generalized
-- SourceEvidence tables (revision_kind carries the committed event kind).
CREATE TRIGGER lag_connector_inbox_state_contract_insert
BEFORE INSERT ON lag_connector_inbox
WHEN COALESCE((
  (
    (NEW.event_kind = 'USER_PROMPT_SUBMITTED'
      AND NEW.stop_cycle IS NULL AND NEW.stop_hook_active IS NULL)
    OR
    (NEW.event_kind = 'ASSISTANT_STOP_OBSERVED'
      AND NEW.stop_cycle >= 1 AND NEW.stop_hook_active IN (0, 1))
  )
  AND (
    (NEW.project_resolution = 'LEGACY_UNSCOPED'
      AND NEW.turn_id IS NULL AND NEW.status != 'accepted')
    OR (
      NEW.identity_key =
        'codex' || char(0) || NEW.connector_installation_id || char(0)
        || NEW.native_session_id || char(0) || NEW.native_turn_id || char(0)
        || NEW.event_kind
        || CASE WHEN NEW.event_kind = 'ASSISTANT_STOP_OBSERVED'
             THEN char(0) || NEW.bridge_request_id ELSE '' END
      AND EXISTS (
        SELECT 1 FROM lag_connector_turns AS turn
        WHERE turn.turn_id = NEW.turn_id
          AND turn.agent_registration_id = NEW.agent_registration_id
          AND turn.connector_installation_id = NEW.connector_installation_id
          AND turn.native_session_id = NEW.native_session_id
          AND turn.native_turn_id = NEW.native_turn_id
          AND turn.agent_session_generation = NEW.agent_session_generation
          AND turn.project_id = NEW.project_id
          AND turn.project_resolution = NEW.project_resolution
          AND turn.capture_permission_generation = NEW.permission_generation
          AND turn.deletion_generation_observed = NEW.deletion_generation_observed
          AND (NEW.stop_cycle IS NULL OR turn.last_stop_cycle >= NEW.stop_cycle)
      )
    )
  )
  AND (
    (NEW.status = 'accepted' AND NEW.payload IS NOT NULL AND NEW.turn_id IS NOT NULL
      AND NEW.processed_at_ms IS NULL AND NEW.next_retry_at_ms IS NOT NULL
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL)
    OR
    (NEW.status = 'committed' AND NEW.payload IS NULL
      AND NEW.processed_at_ms IS NOT NULL AND NEW.next_retry_at_ms IS NULL
      AND NEW.last_error_code IS NULL
      AND (
        NEW.project_resolution = 'LEGACY_UNSCOPED'
        OR (NEW.source_revision_id IS NULL AND EXISTS (
          SELECT 1 FROM lag_connector_turns AS turn
          WHERE turn.turn_id = NEW.turn_id AND turn.state = 'DELETED'
        ))
        OR (NEW.source_revision_id IS NOT NULL AND NEW.source_generation IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM se_source_revisions AS revision
            JOIN se_sources AS source ON source.source_id = revision.source_id
            JOIN se_content_objects AS content ON content.content_id = revision.content_id
            WHERE revision.source_revision_id = NEW.source_revision_id
              AND revision.turn_id = NEW.turn_id
              AND revision.event_identity_key = NEW.identity_key
              AND revision.acceptance_seq = NEW.acceptance_seq
              AND revision.revision_kind = NEW.event_kind
              AND revision.native_turn_id = NEW.native_turn_id
              AND revision.stop_cycle IS NEW.stop_cycle
              AND revision.stop_hook_active IS NEW.stop_hook_active
              AND revision.agent_session_generation = NEW.agent_session_generation
              AND revision.permission_generation = NEW.permission_generation
              AND revision.deletion_generation_observed = NEW.deletion_generation_observed
              AND revision.occurred_at_ms IS NEW.occurred_at_ms
              AND revision.captured_at_ms = NEW.captured_at_ms
              AND revision.received_at_ms = NEW.received_at_ms
              AND source.source_generation = NEW.source_generation
              AND content.sha256 = NEW.payload_sha256
          ))
      ))
    OR
    (NEW.status IN ('discarded', 'failed') AND NEW.payload IS NULL
      AND NEW.processed_at_ms IS NOT NULL AND NEW.next_retry_at_ms IS NULL
      AND NEW.last_error_code IS NOT NULL
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL)
  )
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid ConnectorInbox event state');
END;

CREATE TRIGGER lag_connector_inbox_state_contract_update
BEFORE UPDATE OF acceptance_seq, identity_key, turn_id, agent_registration_id,
                 connector_installation_id, agent_session_generation, project_id,
                 project_resolution, event_kind, native_session_id, native_turn_id,
                 stop_cycle, stop_hook_active, bridge_request_id, payload_sha256,
                 payload, status, source_revision_id, source_generation,
                 permission_generation, deletion_generation_observed,
                 occurred_at_ms, captured_at_ms, received_at_ms, processed_at_ms,
                 next_retry_at_ms, last_error_code
ON lag_connector_inbox
WHEN COALESCE((
  (
    (NEW.event_kind = 'USER_PROMPT_SUBMITTED'
      AND NEW.stop_cycle IS NULL AND NEW.stop_hook_active IS NULL)
    OR
    (NEW.event_kind = 'ASSISTANT_STOP_OBSERVED'
      AND NEW.stop_cycle >= 1 AND NEW.stop_hook_active IN (0, 1))
  )
  AND (
    (NEW.project_resolution = 'LEGACY_UNSCOPED'
      AND NEW.turn_id IS NULL AND NEW.status != 'accepted')
    OR (
      NEW.identity_key =
        'codex' || char(0) || NEW.connector_installation_id || char(0)
        || NEW.native_session_id || char(0) || NEW.native_turn_id || char(0)
        || NEW.event_kind
        || CASE WHEN NEW.event_kind = 'ASSISTANT_STOP_OBSERVED'
             THEN char(0) || NEW.bridge_request_id ELSE '' END
      AND EXISTS (
        SELECT 1 FROM lag_connector_turns AS turn
        WHERE turn.turn_id = NEW.turn_id
          AND turn.agent_registration_id = NEW.agent_registration_id
          AND turn.connector_installation_id = NEW.connector_installation_id
          AND turn.native_session_id = NEW.native_session_id
          AND turn.native_turn_id = NEW.native_turn_id
          AND turn.agent_session_generation = NEW.agent_session_generation
          AND turn.project_id = NEW.project_id
          AND turn.project_resolution = NEW.project_resolution
          AND turn.capture_permission_generation = NEW.permission_generation
          AND turn.deletion_generation_observed = NEW.deletion_generation_observed
          AND (NEW.stop_cycle IS NULL OR turn.last_stop_cycle >= NEW.stop_cycle)
      )
    )
  )
  AND (
    (NEW.status = 'accepted' AND NEW.payload IS NOT NULL AND NEW.turn_id IS NOT NULL
      AND NEW.processed_at_ms IS NULL AND NEW.next_retry_at_ms IS NOT NULL
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL)
    OR
    (NEW.status = 'committed' AND NEW.payload IS NULL
      AND NEW.processed_at_ms IS NOT NULL AND NEW.next_retry_at_ms IS NULL
      AND NEW.last_error_code IS NULL
      AND (
        NEW.project_resolution = 'LEGACY_UNSCOPED'
        OR (NEW.source_revision_id IS NULL AND EXISTS (
          SELECT 1 FROM lag_connector_turns AS turn
          WHERE turn.turn_id = NEW.turn_id AND turn.state = 'DELETED'
        ))
        OR (NEW.source_revision_id IS NOT NULL AND NEW.source_generation IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM se_source_revisions AS revision
            JOIN se_sources AS source ON source.source_id = revision.source_id
            JOIN se_content_objects AS content ON content.content_id = revision.content_id
            WHERE revision.source_revision_id = NEW.source_revision_id
              AND revision.turn_id = NEW.turn_id
              AND revision.event_identity_key = NEW.identity_key
              AND revision.acceptance_seq = NEW.acceptance_seq
              AND revision.revision_kind = NEW.event_kind
              AND revision.native_turn_id = NEW.native_turn_id
              AND revision.stop_cycle IS NEW.stop_cycle
              AND revision.stop_hook_active IS NEW.stop_hook_active
              AND revision.agent_session_generation = NEW.agent_session_generation
              AND revision.permission_generation = NEW.permission_generation
              AND revision.deletion_generation_observed = NEW.deletion_generation_observed
              AND revision.occurred_at_ms IS NEW.occurred_at_ms
              AND revision.captured_at_ms = NEW.captured_at_ms
              AND revision.received_at_ms = NEW.received_at_ms
              AND source.source_generation = NEW.source_generation
              AND content.sha256 = NEW.payload_sha256
          ))
      ))
    OR
    (NEW.status IN ('discarded', 'failed') AND NEW.payload IS NULL
      AND NEW.processed_at_ms IS NOT NULL AND NEW.next_retry_at_ms IS NULL
      AND NEW.last_error_code IS NOT NULL
      AND NEW.source_revision_id IS NULL AND NEW.source_generation IS NULL)
  )
), 0) = 0
BEGIN
  SELECT RAISE(ABORT, 'invalid ConnectorInbox event state');
END;

-- Validate every migrated row through the recreated triggers now, not only
-- on its next application write.
UPDATE lag_connector_inbox SET identity_key = identity_key;
UPDATE se_source_revisions SET revision_kind = revision_kind;
UPDATE se_evidence SET role = role;

-- The migration must leave the database referentially intact.
CREATE TABLE migration_0018_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0018_integrity_guard (valid)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check) THEN 1 ELSE 0 END;

DROP TABLE migration_0018_integrity_guard;

DROP TABLE migration_0018_resolution;
DROP TABLE migration_0018_fragments;
DROP TABLE lag_connector_inbox_legacy_0018;
DROP TABLE se_source_revisions_legacy_0018;
DROP TABLE se_sources_legacy_0018;
DROP TABLE se_content_objects_legacy_0018;
