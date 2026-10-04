DROP TRIGGER ev_capability_case_seen_group;
CREATE TRIGGER ev_capability_case_seen_group BEFORE INSERT ON ev_capability_cases
WHEN EXISTS (SELECT 1 FROM ev_capability_cases AS prior WHERE prior.dataset_id = NEW.dataset_id AND prior.root_group_id = NEW.root_group_id
  AND (prior.split != 'TRAINING' OR NEW.split != 'TRAINING')) OR (json_array_length(NEW.root_lineage_hashes_json) > 0 AND EXISTS (
    SELECT 1 FROM ev_capability_cases AS prior, json_each(prior.root_lineage_hashes_json) AS old_root,
      json_each(NEW.root_lineage_hashes_json) AS new_root
    WHERE old_root.value = new_root.value AND (prior.split != 'TRAINING' OR NEW.split != 'TRAINING')))
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_CASE_GROUP_ALREADY_SEEN'); END;

UPDATE sl_schema_metadata SET schema_version = 60 WHERE metadata_id = 1;
