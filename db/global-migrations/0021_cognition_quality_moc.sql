-- P2-03D: quality findings remain versioned Cognition owner facts. Support
-- NeedsAttention, Workshop, Hive and MOC are rebuildable projections only.

CREATE TABLE cg_quality_finding_versions (
  finding_key TEXT NOT NULL,
  finding_version INTEGER NOT NULL CHECK (finding_version >= 1),
  finding_kind TEXT NOT NULL CHECK (finding_kind IN (
    'COVERAGE_GAP',
    'STALE_OPEN_TAIL',
    'UNRESOLVED_CONFLICT',
    'SOURCE_REVISION_DRIFT',
    'EVIDENCE_DEGRADATION',
    'TEMPORAL_REVIEW',
    'CONSOLIDATION_FAILURE'
  )),
  object_kind TEXT NOT NULL CHECK (object_kind IN (
    'COVERAGE_SEGMENT', 'RELATION', 'COGNITION_REVISION', 'COGNITION_OPERATION'
  )),
  object_id TEXT NOT NULL,
  cognition_ids_json TEXT NOT NULL CHECK (
    json_valid(cognition_ids_json)
    AND json_type(cognition_ids_json) = 'array'
    AND json_array_length(cognition_ids_json) <= 8
  ),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'RESOLVED')),
  active_from_ms INTEGER NOT NULL CHECK (active_from_ms >= 0),
  condition_digest TEXT NOT NULL CHECK (
    length(condition_digest) = 64 AND condition_digest NOT GLOB '*[^0-9a-f]*'
  ),
  detail_json TEXT NOT NULL CHECK (
    json_valid(detail_json) AND json_type(detail_json) = 'object'
    AND length(CAST(detail_json AS BLOB)) <= 4096
  ),
  evaluated_at_ms INTEGER NOT NULL CHECK (evaluated_at_ms >= 0),
  PRIMARY KEY (finding_key, finding_version),
  UNIQUE (finding_kind, object_kind, object_id, finding_version)
);
CREATE INDEX cg_quality_finding_versions_current
  ON cg_quality_finding_versions (finding_key, finding_version DESC);
CREATE INDEX cg_quality_finding_versions_object
  ON cg_quality_finding_versions (object_kind, object_id, finding_version DESC);
CREATE TABLE cg_quality_finding_cognitions (
  finding_key TEXT NOT NULL,
  finding_version INTEGER NOT NULL,
  cognition_id TEXT NOT NULL,
  PRIMARY KEY (finding_key, finding_version, cognition_id),
  FOREIGN KEY (finding_key, finding_version)
    REFERENCES cg_quality_finding_versions (finding_key, finding_version)
);
CREATE INDEX cg_quality_finding_cognitions_lookup
  ON cg_quality_finding_cognitions (cognition_id, finding_key, finding_version);
CREATE TABLE cg_quality_finding_heads (
  finding_key TEXT PRIMARY KEY,
  finding_version INTEGER NOT NULL CHECK (finding_version >= 1),
  FOREIGN KEY (finding_key, finding_version)
    REFERENCES cg_quality_finding_versions (finding_key, finding_version)
);
CREATE INDEX cg_quality_finding_heads_current
  ON cg_quality_finding_heads (finding_key, finding_version);
CREATE TABLE cg_quality_current_finding_cognitions (
  cognition_id TEXT NOT NULL,
  finding_key TEXT NOT NULL,
  finding_version INTEGER NOT NULL CHECK (finding_version >= 1),
  finding_kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'RESOLVED')),
  active_from_ms INTEGER NOT NULL CHECK (active_from_ms >= 0),
  PRIMARY KEY (cognition_id, finding_key),
  FOREIGN KEY (finding_key, finding_version)
    REFERENCES cg_quality_finding_versions (finding_key, finding_version)
);
CREATE INDEX cg_quality_current_finding_cognitions_lookup
  ON cg_quality_current_finding_cognitions (cognition_id, finding_key, finding_version);
CREATE INDEX cg_quality_current_finding_cognitions_finding
  ON cg_quality_current_finding_cognitions (finding_key);
