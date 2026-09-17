import type { CognitionFailureTrace } from '../../modules/cognition/cognition-failure-trace.js';
import { OPERATION_SELECT, type OperationJoinRow, operationFromRow } from './cognition-operation-row-codec.js';
import type { SqliteDatabase } from './database.js';

type CallRow = {
  operationId: string;
  modelCallId: string;
  roundNo: number;
  status: CognitionFailureTrace['rounds'][number]['status'];
  inputBindingDigest: string | null;
  attemptLimit: number | null;
  repairLimit: number | null;
  httpAttempts: number;
  repairUsed: number;
  latencyMs: number;
};

type AttemptRow = {
  operationId: string;
  modelCallId: string;
  roundNo: number;
  ordinal: number;
  state: CognitionFailureTrace['rounds'][number]['attempts'][number]['state'];
  profileId: string;
  profileGeneration: number;
  destinationFingerprint: string;
};

export function readCognitionFailureTraces(
  db: SqliteDatabase,
  limit: number,
  afterSeq?: number,
  operationKind: 'INTERPRETATION' | 'CONSOLIDATION' = 'INTERPRETATION',
): readonly CognitionFailureTrace[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('COGNITION_TRACE_LIMIT_INVALID');
  if (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < 0)) throw new Error('COGNITION_TRACE_CURSOR_INVALID');
  const operations = db
    .all<OperationJoinRow>(
      `${OPERATION_SELECT} WHERE operation.operation_kind = ? AND operation.state IN ('completed', 'failed')
       ${afterSeq === undefined ? '' : 'AND operation.terminal_seq > ?'}
       ORDER BY operation.terminal_seq ${afterSeq === undefined ? 'DESC' : 'ASC'} LIMIT ?`,
      operationKind,
      ...(afterSeq === undefined ? [] : [afterSeq]),
      limit,
    )
    .map(operationFromRow);
  if (operations.length === 0) return [];
  const placeholders = operations.map(() => '?').join(', ');
  const ids = operations.map((operation) => operation.operationId);
  const calls = db.all<CallRow>(
    `SELECT operation_id AS operationId, model_call_id AS modelCallId, round_no AS roundNo, status,
            input_binding_digest AS inputBindingDigest, attempt_limit AS attemptLimit, repair_limit AS repairLimit,
            http_attempts AS httpAttempts, repair_used AS repairUsed, latency_ms AS latencyMs
     FROM cg_model_calls WHERE operation_id IN (${placeholders}) AND call_kind = ?
     ORDER BY operation_id, round_no, model_call_id`,
    ...ids,
    operationKind,
  );
  const attempts = db.all<AttemptRow>(
    `SELECT operation_id AS operationId, model_call_id AS modelCallId, round_no AS roundNo, ordinal, state, profile_id AS profileId,
            profile_generation AS profileGeneration, destination_fingerprint AS destinationFingerprint
     FROM cg_model_attempt_facts
     WHERE operation_id IN (${placeholders}) ORDER BY model_call_id, ordinal`,
    ...ids,
  );
  const attemptsByCall = new Map<string, AttemptRow[]>();
  for (const attempt of attempts) {
    const bucket = attemptsByCall.get(attempt.modelCallId) ?? [];
    bucket.push(attempt);
    attemptsByCall.set(attempt.modelCallId, bucket);
  }
  const callsByOperation = new Map<string, CallRow[]>();
  for (const call of calls) {
    const bucket = callsByOperation.get(call.operationId) ?? [];
    bucket.push(call);
    callsByOperation.set(call.operationId, bucket);
  }
  const callIds = new Set(calls.map((call) => call.modelCallId));
  return operations.map((operation) => ({
    operationId: operation.operationId,
    createdAtMs: operation.createdAtMs,
    terminalAtMs: operation.terminalAtMs!,
    terminalSeq: operation.terminalSeq!,
    state: operation.state as 'completed' | 'failed',
    failureCode: operation.failureCode,
    effectiveMaxRounds: operation.effectiveMaxRounds,
    guidanceAssetId: operation.guidanceAssetId,
    policyCandidateId: operation.policyCandidateId,
    policyEvaluationId: operation.policyEvaluationId,
    sourceRefs: [
      ...new Map(
        [...operation.targetSpanRefs, ...operation.contextSpanRefs].map((ref) => [
          JSON.stringify([ref.sourceId, ref.sourceRevisionId]),
          { sourceId: ref.sourceId, sourceRevisionId: ref.sourceRevisionId },
        ]),
      ).values(),
    ],
    preparation: operation.modelPreparation,
    orphanAttemptCount: attempts.filter((attempt) => attempt.operationId === operation.operationId && !callIds.has(attempt.modelCallId)).length,
    rounds: (callsByOperation.get(operation.operationId) ?? []).map((call) => ({
      ...call,
      attempts: (attemptsByCall.get(call.modelCallId) ?? []).map((attempt) => ({
        ordinal: attempt.ordinal,
        roundNo: attempt.roundNo,
        state: attempt.state,
        profileId: attempt.profileId,
        profileGeneration: attempt.profileGeneration,
        destinationFingerprint: attempt.destinationFingerprint,
      })),
    })),
  }));
}
