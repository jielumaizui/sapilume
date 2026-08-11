import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import {
  CognitionOperationStateSchema,
  CognitionStateCorrupt,
  ExplicitCommandResultSchema,
  type CognitionOperationState,
} from '../../modules/cognition/cognition-contract.js';
import {
  cognitionWorkshopOperationReasonCode,
} from '../../modules/cognition/cognition-workshop-contract.js';
import type { WorkshopRow } from './read-model-contract.js';
import type { ReadModelProjectionChange } from './read-model-store.js';

interface WorkshopProjectionRow {
  operation_id: string;
  state: string;
  final_result: string | null;
  detail_code: string | null;
  result_revision_id: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

/** Rebuildable global Workshop projection; Cognition remains truth. */
export class CognitionWorkshopReadModel {
  constructor(private readonly db: SqliteDatabase) {}

  applyOperation(operationId: string, nowMs = Date.now()): readonly ReadModelProjectionChange[] {
    const row = this.db.get<WorkshopProjectionRow>(
      `SELECT operation.operation_id, operation.state, command.final_result,
              COALESCE(command.final_detail_code, operation.failure_code, operation.last_error_code) AS detail_code,
              operation.result_revision_id, operation.created_at_ms, operation.updated_at_ms
       FROM cg_operations AS operation
       LEFT JOIN cg_explicit_commands AS command ON command.operation_id = operation.operation_id
       WHERE operation.operation_id = ?`,
      operationId,
    );
    if (row === undefined) {
      const deleted = this.db.run(
        'DELETE FROM app_cognition_workshop_rows WHERE operation_id = ?',
        operationId,
      );
      return deleted.changes === 0 ? [] : [{ entityId: operationId, kind: 'delete' }];
    }
    this.db.run(
      `INSERT INTO app_cognition_workshop_rows (
         operation_id, state, final_result, detail_code, result_revision_id,
         created_at_ms, updated_at_ms, row_updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(operation_id) DO UPDATE SET
         state = excluded.state,
         final_result = excluded.final_result,
         detail_code = excluded.detail_code,
         result_revision_id = excluded.result_revision_id,
         created_at_ms = excluded.created_at_ms,
         updated_at_ms = excluded.updated_at_ms,
         row_updated_at_ms = excluded.row_updated_at_ms`,
      row.operation_id,
      row.state,
      row.final_result,
      row.detail_code,
      row.result_revision_id,
      row.created_at_ms,
      row.updated_at_ms,
      nowMs,
    );
    return [{ entityId: operationId, kind: 'upsert' }];
  }

  list(input: {
    limit: number;
    cursor: { createdAtMs: number; operationId: string } | null;
    snapshotHighRowId: string;
    states: readonly CognitionOperationState[];
  }): WorkshopRow[] {
    const predicates = ['rowid <= CAST(? AS INTEGER)'];
    const parameters: Array<string | number> = [input.snapshotHighRowId];
    if (input.states.length > 0) {
      predicates.push(`state IN (${input.states.map(() => '?').join(', ')})`);
      parameters.push(...input.states);
    }
    if (input.cursor !== null) {
      predicates.push('(created_at_ms < ? OR (created_at_ms = ? AND operation_id < ?))');
      parameters.push(input.cursor.createdAtMs, input.cursor.createdAtMs, input.cursor.operationId);
    }
    parameters.push(input.limit);
    return this.db.all<WorkshopProjectionRow>(
      `SELECT operation_id, state, final_result, detail_code, result_revision_id,
              created_at_ms, updated_at_ms
       FROM app_cognition_workshop_rows
       ${predicates.length === 0 ? '' : `WHERE ${predicates.join(' AND ')}`}
       ORDER BY created_at_ms DESC, operation_id DESC LIMIT ?`,
      ...parameters,
    ).map(toWorkshopRow);
  }

  snapshotHighRowId(): string {
    return this.db.get<{ high_row_id: string }>(
      `SELECT CAST(COALESCE(MAX(rowid), 0) AS TEXT) AS high_row_id
       FROM app_cognition_workshop_rows`,
    )?.high_row_id ?? '0';
  }

  row(operationId: string): WorkshopRow | null {
    const row = this.db.get<WorkshopProjectionRow>(
      `SELECT operation_id, state, final_result, detail_code, result_revision_id,
              created_at_ms, updated_at_ms
       FROM app_cognition_workshop_rows WHERE operation_id = ?`,
      operationId,
    );
    return row === undefined ? null : toWorkshopRow(row);
  }
}

function toWorkshopRow(row: WorkshopProjectionRow): WorkshopRow {
  const state = CognitionOperationStateSchema.safeParse(row.state);
  const finalResult = row.final_result === null
    ? null
    : ExplicitCommandResultSchema.safeParse(row.final_result);
  if (!state.success || (finalResult !== null && !finalResult.success)) {
    throw new CognitionStateCorrupt();
  }
  return {
    operationId: row.operation_id,
    state: state.data,
    finalResult: finalResult?.data ?? null,
    detailCode: cognitionWorkshopOperationReasonCode(row.detail_code),
    resultRevisionId: row.result_revision_id,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}