CREATE TRIGGER cg_quality_current_finding_cognitions_validate
BEFORE INSERT ON cg_quality_current_finding_cognitions
WHEN NOT EXISTS (
  SELECT 1 FROM cg_quality_finding_versions AS finding
  WHERE finding.finding_key = NEW.finding_key
    AND finding.finding_version = NEW.finding_version
    AND finding.finding_kind = NEW.finding_kind
    AND finding.status = NEW.status
    AND finding.active_from_ms = NEW.active_from_ms
    AND EXISTS (
      SELECT 1 FROM cg_quality_finding_cognitions AS membership
      WHERE membership.finding_key = NEW.finding_key
        AND membership.finding_version = NEW.finding_version
        AND membership.cognition_id = NEW.cognition_id
    )
)
BEGIN
  SELECT RAISE(ABORT, 'current quality membership does not match its immutable finding');
END;
CREATE TRIGGER cg_quality_current_finding_cognitions_no_update
BEFORE UPDATE ON cg_quality_current_finding_cognitions
BEGIN
  SELECT RAISE(ABORT, 'current quality membership must advance by replacement');
END;
CREATE TABLE cg_quality_cognition_summary (
  cognition_id TEXT PRIMARY KEY,
  open_finding_count INTEGER NOT NULL CHECK (open_finding_count >= 1),
  first_active_from_ms INTEGER NOT NULL CHECK (first_active_from_ms >= 0),
  first_temporal_review_at_ms INTEGER CHECK (first_temporal_review_at_ms >= 0)
);
CREATE TRIGGER cg_quality_cognition_summary_validate
BEFORE INSERT ON cg_quality_cognition_summary
WHEN NOT EXISTS (
  SELECT 1 FROM (
    SELECT COUNT(*) AS open_finding_count,
           MIN(active_from_ms) AS first_active_from_ms,
           MIN(CASE WHEN finding_kind='TEMPORAL_REVIEW' THEN active_from_ms END)
             AS first_temporal_review_at_ms
    FROM cg_quality_current_finding_cognitions
    WHERE cognition_id=NEW.cognition_id AND status='OPEN'
  ) AS expected
  WHERE expected.open_finding_count=NEW.open_finding_count
    AND expected.first_active_from_ms=NEW.first_active_from_ms
    AND expected.first_temporal_review_at_ms IS NEW.first_temporal_review_at_ms
)
BEGIN
  SELECT RAISE(ABORT, 'quality cognition summary does not match current memberships');
END;
CREATE TRIGGER cg_quality_cognition_summary_no_update
BEFORE UPDATE ON cg_quality_cognition_summary
BEGIN
  SELECT RAISE(ABORT, 'quality cognition summary must advance by replacement');
END;
CREATE TRIGGER cg_quality_finding_versions_immutable
BEFORE UPDATE ON cg_quality_finding_versions
BEGIN
  SELECT RAISE(ABORT, 'quality finding versions are immutable');
END;
CREATE TRIGGER cg_quality_finding_versions_no_delete
BEFORE DELETE ON cg_quality_finding_versions
BEGIN
  SELECT RAISE(ABORT, 'quality finding versions are immutable');
END;
CREATE TRIGGER cg_quality_finding_cognitions_immutable
BEFORE UPDATE ON cg_quality_finding_cognitions
BEGIN
  SELECT RAISE(ABORT, 'quality finding cognition membership is immutable');
END;
CREATE TRIGGER cg_quality_finding_cognitions_no_delete
BEFORE DELETE ON cg_quality_finding_cognitions
BEGIN
  SELECT RAISE(ABORT, 'quality finding cognition membership is immutable');
END;

