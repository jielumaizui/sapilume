import type { LearningAttempt } from '../../modules/evolution/capability-learning-contract.js';
import { LearningMethodRefSchema } from '../../modules/evolution/learning-method-contract.js';

export interface CapabilityLearningRow {
  output_role: LearningAttempt['outputRole'];
  orchestrator_evaluation_id: string | null;
  comparison_phase: 'TRAINING' | 'VERIFICATION' | null;
  comparison_ordinal: number | null;
  learning_attempt_id: string;
  root_learning_attempt_id: string;
  authorization_operation_id: string;
  retry_of_learning_attempt_id: string | null;
  gap_generation: number;
  programme_id: string;
  gap_id: string | null;
  evaluation_id: string | null;
  user_id: string;
  problem_id: string;
  caller_key: string;
  request_id: string;
  payload_digest: string;
  input_cut_json: string;
  input_cut_digest: string;
  lineage_refs_json: string;
  model_snapshot_json: string;
  method_ref_json: string | null;
  permission_id: string;
  permission_generation: number;
  state: LearningAttempt['state'];
  candidate_id: string | null;
  execution_id: string | null;
  reason_code: string | null;
  explanation: string | null;
  revision: number;
  created_at_ms: number;
  updated_at_ms: number;
}
export function decodeCapabilityLearningRow(row: CapabilityLearningRow): LearningAttempt {
  return {
    outputRole: row.output_role,
    orchestratorEvaluationId: row.orchestrator_evaluation_id,
    comparison: row.comparison_phase === null || row.comparison_ordinal === null ? null : { phase: row.comparison_phase, ordinal: row.comparison_ordinal },
    learningAttemptId: row.learning_attempt_id,
    rootLearningAttemptId: row.root_learning_attempt_id,
    authorizationOperationId: row.authorization_operation_id,
    retryOfLearningAttemptId: row.retry_of_learning_attempt_id,
    gapGeneration: row.gap_generation,
    programmeId: row.programme_id,
    gapId: row.gap_id,
    evaluationId: row.evaluation_id,
    userId: row.user_id,
    problemId: row.problem_id,
    callerKey: row.caller_key,
    requestId: row.request_id,
    payloadDigest: row.payload_digest,
    lineageRefs: JSON.parse(row.lineage_refs_json) as LearningAttempt['lineageRefs'],
    inputCut: JSON.parse(row.input_cut_json) as LearningAttempt['inputCut'],
    inputCutDigest: row.input_cut_digest,
    modelSnapshot: JSON.parse(row.model_snapshot_json) as LearningAttempt['modelSnapshot'],
    methodRef: row.method_ref_json === null ? null : LearningMethodRefSchema.parse(JSON.parse(row.method_ref_json)),
    permissionId: row.permission_id,
    permissionGeneration: row.permission_generation,
    state: row.state,
    revision: row.revision,
    candidateId: row.candidate_id,
    executionId: row.execution_id,
    reasonCode: row.reason_code,
    explanation: row.explanation,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}
