/** One EV predicate protects bodies needed by current pointers, executions, repairs and frozen comparisons. */
export function capabilityContentPinnedSql(candidate: string, ownEvaluation = 'NULL'): string {
  return `EXISTS (SELECT 1 FROM ev_policy_state AS slot WHERE slot.active_candidate_id = ${candidate} OR slot.previous_candidate_id = ${candidate})
    OR EXISTS (SELECT 1 FROM ev_capability_bodies AS parent,json_each(parent.manifest_json,'$.specification.dependencies') AS ref
      WHERE parent.content_state = 'AVAILABLE' AND json_extract(ref.value,'$.revisionId') = ${candidate})
    OR EXISTS (SELECT 1 FROM ac_executions AS execution WHERE execution.capability_revision_id = ${candidate}
      AND execution.state IN ('ACCEPTED','RUNNING','WAITING_OBSERVATION','INTERRUPTED_UNKNOWN'))
    OR EXISTS (SELECT 1 FROM cg_problem_episodes AS episode JOIN ac_executions AS execution ON execution.execution_id = episode.execution_id
      JOIN se_sources AS source ON source.source_id = execution.output_source_id
      WHERE execution.capability_revision_id = ${candidate} AND source.lifecycle_state = 'ACTIVE')
    OR EXISTS (SELECT 1 FROM ev_learning_attempts AS attempt WHERE json_extract(attempt.method_ref_json,'$.capabilityRevisionId') = ${candidate}
      AND attempt.state IN ('BUILDING','TRAINING','INTERRUPTED_UNKNOWN'))
    OR EXISTS (SELECT 1 FROM ev_learning_attempts AS child JOIN ev_learning_attempts AS parent
      ON parent.learning_attempt_id = child.retry_of_learning_attempt_id WHERE parent.candidate_id = ${candidate}
        AND child.state IN ('BUILDING','TRAINING','INTERRUPTED_UNKNOWN'))
    OR EXISTS (SELECT 1 FROM ev_evaluations AS current WHERE current.state IN ('PROPOSING','QUEUED','RUNNING','AWAITING_JUDGMENT')
      AND current.evaluation_id IS NOT ${ownEvaluation}
      AND (current.candidate_id = ${candidate} OR current.baseline_candidate_id = ${candidate}
        OR json_extract(current.execution_binding_json,'$.learningMethodProtocol.oldMethod.capabilityRevisionId') = ${candidate}
        OR EXISTS (SELECT 1 FROM json_each(current.execution_binding_json,'$.learningMethodProtocol.initialLibrary') AS item
          WHERE json_extract(item.value,'$.revisionId') = ${candidate})
        OR EXISTS (SELECT 1 FROM ev_capability_protocols AS protocol,json_each(protocol.protocol_json,'$.initialLibrary') AS item
          WHERE protocol.evaluation_id = current.evaluation_id AND protocol.content_state = 'AVAILABLE'
            AND json_extract(item.value,'$.revisionId') = ${candidate})))`;
}
