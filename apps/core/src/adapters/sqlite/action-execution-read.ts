import type { ActionExecution } from '../../modules/action/action-contract.js';
import type { FrozenActionExecution, FrozenInputCut } from '../../modules/action/action-persistence-port.js';
import type { ActionModelSnapshot } from '../../modules/action/problem-analysis-model.js';
import type { SqliteDatabase } from './database.js';
import { sourceExactRefAvailable } from './source-capability-lineage.js';

/** One ordered input projection for Action and its read-only diagnostic consumers. */
export function readActionInputCut(db: SqliteDatabase, executionId: string, inputCutJson: string, inputCutDigest: string) {
  const initialCut = JSON.parse(inputCutJson) as FrozenInputCut;
  const continuations = db.all<{ source_refs_json: string; cut_digest: string; native_request_json: string | null }>(
    'SELECT source_refs_json,cut_digest,native_request_json FROM ac_continuation_cuts WHERE execution_id=? ORDER BY sequence LIMIT 157',
    executionId,
  );
  // The acyclic 156-node maximum bounds even a method made entirely of observation nodes.
  if (continuations.length > 156) throw new Error('ACTION_CONTINUATION_LIMIT');
  const latest = continuations.at(-1);
  return {
    initialCut,
    currentRefs: [...initialCut.refs, ...continuations.flatMap((cut) => JSON.parse(cut.source_refs_json) as FrozenInputCut['refs'])],
    currentCutDigest: latest?.cut_digest ?? inputCutDigest,
    ...(latest === undefined
      ? initialCut.nativeRequest === undefined
        ? {}
        : { nativeRequest: initialCut.nativeRequest }
      : latest.native_request_json === null
        ? {}
        : { nativeRequest: JSON.parse(latest.native_request_json) as NonNullable<FrozenInputCut['nativeRequest']> }),
  };
}

export interface ExecutionRow {
  execution_id: string;
  invocation_id: string;
  user_id: string;
  problem_id: string;
  caller_key: string;
  request_id: string;
  revision: number;
  state: ActionExecution['state'];
  step_cursor: number;
  outcome_state: ActionExecution['outcomeState'];
  outcome_evidence_source_revision_id: string | null;
  outcome_evidence_span_id: string | null;
  output_source_id: string | null;
  output_source_revision_id: string | null;
  observation_request_ref: string | null;
  failure_code: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  terminal_at_ms: number | null;
}

export interface FrozenExecutionRow extends ExecutionRow {
  input_cut_json: string;
  input_cut_digest: string;
  permission_id: string;
  permission_generation: number;
  restore_epoch: number;
  deletion_generation: number;
  method_version: string;
  method_digest: string;
  graph_json: string;
  budget_json: string;
  model_snapshot_json: string | null;
  claim_token: string | null;
  purpose: 'TASK' | 'TRAIN' | 'EVALUATE';
  method_kind: 'BUILTIN_BASELINE' | 'LEARNED' | 'TEMPORARY';
  capability_revision_id: string | null;
  training_permit_id: string | null;
  experiment_permit_id: string | null;
}

export function decodeFrozenActionExecution(db: SqliteDatabase, row: FrozenExecutionRow, execution: ActionExecution): FrozenActionExecution {
  return {
    ...execution,
    purpose: row.purpose,
    methodKind: row.method_kind,
    capabilityRevisionId: row.capability_revision_id,
    trainingPermitId: row.training_permit_id,
    experimentPermitId: row.experiment_permit_id,
    ...readActionInputCut(db, row.execution_id, row.input_cut_json, row.input_cut_digest),
    inputCutDigest: row.input_cut_digest,
    permissionId: row.permission_id,
    permissionGeneration: row.permission_generation,
    restoreEpoch: row.restore_epoch,
    deletionGeneration: row.deletion_generation,
    methodVersion: row.method_version,
    methodDigest: row.method_digest,
    graphJson: row.graph_json,
    budgetJson: row.budget_json,
    modelSnapshot: row.model_snapshot_json === null ? null : (JSON.parse(row.model_snapshot_json) as ActionModelSnapshot),
    claimToken: row.claim_token,
  };
}

export function decodeActionExecution(db: SqliteDatabase, row: ExecutionRow): ActionExecution {
  return {
    executionId: row.execution_id,
    invocationId: row.invocation_id,
    userId: row.user_id,
    problemId: row.problem_id,
    callerKey: row.caller_key,
    requestId: row.request_id,
    revision: row.revision,
    state: row.state,
    stepCursor: row.step_cursor,
    outcomeState:
      row.outcome_evidence_source_revision_id !== null &&
      row.outcome_evidence_span_id !== null &&
      sourceExactRefAvailable(db, { sourceRevisionId: row.outcome_evidence_source_revision_id, evidenceSpanId: row.outcome_evidence_span_id }, row.user_id)
        ? row.outcome_state
        : 'UNKNOWN',
    outputSourceId: row.output_source_id,
    outputSourceRevisionId: row.output_source_revision_id,
    observationRequestRef: row.observation_request_ref,
    failureCode: row.failure_code,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    terminalAtMs: row.terminal_at_ms,
  };
}
