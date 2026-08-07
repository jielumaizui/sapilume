import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type { LifecycleOperation, LifecycleParticipant, ParticipantResult } from '../../modules/data-lifecycle/data-lifecycle.js';
import type { WorkshopRow } from './read-model-contract.js';
import type { ReadModelProjectionChange, ReadModelStore } from './read-model-store.js';

interface WorkshopProjectionRow {
  operation_id: string;
  project_id: string | null;
  state: string;
  final_result: string | null;
  detail_code: string | null;
  result_revision_id: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

/**
 * A workshop row is a projection, never a deletion authority.  Read paths
 * must therefore re-check the barrier even when its lifecycle participant has
 * not yet run (or has permanently failed).
 */
function operationHasNoDeletedSource(operationIdExpression: string): string {
  return `NOT EXISTS (
    SELECT 1
    FROM cg_operations AS operation
    JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
    JOIN se_source_revisions AS source_revision
      ON source_revision.source_revision_id = trigger.source_revision_id
    JOIN dl_deletion_tombstones AS tombstone
      ON tombstone.target_type = 'source' AND tombstone.source_id = source_revision.source_id
    WHERE operation.operation_id = ${operationIdExpression}
  ) AND NOT EXISTS (
    SELECT 1
    FROM cg_operations AS operation
    JOIN cg_revision_evidence AS evidence
      ON evidence.cognitive_revision_id = operation.result_revision_id
    JOIN se_source_revisions AS source_revision
      ON source_revision.source_revision_id = evidence.source_revision_id
    JOIN dl_deletion_tombstones AS tombstone
      ON tombstone.target_type = 'source' AND tombstone.source_id = source_revision.source_id
    WHERE operation.operation_id = ${operationIdExpression}
  )`;
}

export class CognitionWorkshopReadModel implements LifecycleParticipant {
  readonly participantId = 'cognition-workshop-read-model';
  constructor(
    private readonly db: SqliteDatabase,
    private readonly store: ReadModelStore | null = null,
  ) {}

  applyOperation(operationId: string, nowMs = Date.now()): readonly ReadModelProjectionChange[] {
    const previous = this.db.get<{ project_id: string }>(
      'SELECT project_id FROM app_cognition_workshop_rows WHERE operation_id = ?',
      operationId,
    );
    const row = this.db.get<WorkshopProjectionRow>(
      `SELECT operation.operation_id,
              COALESCE(command.project_id, source_revision.project_id) AS project_id,
              operation.state, command.final_result,
              COALESCE(command.final_detail_code, operation.failure_code, operation.last_error_code) AS detail_code,
              operation.result_revision_id, operation.created_at_ms, operation.updated_at_ms
       FROM cg_operations AS operation
       JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
       LEFT JOIN cg_explicit_commands AS command ON command.operation_id = operation.operation_id
       LEFT JOIN se_source_revisions AS source_revision ON source_revision.source_revision_id = trigger.source_revision_id
       WHERE operation.operation_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM cg_triggers AS source_trigger
           JOIN se_source_revisions AS source_revision
             ON source_revision.source_revision_id = source_trigger.source_revision_id
           JOIN dl_deletion_tombstones AS tombstone
             ON tombstone.target_type = 'source' AND tombstone.source_id = source_revision.source_id
           WHERE source_trigger.trigger_id = operation.trigger_id
         )
         AND NOT EXISTS (
           SELECT 1 FROM cg_revision_evidence AS evidence
           JOIN se_source_revisions AS result_revision
             ON result_revision.source_revision_id = evidence.source_revision_id
           JOIN dl_deletion_tombstones AS tombstone
             ON tombstone.target_type = 'source' AND tombstone.source_id = result_revision.source_id
           WHERE evidence.cognitive_revision_id = operation.result_revision_id
         )`,
      operationId,
    );
    if (row === undefined || row.project_id === null) {
      this.db.run('DELETE FROM app_cognition_workshop_rows WHERE operation_id = ?', operationId);
      return previous === undefined
        ? []
        : [{ projectId: previous.project_id, entityId: operationId, kind: 'delete' }];
    }
    this.db.run(
      `INSERT INTO app_cognition_workshop_rows (
         operation_id, project_id, state, final_result, detail_code, result_revision_id,
         created_at_ms, updated_at_ms, row_updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(operation_id) DO UPDATE SET
         project_id = excluded.project_id, state = excluded.state, final_result = excluded.final_result,
         detail_code = excluded.detail_code, result_revision_id = excluded.result_revision_id,
         created_at_ms = excluded.created_at_ms, updated_at_ms = excluded.updated_at_ms,
         row_updated_at_ms = excluded.row_updated_at_ms`,
      row.operation_id,
      row.project_id,
      row.state,
      row.final_result,
      row.detail_code,
      row.result_revision_id,
      row.created_at_ms,
      row.updated_at_ms,
      nowMs,
    );
    return [{ projectId: row.project_id, entityId: row.operation_id, kind: 'upsert' }];
  }

