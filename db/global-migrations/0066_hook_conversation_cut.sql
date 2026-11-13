-- SourceEvidence owns both first acceptance and first LIVE observation. A replay
-- never changes either fact. Normal LIVE turns use their original acceptance_seq.
ALTER TABLE se_connector_turns ADD COLUMN first_live_observation_seq INTEGER
  CHECK (first_live_observation_seq IS NULL OR (
    typeof(first_live_observation_seq) = 'integer' AND first_live_observation_seq BETWEEN 1 AND 9007199254740991
    AND origin = 'HISTORY_BACKFILL' AND live_observed_at_ms IS NOT NULL
  ));
ALTER TABLE se_connector_turns ADD COLUMN first_live_observation_has_gap INTEGER
  CHECK ((first_live_observation_seq IS NULL AND first_live_observation_has_gap IS NULL)
    OR (first_live_observation_seq IS NOT NULL AND first_live_observation_has_gap IS NOT NULL
      AND first_live_observation_has_gap IN (0, 1)));
ALTER TABLE se_connector_turns ADD COLUMN live_order_unknown_before_seq INTEGER
  CHECK (live_order_unknown_before_seq IS NULL OR (
    typeof(live_order_unknown_before_seq) = 'integer' AND live_order_unknown_before_seq >= MAX(0, acceptance_seq)
    AND ((origin = 'LIVE' AND acceptance_order_known = 0)
      OR (origin = 'HISTORY_BACKFILL' AND live_observed_at_ms IS NOT NULL AND first_live_observation_seq IS NULL))
  ));
ALTER TABLE se_connector_turns ADD COLUMN hook_target_cut_json TEXT
  CHECK (hook_target_cut_json IS NULL OR (
    typeof(hook_target_cut_json) = 'text' AND json_valid(hook_target_cut_json)
    AND origin = 'LIVE' AND event_kind = 'USER_PROMPT_SUBMITTED' AND acceptance_order_known = 1
  ));

-- The old allocator gives an upper bound, never an invented exact order. Keep
-- its full SQLite INTEGER range; no JavaScript conversion or allocator reset.
CREATE TEMP TABLE se_hook_order_v66_guard (valid INTEGER NOT NULL CHECK (valid = 1));
INSERT INTO se_hook_order_v66_guard SELECT CASE WHEN
  (SELECT COUNT(*) FROM sqlite_sequence WHERE name = 'se_connector_turns') <= 1
  AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'se_connector_turns'
    AND (typeof(seq) <> 'integer' OR seq < 0))
  AND COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'se_connector_turns'), 0)
    >= COALESCE((SELECT MAX(acceptance_seq) FROM se_connector_turns WHERE acceptance_seq > 0), 0)
  THEN 1 ELSE 0 END;
UPDATE se_connector_turns SET live_order_unknown_before_seq =
  COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'se_connector_turns'), 0)
WHERE (origin = 'LIVE' AND acceptance_order_known = 0)
  OR (origin = 'HISTORY_BACKFILL' AND live_observed_at_ms IS NOT NULL);
DROP TABLE se_hook_order_v66_guard;

DROP INDEX se_connector_turns_capture_source;
CREATE UNIQUE INDEX se_connector_turns_capture_source ON se_connector_turns (
  capture_source_id,
  CASE WHEN origin = 'LIVE' THEN CASE WHEN acceptance_order_known = 1 THEN acceptance_seq END ELSE first_live_observation_seq END
);
CREATE UNIQUE INDEX se_connector_turns_live_observation ON se_connector_turns (first_live_observation_seq)
  WHERE first_live_observation_seq IS NOT NULL;
CREATE INDEX se_connector_turns_unknown_live_order ON se_connector_turns (capture_source_id, live_order_unknown_before_seq)
  WHERE (origin = 'LIVE' AND acceptance_order_known = 0)
    OR (origin = 'HISTORY_BACKFILL' AND live_observed_at_ms IS NOT NULL AND first_live_observation_seq IS NULL);

UPDATE sl_schema_metadata SET schema_version = 66 WHERE metadata_id = 1;
