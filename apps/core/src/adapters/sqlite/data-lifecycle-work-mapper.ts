import {
  type AgentRunDeletionOperation,
  type DeletionWork,
  DataLifecycleStateCorrupt,
  type SourceDeletionOperation,
} from '../../modules/data-lifecycle/data-lifecycle.js';

export interface DataLifecycleWorkRow {
  operation_id: string;
  participant_name: string;
  attempts: number;
  operation_kind: string;
  source_id: string | null;
  deletion_generation: number | null;
  source_generation: number | null;
  target_key: string;
  agent_run_id: string | null;
  request_fingerprint: string | null;
  status: string;
}

export function deletionWorkFromRow(row: DataLifecycleWorkRow): DeletionWork {
  if (row.operation_kind === 'DELETE_AGENT_RUN') {
    if (
      row.agent_run_id === null ||
      row.request_fingerprint === null ||
      row.deletion_generation === null ||
      !['WAITING', 'PARTIAL', 'FAILED', 'COMPLETED'].includes(row.status)
    ) {
      throw new DataLifecycleStateCorrupt();
    }
    return {
      kind: 'AGENT_RUN',
      operation: {
        operationId: row.operation_id,
        runId: row.agent_run_id,
        runKey: row.target_key,
        requestFingerprint: row.request_fingerprint,
        deletionGeneration: row.deletion_generation,
        status: row.status as AgentRunDeletionOperation['status'],
      },
      participantName: row.participant_name,
      attempts: row.attempts,
    };
  }
  if (
    !['DELETE_SOURCE_KEEP_COGNITION', 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'].includes(row.operation_kind) ||
    row.source_id === null ||
    row.deletion_generation === null ||
    row.source_generation === null
  ) {
    throw new DataLifecycleStateCorrupt();
  }
  return {
    kind: 'SOURCE',
    operation: {
      operationId: row.operation_id,
      operationKind: row.operation_kind as SourceDeletionOperation['operationKind'],
      sourceId: row.source_id,
      deletionGeneration: row.deletion_generation,
      sourceGeneration: row.source_generation,
    },
    participantName: row.participant_name,
    attempts: row.attempts,
  };
}
