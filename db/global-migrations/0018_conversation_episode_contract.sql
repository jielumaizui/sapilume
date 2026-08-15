-- P2-03A: ConversationEpisode stays inside the existing Cognition coverage
-- owner.  cg_distillation_states remains the only durable coverage cursor;
-- episodes group immutable coverage windows and never create a second cursor.

CREATE TABLE cg_conversation_episodes (
  episode_id TEXT PRIMARY KEY,
  subject_key TEXT NOT NULL REFERENCES cg_distillation_states (subject_key),
  episode_seq INTEGER NOT NULL CHECK (episode_seq >= 1),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSED')),
  start_seq INTEGER NOT NULL CHECK (start_seq >= 0),
  end_seq INTEGER NOT NULL CHECK (end_seq >= start_seq),
  boundary_reason_code TEXT NOT NULL,
  open_claim_span_refs_json TEXT NOT NULL CHECK (json_valid(open_claim_span_refs_json)),
  processor_version TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  closed_at_ms INTEGER,
  UNIQUE (subject_key, episode_seq),
  UNIQUE (episode_id, subject_key),
  CHECK ((status = 'CLOSED') = (closed_at_ms IS NOT NULL))
);
CREATE UNIQUE INDEX cg_conversation_episodes_one_open
  ON cg_conversation_episodes (subject_key) WHERE status = 'OPEN';
CREATE INDEX cg_conversation_episodes_timeline
  ON cg_conversation_episodes (subject_key, episode_seq DESC);

-- The F1 table carried permissive status strings and an old count object.
-- Preserve those exact historical bytes in named historical columns while the
-- active P2 contract gets strict status/result/boundary and episode facts.
ALTER TABLE cg_coverage_segments RENAME TO cg_coverage_segments_f1_history;

CREATE TABLE cg_coverage_segments (
  segment_id TEXT PRIMARY KEY,
  subject_key TEXT NOT NULL REFERENCES cg_distillation_states (subject_key),
  episode_id TEXT,
  contract_version TEXT NOT NULL CHECK (contract_version IN (
    'F1_LEGACY', 'P2_EXPLICIT_V1', 'P2_FILE_V1', 'P2_EPISODE_V1'
  )),
  channel TEXT NOT NULL CHECK (channel IN ('EXPLICIT', 'AUTOMATIC')),
  kind TEXT NOT NULL CHECK (kind IN ('COVERED', 'HOLE', 'OPEN_TAIL')),
  start_seq INTEGER NOT NULL CHECK (start_seq >= 0),
  end_seq INTEGER NOT NULL CHECK (end_seq >= start_seq),
  scan_through_seq INTEGER NOT NULL CHECK (scan_through_seq >= 0),
  partial_through_ordinal INTEGER NOT NULL CHECK (partial_through_ordinal >= 0),
  source_revision_refs_json TEXT NOT NULL CHECK (json_valid(source_revision_refs_json)),
  evidence_span_refs_json TEXT NOT NULL CHECK (json_valid(evidence_span_refs_json)),
  overlap_revision_refs_json TEXT CHECK (
    overlap_revision_refs_json IS NULL OR json_valid(overlap_revision_refs_json)
  ),
  window_status TEXT NOT NULL CHECK (
    window_status IN ('COVERED', 'WAITING_FOR_CONTEXT', 'FAILED')
  ),
  window_result_json TEXT CHECK (window_result_json IS NULL OR json_valid(window_result_json)),
  boundary_review_json TEXT CHECK (boundary_review_json IS NULL OR json_valid(boundary_review_json)),
  revisit_trigger TEXT,
  gap_code TEXT,
  historical_window_status TEXT,
  historical_window_result_json TEXT CHECK (
    historical_window_result_json IS NULL OR json_valid(historical_window_result_json)
  ),
  operation_id TEXT REFERENCES cg_operations (operation_id),
  created_at_ms INTEGER NOT NULL,
  FOREIGN KEY (episode_id, subject_key)
    REFERENCES cg_conversation_episodes (episode_id, subject_key),
  CHECK (kind <> 'COVERED' OR window_status = 'COVERED'),
  CHECK (kind = 'COVERED' OR window_status <> 'COVERED'),
  CHECK ((window_status IN ('COVERED', 'WAITING_FOR_CONTEXT')) = (window_result_json IS NOT NULL)),
  CHECK ((window_status = 'WAITING_FOR_CONTEXT') = (revisit_trigger IS NOT NULL)),
  CHECK ((kind IN ('HOLE', 'OPEN_TAIL')) = (gap_code IS NOT NULL)),
  CHECK (scan_through_seq <= end_seq),
  CHECK (
    contract_version <> 'P2_EPISODE_V1' OR
    (channel = 'AUTOMATIC' AND episode_id IS NOT NULL AND
      (kind = 'HOLE' OR boundary_review_json IS NOT NULL))
  ),
  CHECK (
    contract_version = 'P2_EPISODE_V1' OR
    (episode_id IS NULL AND boundary_review_json IS NULL)
  ),
  CHECK (
    contract_version = 'F1_LEGACY' OR
    (historical_window_status IS NULL AND historical_window_result_json IS NULL)
  )
);

