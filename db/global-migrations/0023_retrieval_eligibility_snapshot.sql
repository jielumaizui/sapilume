-- P2-04A: enrich the existing Context-owned retrieval trace with the exact
-- eligibility snapshot and local relation lane. Historical packs stay honest:
-- they receive unavailable markers instead of facts reconstructed from today.

-- SQLite cannot widen the old vector-state CHECK in place. Rebuild this one
-- trace table once so the true local capacity outcome is not mislabeled as
-- stale while adding the snapshot fields.
ALTER TABLE ct_context_retrieval_traces RENAME TO ct_context_retrieval_traces_v17;

CREATE TABLE ct_context_retrieval_traces (
  pack_id TEXT PRIMARY KEY REFERENCES ct_context_packs(pack_id) ON DELETE CASCADE,
  evaluated_at_ms INTEGER NOT NULL,
  cognition_watermark INTEGER NOT NULL CHECK (cognition_watermark >= 0),
  context_watermark INTEGER NOT NULL CHECK (context_watermark >= 0),
  eligibility_digest TEXT CHECK (eligibility_digest IS NULL OR (
    length(eligibility_digest) = 64 AND eligibility_digest NOT GLOB '*[^0-9a-f]*'
  )),
  deletion_generation INTEGER CHECK (deletion_generation IS NULL OR deletion_generation >= 0),
  eligible_count INTEGER NOT NULL CHECK (eligible_count >= 0),
  rejection_counts_json TEXT CHECK (
    rejection_counts_json IS NULL OR (
      json_valid(rejection_counts_json)
      AND json_type(rejection_counts_json) = 'object'
      AND json_remove(
        rejection_counts_json,
        '$.DELIVERY_DENIED', '$.INFLUENCE_NOT_RETRIEVAL',
        '$.NOT_YET_EFFECTIVE', '$.TEMPORALLY_EXPIRED'
      ) = '{}'
      AND COALESCE(json_type(rejection_counts_json, '$.DELIVERY_DENIED'), '') = 'integer'
      AND json_extract(rejection_counts_json, '$.DELIVERY_DENIED') >= 0
      AND COALESCE(json_type(rejection_counts_json, '$.INFLUENCE_NOT_RETRIEVAL'), '') = 'integer'
      AND json_extract(rejection_counts_json, '$.INFLUENCE_NOT_RETRIEVAL') >= 0
      AND COALESCE(json_type(rejection_counts_json, '$.NOT_YET_EFFECTIVE'), '') = 'integer'
      AND json_extract(rejection_counts_json, '$.NOT_YET_EFFECTIVE') >= 0
      AND COALESCE(json_type(rejection_counts_json, '$.TEMPORALLY_EXPIRED'), '') = 'integer'
      AND json_extract(rejection_counts_json, '$.TEMPORALLY_EXPIRED') >= 0
    )
  ),
  lexical_candidate_count INTEGER NOT NULL CHECK (lexical_candidate_count >= 0),
  lexical_state TEXT NOT NULL CHECK (
    lexical_state IN ('USED', 'NOT_USED_EMPTY_QUERY', 'UNAVAILABLE_HISTORICAL')
  ),
  vector_candidate_count INTEGER NOT NULL CHECK (vector_candidate_count >= 0),
  vector_state TEXT NOT NULL CHECK (vector_state IN (
    'USED', 'DISABLED_EMPTY_QUERY', 'DISABLED_PERMISSION', 'DISABLED_INDEX',
    'DISABLED_FAILURE', 'DISABLED_STALE', 'DISABLED_CAPACITY', 'UNAVAILABLE_HISTORICAL'
  )),
  relation_candidate_count INTEGER NOT NULL CHECK (relation_candidate_count >= 0),
  relation_state TEXT NOT NULL CHECK (relation_state IN (
    'USED', 'NOT_USED_NO_SEEDS', 'NOT_USED_NO_MATCHES', 'UNAVAILABLE_HISTORICAL'
  ))
);

INSERT INTO ct_context_retrieval_traces (
  pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
  eligibility_digest, deletion_generation, eligible_count, rejection_counts_json,
  lexical_candidate_count, lexical_state, vector_candidate_count, vector_state,
  relation_candidate_count, relation_state
)
SELECT pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
       NULL, NULL, eligible_count, NULL,
       lexical_candidate_count, 'UNAVAILABLE_HISTORICAL',
       vector_candidate_count, vector_state, 0, 'UNAVAILABLE_HISTORICAL'
FROM ct_context_retrieval_traces_v17;

DROP TABLE ct_context_retrieval_traces_v17;

CREATE TRIGGER ct_context_retrieval_traces_live_insert
BEFORE INSERT ON ct_context_retrieval_traces
WHEN NEW.eligibility_digest IS NULL
  OR NEW.deletion_generation IS NULL
  OR NEW.rejection_counts_json IS NULL
  OR NEW.lexical_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.vector_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.relation_state = 'UNAVAILABLE_HISTORICAL'
BEGIN
  SELECT RAISE(ABORT, 'new retrieval trace requires a live eligibility snapshot');
END;

CREATE TRIGGER ct_context_retrieval_traces_immutable
BEFORE UPDATE ON ct_context_retrieval_traces
BEGIN
  SELECT RAISE(ABORT, 'retrieval trace is immutable');
END;

UPDATE sl_schema_metadata
SET schema_version = 23
WHERE metadata_id = 1 AND schema_version = 22;