-- One owner-local maintenance cursor, not a generic job queue or finding truth.
CREATE TABLE cg_quality_evaluation_state (
  state_id INTEGER PRIMARY KEY CHECK (state_id = 1),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'PROCESSING')),
  due_at_ms INTEGER NOT NULL CHECK (due_at_ms >= 0),
  claim_token TEXT,
  lease_until_ms INTEGER,
  last_evaluated_at_ms INTEGER,
  last_error_code TEXT,
  sweep_token TEXT,
  sweep_stage TEXT NOT NULL CHECK (sweep_stage IN (
    'IDLE', 'COVERAGE_GAP', 'STALE_OPEN_TAIL', 'UNRESOLVED_CONFLICT',
    'REVISION_HEALTH', 'TEMPORAL_REVIEW', 'CONSOLIDATION_FAILURE', 'RESOLVE'
  )),
  scan_after_key TEXT,
  sweep_cognition_watermark INTEGER,
  sweep_source_watermark INTEGER,
  last_cognition_watermark INTEGER,
  last_source_watermark INTEGER,
  CHECK ((status = 'PROCESSING') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL)),
  CHECK ((sweep_stage = 'IDLE') = (
    sweep_token IS NULL AND scan_after_key IS NULL
    AND sweep_cognition_watermark IS NULL AND sweep_source_watermark IS NULL
  ))
);
INSERT INTO cg_quality_evaluation_state (
  state_id, status, due_at_ms, claim_token, lease_until_ms,
  last_evaluated_at_ms, last_error_code, sweep_token, sweep_stage,
  scan_after_key, sweep_cognition_watermark, sweep_source_watermark,
  last_cognition_watermark, last_source_watermark
) VALUES (
  1, 'PENDING', 0, NULL, NULL, NULL, NULL, NULL, 'IDLE', NULL, NULL, NULL, NULL, NULL
);
CREATE TABLE cg_quality_evaluation_seen (
  finding_key TEXT PRIMARY KEY,
  sweep_token TEXT NOT NULL
);

ALTER TABLE app_needs_attention
  ADD COLUMN active_from_ms INTEGER NOT NULL DEFAULT 0 CHECK (active_from_ms >= 0);
ALTER TABLE app_needs_attention ADD COLUMN quality_finding_version INTEGER
  CHECK (quality_finding_version IS NULL OR quality_finding_version >= 1);
CREATE INDEX app_needs_attention_page
  ON app_needs_attention (state, updated_at_ms DESC, issue_id DESC);
CREATE INDEX app_needs_attention_eligibility
  ON app_needs_attention (state, active_from_ms);
CREATE TABLE app_needs_attention_generation (
  generation_id INTEGER PRIMARY KEY CHECK (generation_id = 1),
  generation INTEGER NOT NULL CHECK (generation >= 0)
);
INSERT INTO app_needs_attention_generation VALUES (1, 0);
CREATE TRIGGER app_needs_attention_generation_insert
AFTER INSERT ON app_needs_attention
BEGIN
  UPDATE app_needs_attention_generation SET generation = generation + 1
  WHERE generation_id = 1;
END;
CREATE TRIGGER app_needs_attention_generation_update
AFTER UPDATE ON app_needs_attention
BEGIN
  UPDATE app_needs_attention_generation SET generation = generation + 1
  WHERE generation_id = 1;
END;
CREATE TRIGGER app_needs_attention_generation_delete
AFTER DELETE ON app_needs_attention
BEGIN
  UPDATE app_needs_attention_generation SET generation = generation + 1
  WHERE generation_id = 1;
END;
CREATE TRIGGER app_needs_attention_quality_version_insert
BEFORE INSERT ON app_needs_attention
WHEN (NEW.code = 'COGNITION_QUALITY_FINDING') <> (NEW.quality_finding_version IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'quality attention must reference an exact finding version');
END;
CREATE TRIGGER app_needs_attention_quality_version_update
BEFORE UPDATE OF code, quality_finding_version ON app_needs_attention
WHEN (NEW.code = 'COGNITION_QUALITY_FINDING') <> (NEW.quality_finding_version IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'quality attention must reference an exact finding version');
END;

CREATE INDEX cg_quality_relations_unresolved_conflict
  ON cg_relations (relation_id)
  WHERE lifecycle_state = 'ACTIVE' AND relation_type = 'CONTRADICTS';
CREATE INDEX cg_quality_revisions_temporal_review
  ON cg_revisions (cognition_id, cognitive_revision_id, expires_at_ms)
  WHERE lifecycle_state = 'ACTIVE' AND expires_at_ms IS NOT NULL;
