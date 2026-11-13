-- Keep Run feedback counts on the canonical fact owner without scanning other fact kinds.
CREATE INDEX ar_run_fact_links_feedback_run_source_idx
  ON ar_run_fact_links (run_id, source_id) WHERE kind = 'USER_FEEDBACK';

-- Non-evaluation Runs have no consumer in this equality-lookup index.
DROP INDEX ar_p4_policy_evaluation;
CREATE INDEX ar_p4_policy_evaluation
  ON ar_run_coordination_records (policy_evaluation_id, run_id)
  WHERE policy_evaluation_id IS NOT NULL;

UPDATE sl_schema_metadata SET schema_version = 69 WHERE metadata_id = 1 AND schema_version = 68;
