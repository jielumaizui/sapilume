-- P2-02D: Context-owned content-free retrieval trace. Existing frozen packs
-- receive an explicit historical-unavailable marker; current packs always
-- write one exact selector trace in the same Context transaction.

CREATE TABLE ct_context_retrieval_traces (
  pack_id TEXT PRIMARY KEY REFERENCES ct_context_packs(pack_id) ON DELETE CASCADE,
  evaluated_at_ms INTEGER NOT NULL,
  cognition_watermark INTEGER NOT NULL CHECK (cognition_watermark >= 0),
  context_watermark INTEGER NOT NULL CHECK (context_watermark >= 0),
  eligible_count INTEGER NOT NULL CHECK (eligible_count >= 0),
  lexical_candidate_count INTEGER NOT NULL CHECK (lexical_candidate_count >= 0),
  vector_candidate_count INTEGER NOT NULL CHECK (vector_candidate_count >= 0),
  vector_state TEXT NOT NULL CHECK (vector_state IN (
    'USED', 'DISABLED_EMPTY_QUERY', 'DISABLED_PERMISSION', 'DISABLED_INDEX',
    'DISABLED_FAILURE', 'DISABLED_STALE', 'UNAVAILABLE_HISTORICAL'
  ))
);

INSERT INTO ct_context_retrieval_traces (
  pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
  eligible_count, lexical_candidate_count, vector_candidate_count, vector_state
)
SELECT pack_id, evaluated_at_ms, cognition_watermark, 0, 0, 0, 0,
       'UNAVAILABLE_HISTORICAL'
FROM ct_context_packs;

UPDATE sl_schema_metadata
SET schema_version = 17
WHERE metadata_id = 1 AND schema_version = 16;