INSERT INTO cg_coverage_segments (
  segment_id, subject_key, episode_id, contract_version, channel, kind,
  start_seq, end_seq, scan_through_seq, partial_through_ordinal,
  source_revision_refs_json, evidence_span_refs_json,
  overlap_revision_refs_json, window_status, window_result_json,
  boundary_review_json, revisit_trigger, gap_code,
  historical_window_status, historical_window_result_json, operation_id, created_at_ms
)
SELECT history.segment_id, history.subject_key, NULL, 'F1_LEGACY', channel, kind,
       start_seq, end_seq,
       CASE WHEN kind = 'HOLE' THEN end_seq
            WHEN kind = 'COVERED' THEN end_seq
            ELSE MIN(end_seq, state.contiguous_covered_through_seq) END,
       CASE
         WHEN kind = 'COVERED' AND end_seq = state.contiguous_covered_through_seq
           THEN state.partial_covered_through_ordinal
         ELSE 0
       END,
       source_revision_refs_json, evidence_span_refs_json,
       overlap_revision_refs_json,
       CASE
         WHEN kind = 'COVERED' THEN 'COVERED'
         WHEN kind = 'OPEN_TAIL' THEN 'WAITING_FOR_CONTEXT'
         ELSE 'FAILED'
       END,
       CASE
         WHEN kind = 'COVERED' THEN '{"kind":"HISTORICAL_UNAVAILABLE"}'
         WHEN kind = 'OPEN_TAIL' THEN
           '{"kind":"DEFERRED","reasonCode":"F1_OPEN_TAIL","revisitTrigger":"NEXT_COMPLETE_TURN"}'
         ELSE NULL
       END,
       NULL,
       CASE WHEN kind = 'OPEN_TAIL' THEN 'NEXT_COMPLETE_TURN' ELSE NULL END,
       CASE
         WHEN kind = 'OPEN_TAIL' THEN 'OPEN_TAIL'
         WHEN kind = 'HOLE' THEN window_status
         ELSE NULL
       END,
       window_status, window_result_json, operation_id, history.created_at_ms
FROM cg_coverage_segments_f1_history AS history
JOIN cg_distillation_states AS state ON state.subject_key = history.subject_key;

DROP TABLE cg_coverage_segments_f1_history;

CREATE INDEX cg_coverage_segments_subject
  ON cg_coverage_segments (subject_key, channel, kind, start_seq, end_seq);
CREATE UNIQUE INDEX cg_coverage_segments_operation_once
  ON cg_coverage_segments (subject_key, operation_id, kind, start_seq)
  WHERE operation_id IS NOT NULL;

-- In-flight F1 plans had neither an episode identity nor a proven native-turn
-- boundary. Return them to the sole planning owner instead of interpreting a
-- conversation plan as a file plan or adding a compatibility path.
UPDATE cg_operations
SET state = 'received', retry_count = 0, due_at_ms = 0,
    waiting_deadline_ms = NULL, last_error_code = 'P2_WINDOW_CONTRACT_REPLAN',
    claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
    result_revision_id = NULL, failure_code = NULL, terminal_at_ms = NULL,
    updated_at_ms = MAX(updated_at_ms, created_at_ms)
WHERE state IN ('received', 'waiting_for_evidence', 'target_resolved',
                'interpreting', 'retry_pending', 'applying')
  AND trigger_id IN (
    SELECT trigger_id FROM cg_triggers
    WHERE window_plan_json IS NOT NULL
      AND (
        json_type(window_plan_json, '$.episodeId') IS NULL OR
        json_type(window_plan_json, '$.boundaryCloseAllowed') IS NULL
      )
  );

UPDATE cg_triggers
SET target_span_refs_json = '[]', context_span_refs_json = '[]', window_plan_json = NULL
WHERE trigger_id IN (
  SELECT trigger_id FROM cg_operations
  WHERE state = 'received' AND last_error_code = 'P2_WINDOW_CONTRACT_REPLAN'
);

-- Terminal historical plans remain inspectable. Add the missing read-only
-- shape and fail close; they are never eligible to close a P2 episode.
UPDATE cg_triggers
SET window_plan_json = json_set(
  window_plan_json,
  '$.episodeId', COALESCE(json_extract(window_plan_json, '$.episodeId'), json('null')),
  '$.boundaryCloseAllowed', COALESCE(
    json_extract(window_plan_json, '$.boundaryCloseAllowed'), json('false')
  ),
  '$.failureScanThroughSeq', COALESCE(
    json_extract(window_plan_json, '$.failureScanThroughSeq'),
    json_extract(window_plan_json, '$.endSeq')
  ),
  '$.failureSourceRevisionRefs', COALESCE(
    json_extract(window_plan_json, '$.failureSourceRevisionRefs'), json('[]')
  )
)
WHERE window_plan_json IS NOT NULL
  AND (
    json_type(window_plan_json, '$.episodeId') IS NULL OR
    json_type(window_plan_json, '$.boundaryCloseAllowed') IS NULL OR
    json_type(window_plan_json, '$.failureScanThroughSeq') IS NULL OR
    json_type(window_plan_json, '$.failureSourceRevisionRefs') IS NULL
  );

-- The automatic model call owns the content-free boundary review returned in
-- the same structured response.  It is persisted with that exact call so a
-- crash/retry cannot substitute a later review.
ALTER TABLE cg_model_calls
  ADD COLUMN window_content_result_json TEXT
  CHECK (window_content_result_json IS NULL OR json_valid(window_content_result_json));
ALTER TABLE cg_model_calls
  ADD COLUMN window_boundary_review_json TEXT
  CHECK (window_boundary_review_json IS NULL OR json_valid(window_boundary_review_json));

UPDATE sl_schema_metadata
SET schema_version = 18
WHERE metadata_id = 1 AND schema_version = 17;
