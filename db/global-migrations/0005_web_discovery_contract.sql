ALTER TABLE app_source_library_rows
  ADD COLUMN origin_agent_id TEXT;
UPDATE app_source_library_rows
SET origin_agent_id = (
  SELECT source.origin_agent_id
  FROM se_sources AS source
  WHERE source.source_id = app_source_library_rows.source_id
);
CREATE INDEX app_source_library_rows_agent_kind
  ON app_source_library_rows (
    origin_agent_id, source_kind, received_at_ms DESC, source_id DESC
  );
CREATE INDEX app_source_library_rows_agent_received
  ON app_source_library_rows (origin_agent_id, received_at_ms DESC, source_id DESC);

CREATE VIRTUAL TABLE app_source_metadata_fts USING fts5(
  text,
  source_id UNINDEXED,
  tokenize='unicode61'
);
INSERT INTO app_source_metadata_fts (text, source_id)
SELECT trim(
         COALESCE(display_name, '') || ' ' ||
         COALESCE(folder_path, '') || ' ' ||
         source_kind || ' ' || latest_revision_kind
       ),
       source_id
FROM app_source_library_rows;

CREATE VIRTUAL TABLE app_workshop_fts USING fts5(
  text,
  operation_id UNINDEXED,
  artifact_kind UNINDEXED,
  artifact_id UNINDEXED,
  tokenize='unicode61'
);
INSERT INTO app_workshop_fts (text, operation_id, artifact_kind, artifact_id)
SELECT trim(operation.state || ' ' || COALESCE(command.final_result, '') || ' ' ||
            COALESCE(command.final_detail_code, '') || ' ' ||
            COALESCE(operation.failure_code, '') || ' ' ||
            COALESCE(operation.last_error_code, '')),
       operation.operation_id, 'OPERATION', operation.operation_id
FROM cg_operations AS operation
LEFT JOIN cg_explicit_commands AS command
  ON command.operation_id = operation.operation_id
UNION ALL
SELECT trim(call.model_role || ' ' || call.status || ' ' || COALESCE(call.error_code, '')),
       call.operation_id, 'MODEL_CALL', call.model_call_id
FROM cg_model_calls AS call
UNION ALL
SELECT trim(interpretation.proposed_type || ' ' ||
            COALESCE(json_extract(interpretation.applicability_json, '$.summary'), '') || ' ' ||
            interpretation.rationale_summary || ' ' ||
            interpretation.assertion_status),
       interpretation.operation_id, 'INTERPRETATION', interpretation.interpretation_id
FROM cg_interpretations AS interpretation
UNION ALL
SELECT trim(proposal.canonical_statement || ' ' || proposal.cognition_type || ' ' ||
            COALESCE(json_extract(proposal.applicability_json, '$.summary'), '') || ' ' ||
            proposal.disposition),
       proposal.operation_id, 'PROPOSAL', proposal.proposal_id
FROM cg_proposals AS proposal
UNION ALL
SELECT trim(candidate.relation_type || ' ' || candidate.state || ' ' ||
            COALESCE(candidate.explanation, '')),
       candidate.operation_id, 'RELATION_CANDIDATE', candidate.candidate_id
FROM cg_relation_candidates AS candidate
UNION ALL
SELECT trim(admission.decision || ' ' || admission.reason_code || ' ' ||
            COALESCE(admission.explanation, '')),
       admission.operation_id, 'ADMISSION', admission.admission_decision_id
FROM cg_admission_decisions AS admission;

ALTER TABLE cg_explicit_commands
  ADD COLUMN target_cognition_id TEXT REFERENCES cg_cognitions (cognition_id);
UPDATE cg_explicit_commands
SET target_cognition_id = json_extract(target_hint_json, '$.cognitionId')
WHERE command_kind IN ('CORRECT', 'FORGET')
  AND json_extract(target_hint_json, '$.kind') = 'COGNITION_ID';
UPDATE cg_operations
SET state = 'conflict', due_at_ms = NULL, waiting_deadline_ms = NULL,
    last_error_code = 'COGNITION_TARGET_BUSY', failure_code = 'COGNITION_TARGET_BUSY',
    claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL,
    updated_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER),
    finished_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER),
    terminal_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER)
WHERE operation_id IN (
  SELECT operation_id FROM (
    SELECT operation_id,
           row_number() OVER (
             PARTITION BY target_cognition_id ORDER BY created_at_ms, command_id
           ) AS target_position
    FROM cg_explicit_commands
    WHERE target_cognition_id IS NOT NULL AND finalized_at_ms IS NULL
  ) WHERE target_position > 1
);
UPDATE cg_explicit_commands
SET final_result = 'CONFLICT_RETRY_REQUIRED',
    final_detail_code = 'COGNITION_TARGET_BUSY',
    finalized_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER)
WHERE operation_id IN (
  SELECT operation_id FROM cg_operations
  WHERE failure_code = 'COGNITION_TARGET_BUSY'
);
UPDATE app_cognition_workshop_rows
SET state = 'conflict', final_result = 'CONFLICT_RETRY_REQUIRED',
    detail_code = 'COGNITION_TARGET_BUSY',
    updated_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER),
    row_updated_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER)
WHERE operation_id IN (
  SELECT operation_id FROM cg_operations
  WHERE failure_code = 'COGNITION_TARGET_BUSY'
);
DELETE FROM app_workshop_fts
WHERE artifact_kind = 'OPERATION' AND operation_id IN (
  SELECT operation_id FROM cg_operations
  WHERE failure_code = 'COGNITION_TARGET_BUSY'
);
INSERT INTO app_workshop_fts (text, operation_id, artifact_kind, artifact_id)
SELECT trim(operation.state || ' ' || command.final_result || ' ' ||
            command.final_detail_code || ' ' || operation.failure_code),
       operation.operation_id, 'OPERATION', operation.operation_id
FROM cg_operations AS operation
JOIN cg_explicit_commands AS command USING (operation_id)
WHERE operation.failure_code = 'COGNITION_TARGET_BUSY';
CREATE UNIQUE INDEX cg_explicit_commands_active_target
  ON cg_explicit_commands (target_cognition_id)
  WHERE target_cognition_id IS NOT NULL AND finalized_at_ms IS NULL;

CREATE INDEX cg_operations_forming
  ON cg_operations (operation_id)
  WHERE terminal_at_ms IS NULL;
CREATE INDEX cg_proposals_disposition
  ON cg_proposals (disposition, operation_id, proposal_id);

ALTER TABLE sl_schema_metadata RENAME TO sl_schema_metadata_v4;
CREATE TABLE sl_schema_metadata (
  metadata_id INTEGER PRIMARY KEY CHECK (metadata_id = 1),
  schema_family TEXT NOT NULL CHECK (schema_family = 'sapilume-global-v1'),
  payload_kind TEXT NOT NULL CHECK (payload_kind = 'RUNTIME'),
  schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
  restore_epoch INTEGER NOT NULL DEFAULT 0 CHECK (restore_epoch >= 0),
  created_at_ms INTEGER NOT NULL
);
INSERT INTO sl_schema_metadata (
  metadata_id, schema_family, payload_kind, schema_version, restore_epoch, created_at_ms
)
SELECT metadata_id, schema_family, payload_kind, 5, restore_epoch, created_at_ms
FROM sl_schema_metadata_v4;
DROP TABLE sl_schema_metadata_v4;