CREATE INDEX cg_quality_operations_consolidation_failure
  ON cg_operations (operation_id)
  WHERE operation_kind = 'CONSOLIDATION'
    AND state IN ('needs_target', 'blocked_model_setup', 'blocked_permission', 'conflict', 'failed');

-- Hive freshness changes at a finding's active_from boundary. Preserve the
-- shared receipt owner while allowing that projection to schedule the same
-- bounded, rebuildable work already supported for Garden temporal changes.
ALTER TABLE app_projection_work_receipts RENAME TO app_projection_work_receipts_v20;
CREATE TABLE app_projection_work_receipts (
  projection_kind TEXT NOT NULL CHECK (
    projection_kind IN ('SOURCES', 'WORKSHOP', 'HIVE', 'GARDEN')
  ),
  receipt_id TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_object_id TEXT NOT NULL,
  owner_watermark INTEGER NOT NULL CHECK (owner_watermark >= 0),
  status TEXT NOT NULL CHECK (
    status IN ('scheduled', 'pending', 'processing', 'done', 'failed')
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  due_at_ms INTEGER NOT NULL,
  claim_token TEXT,
  lease_until_ms INTEGER,
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  applied_at_ms INTEGER,
  summary_delta INTEGER NOT NULL DEFAULT 0 CHECK (summary_delta BETWEEN -1 AND 1),
  PRIMARY KEY (projection_kind, receipt_id),
  UNIQUE (projection_kind, owner_kind, owner_object_id, owner_watermark),
  CHECK (summary_delta = 0 OR (projection_kind = 'SOURCES' AND owner_kind = 'SOURCE')),
  CHECK (status <> 'scheduled' OR projection_kind IN ('HIVE', 'GARDEN')),
  CHECK ((status = 'processing') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL))
);
INSERT INTO app_projection_work_receipts (
  projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
  status, attempt_count, due_at_ms, claim_token, lease_until_ms,
  last_error_code, created_at_ms, applied_at_ms, summary_delta
)
SELECT projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
       status, attempt_count, due_at_ms, claim_token, lease_until_ms,
       last_error_code, created_at_ms, applied_at_ms, summary_delta
FROM app_projection_work_receipts_v20;
DROP TABLE app_projection_work_receipts_v20;
CREATE INDEX app_projection_work_claimed
  ON app_projection_work_receipts (claim_token, projection_kind, owner_watermark)
  WHERE status = 'processing';
CREATE INDEX app_projection_work_space_due
  ON app_projection_work_receipts (
    projection_kind, due_at_ms, owner_watermark, receipt_id
  ) WHERE status = 'pending';
CREATE INDEX app_projection_work_scheduled
  ON app_projection_work_receipts (
    projection_kind, due_at_ms, owner_watermark, receipt_id
  ) WHERE status = 'scheduled';
CREATE INDEX app_projection_work_watermark
  ON app_projection_work_receipts (projection_kind, owner_watermark DESC);

CREATE TABLE app_cognition_workshop_findings (
  projection_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_key TEXT NOT NULL,
  finding_version INTEGER NOT NULL CHECK (finding_version >= 1),
  finding_kind TEXT NOT NULL,
  object_kind TEXT NOT NULL,
  object_id TEXT NOT NULL,
  cognition_ids_json TEXT NOT NULL CHECK (json_valid(cognition_ids_json)),
  detail_json TEXT NOT NULL CHECK (
    json_valid(detail_json) AND json_type(detail_json) = 'object'
    AND length(CAST(detail_json AS BLOB)) <= 4096
  ),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'RESOLVED')),
  active_from_ms INTEGER NOT NULL CHECK (active_from_ms >= 0),
  evaluated_at_ms INTEGER NOT NULL CHECK (evaluated_at_ms >= 0),
  UNIQUE (finding_key, finding_version)
);
CREATE INDEX app_cognition_workshop_findings_timeline
  ON app_cognition_workshop_findings (status, projection_seq DESC);

