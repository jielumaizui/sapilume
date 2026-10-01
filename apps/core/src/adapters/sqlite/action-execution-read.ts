import type { ActionExecution } from '../../modules/action/action-contract.js';
import type { SqliteDatabase } from './database.js';
import { sourceExactRefAvailable } from './source-capability-lineage.js';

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