  list(input: {
    projectId: string;
    limit: number;
    cursor: { createdAtMs: number; operationId: string } | null;
    states: readonly string[];
  }): WorkshopRow[] {
    const predicates = ['row.project_id = ?', operationHasNoDeletedSource('row.operation_id')];
    const parameters: Array<string | number> = [input.projectId];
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
      `SELECT operation_id, project_id, state, final_result, detail_code, result_revision_id,
              created_at_ms, updated_at_ms
       FROM app_cognition_workshop_rows AS row WHERE ${predicates.join(' AND ')}
       ORDER BY created_at_ms DESC, operation_id DESC LIMIT ?`,
      ...parameters,
    ).map((row) => ({
      operationId: row.operation_id,
      projectId: row.project_id!,
      state: row.state,
      finalResult: row.final_result,
      detailCode: row.detail_code,
      resultRevisionId: row.result_revision_id,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
    }));
  }

  row(operationId: string, projectId: string): WorkshopRow | null {
    const row = this.db.get<WorkshopProjectionRow>(
      `SELECT operation_id, project_id, state, final_result, detail_code, result_revision_id,
              created_at_ms, updated_at_ms
       FROM app_cognition_workshop_rows AS row
       WHERE row.operation_id = ? AND row.project_id = ?
         AND ${operationHasNoDeletedSource('row.operation_id')}`,
      operationId,
      projectId,
    );
    return row === undefined || row.project_id === null
      ? null
      : {
          operationId: row.operation_id,
          projectId: row.project_id,
          state: row.state,
          finalResult: row.final_result,
          detailCode: row.detail_code,
          resultRevisionId: row.result_revision_id,
          createdAtMs: row.created_at_ms,
          updatedAtMs: row.updated_at_ms,
        };
  }

  supports(operation: LifecycleOperation): boolean {
    return operation.operationKind === 'DELETE_SOURCE';
  }

  apply(operation: LifecycleOperation): ParticipantResult {
    if (!this.supports(operation)) throw new Error('unsupported read-model lifecycle operation');
    const sourceIds = operation.targetIdentityKind === 'SOURCE_ID'
      ? [operation.sourceId]
      : operation.targetIdentityKind === 'TURN_SCOPED'
        ? this.db.all<{ source_id: string }>(
            `SELECT source.source_id FROM se_sources AS source
             JOIN se_conversation_sources AS conversation ON conversation.source_id = source.source_id
             WHERE conversation.turn_id = ? AND conversation.agent_registration_id = ?
               AND conversation.connector_installation_id = ? AND conversation.native_session_id = ?
               AND conversation.native_turn_id = ? AND source.project_id = ?`,
            operation.conversation.turnId,
            operation.conversation.agentRegistrationId,
            operation.conversation.connectorInstallationId,
            operation.conversation.nativeSessionId,
            operation.conversation.nativeTurnId,
            operation.conversation.projectId,
          ).map((row) => row.source_id)
        : [];
    const removed: ReadModelProjectionChange[] = [];
    for (const sourceId of sourceIds) {
      const rows = this.db.all<{ operation_id: string; project_id: string }>(
        `SELECT operation_id, project_id FROM app_cognition_workshop_rows
         WHERE operation_id IN (
           SELECT operation.operation_id FROM cg_operations AS operation
           JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
           LEFT JOIN se_source_revisions AS trigger_revision
             ON trigger_revision.source_revision_id = trigger.source_revision_id
           LEFT JOIN cg_revision_evidence AS evidence
             ON evidence.cognitive_revision_id = operation.result_revision_id
           LEFT JOIN se_source_revisions AS result_revision
             ON result_revision.source_revision_id = evidence.source_revision_id
           WHERE trigger_revision.source_id = ? OR result_revision.source_id = ?
         )`,
        sourceId,
        sourceId,
      );
      this.db.run(
        `DELETE FROM app_cognition_workshop_rows
         WHERE operation_id IN (
           SELECT operation.operation_id FROM cg_operations AS operation
           JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
           LEFT JOIN se_source_revisions AS trigger_revision
             ON trigger_revision.source_revision_id = trigger.source_revision_id
           LEFT JOIN cg_revision_evidence AS evidence
             ON evidence.cognitive_revision_id = operation.result_revision_id
           LEFT JOIN se_source_revisions AS result_revision
             ON result_revision.source_revision_id = evidence.source_revision_id
           WHERE trigger_revision.source_id = ? OR result_revision.source_id = ?
         )`,
        sourceId,
        sourceId,
      );
      removed.push(...rows.map((row) => ({ projectId: row.project_id, entityId: row.operation_id, kind: 'delete' as const })));
    }
    const latestByEntity = new Map(removed.map((change) => [change.projectId + '\u0000' + change.entityId, change]));
    this.store?.recordAppliedProjectionChanges({
      space: 'workshop',
      entityKind: 'OPERATION',
      entityId: operation.operationId,
      appliedAtMs: Date.now(),
      changes: [...latestByEntity.values()],
    });
    return { outcome: 'APPLIED' };
  }
}