ALTER TABLE app_cognition_hive_cells
  ADD COLUMN freshness_status TEXT NOT NULL DEFAULT 'FRESH'
  CHECK (freshness_status IN ('FRESH', 'REVIEW_SCHEDULED', 'NEEDS_ATTENTION', 'EXPIRED'));
ALTER TABLE app_cognition_hive_cells
  ADD COLUMN quality_finding_count INTEGER NOT NULL DEFAULT 0
  CHECK (quality_finding_count >= 0);

CREATE TABLE app_cognition_moc_nodes (
  page_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  node_kind TEXT NOT NULL CHECK (node_kind IN ('TOPIC', 'COLLECTION')),
  node_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  state TEXT,
  direct_cognition_count INTEGER NOT NULL DEFAULT 0 CHECK (direct_cognition_count >= 0),
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (node_kind, node_id)
);
CREATE TABLE app_cognition_moc_edges (
  edge_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_collection_id TEXT NOT NULL,
  child_collection_id TEXT NOT NULL,
  UNIQUE (parent_collection_id, child_collection_id),
  CHECK (parent_collection_id <> child_collection_id)
);
CREATE INDEX app_cognition_moc_edges_parent
  ON app_cognition_moc_edges (parent_collection_id, edge_seq);
CREATE INDEX app_cognition_moc_edges_child
  ON app_cognition_moc_edges (child_collection_id, edge_seq);
CREATE TABLE app_cognition_moc_memberships (
  membership_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  node_kind TEXT NOT NULL CHECK (node_kind IN ('TOPIC', 'COLLECTION')),
  node_id TEXT NOT NULL,
  cognition_id TEXT NOT NULL,
  UNIQUE (node_kind, node_id, cognition_id)
);
CREATE INDEX app_cognition_moc_memberships_node
  ON app_cognition_moc_memberships (node_kind, node_id, membership_seq);
CREATE INDEX app_cognition_moc_memberships_cognition
  ON app_cognition_moc_memberships (cognition_id, node_kind, node_id);

-- Rebuild existing organization into the Hive-owned MOC projection.
INSERT INTO app_projection_work_receipts (
  projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
  status, due_at_ms, created_at_ms, summary_delta
)
SELECT 'HIVE', 'p2-03d-topic:' || topic_id, 'MOC_TOPIC', topic_id,
       (SELECT latest_written_owner_watermark FROM app_projection_watermarks
        WHERE projection_kind = 'HIVE') + ROW_NUMBER() OVER (ORDER BY topic_id),
       'pending', 0, 0, 0
FROM cg_topics;
UPDATE app_projection_watermarks
SET latest_written_owner_watermark = latest_written_owner_watermark
      + (SELECT COUNT(*) FROM cg_topics),
    pending_count = pending_count + (SELECT COUNT(*) FROM cg_topics),
    backlog_count = backlog_count + (SELECT COUNT(*) FROM cg_topics),
    readiness = CASE WHEN (SELECT COUNT(*) FROM cg_topics) > 0 THEN 'UPDATING' ELSE readiness END
WHERE projection_kind = 'HIVE';

INSERT INTO app_projection_work_receipts (
  projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
  status, due_at_ms, created_at_ms, summary_delta
)
SELECT 'HIVE', 'p2-03d-collection:' || collection_id, 'MOC_COLLECTION', collection_id,
       (SELECT latest_written_owner_watermark FROM app_projection_watermarks
        WHERE projection_kind = 'HIVE') + ROW_NUMBER() OVER (ORDER BY collection_id),
       'pending', 0, 0, 0
FROM cg_collections;
UPDATE app_projection_watermarks
SET latest_written_owner_watermark = latest_written_owner_watermark
      + (SELECT COUNT(*) FROM cg_collections),
    pending_count = pending_count + (SELECT COUNT(*) FROM cg_collections),
    backlog_count = backlog_count + (SELECT COUNT(*) FROM cg_collections),
    readiness = CASE WHEN (SELECT COUNT(*) FROM cg_collections) > 0 THEN 'UPDATING' ELSE readiness END
WHERE projection_kind = 'HIVE';

UPDATE sl_schema_metadata
SET schema_version = 21
WHERE metadata_id = 1 AND schema_version = 20;
