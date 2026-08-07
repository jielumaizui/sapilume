import type { LifecycleOperation, LifecycleParticipant, ParticipantResult } from '../../modules/data-lifecycle/data-lifecycle.js';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type { SourceLibraryRow } from './read-model-contract.js';
import type { ReadModelProjectionChange, ReadModelStore } from './read-model-store.js';

interface SourceProjectionRow {
  source_id: string;
  project_id: string | null;
  source_kind: 'AGENT_CONVERSATION' | 'MANUAL_FILE';
  source_generation: number;
  source_created_at_ms: number;
  source_revision_id: string | null;
  revision_seq: number | null;
  revision_kind: string | null;
  received_at_ms: number | null;
}

interface SourceRow {
  source_id: string;
  project_id: string;
  source_kind: 'AGENT_CONVERSATION' | 'MANUAL_FILE';
  latest_revision_id: string;
  latest_revision_seq: number;
  latest_revision_kind: string;
  received_at_ms: number;
  evidence_span_count: number;
  referenced_operation_count: number;
  coverage_state: 'WAITING' | 'PROCESSED' | 'FAILED';
  row_updated_at_ms: number;
}

function sourceIsNotDeleted(sourceIdExpression: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM dl_deletion_tombstones AS tombstone
    WHERE tombstone.target_type = 'source' AND tombstone.source_id = ${sourceIdExpression}
  )`;
}

export class SourceLibraryReadModel implements LifecycleParticipant {
  readonly participantId = 'source-library-read-model';

  constructor(
    private readonly db: SqliteDatabase,
    private readonly store: ReadModelStore | null = null,
  ) {}

  applySource(sourceId: string, nowMs = Date.now()): readonly ReadModelProjectionChange[] {
    const previous = this.db.get<{ project_id: string }>(
      'SELECT project_id FROM app_source_library_rows WHERE source_id = ?',
      sourceId,
    );
    const source = this.db.get<SourceProjectionRow>(
      `SELECT source.source_id, source.project_id, source.source_kind, source.source_generation,
              source.created_at_ms AS source_created_at_ms,
              revision.source_revision_id, revision.revision_seq, revision.revision_kind,
              revision.received_at_ms
       FROM se_sources AS source
       LEFT JOIN se_source_revisions AS revision
         ON revision.source_revision_id = (
           SELECT source_revision_id FROM se_source_revisions
           WHERE source_id = source.source_id ORDER BY revision_seq DESC LIMIT 1
         )
       WHERE source.source_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM dl_deletion_tombstones AS tombstone
           WHERE tombstone.target_type = 'source' AND tombstone.source_id = source.source_id
         )`,
      sourceId,
    );
    if (
      source === undefined ||
      source.project_id === null ||
      source.source_revision_id === null ||
      source.revision_seq === null ||
      source.revision_kind === null ||
      source.received_at_ms === null
    ) {
      this.db.run('DELETE FROM app_source_library_rows WHERE source_id = ?', sourceId);
      return previous === undefined
        ? []
        : [{ projectId: previous.project_id, entityId: sourceId, kind: 'delete' }];
    }
    const evidenceSpanCount = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM se_evidence_spans AS span
       JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
       WHERE revision.source_id = ?`,
      sourceId,
    )?.n ?? 0;
    const referencedOperationCount = this.db.get<{ n: number }>(
      `SELECT COUNT(DISTINCT operation.operation_id) AS n
       FROM cg_operations AS operation
       JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = trigger.source_revision_id
       WHERE revision.source_id = ?`,
      sourceId,
    )?.n ?? 0;
    const completed = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM cg_operations AS operation
       JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = trigger.source_revision_id
       WHERE revision.source_id = ? AND operation.state = 'completed'`,
      sourceId,
    )?.n ?? 0;
    const failed = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM cg_operations AS operation
       JOIN cg_triggers AS trigger ON trigger.trigger_id = operation.trigger_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = trigger.source_revision_id
       WHERE revision.source_id = ? AND operation.state = 'failed'`,
      sourceId,
    )?.n ?? 0;
    const coverageState = completed > 0 ? 'PROCESSED' : failed > 0 ? 'FAILED' : 'WAITING';
    this.db.run(
      `INSERT INTO app_source_library_rows (
         source_id, project_id, source_kind, latest_revision_id, latest_revision_seq,
         latest_revision_kind, received_at_ms, source_generation, evidence_span_count,
         referenced_operation_count, coverage_state, row_updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET
         project_id = excluded.project_id, source_kind = excluded.source_kind,
         latest_revision_id = excluded.latest_revision_id, latest_revision_seq = excluded.latest_revision_seq,
         latest_revision_kind = excluded.latest_revision_kind, received_at_ms = excluded.received_at_ms,
         source_generation = excluded.source_generation, evidence_span_count = excluded.evidence_span_count,
         referenced_operation_count = excluded.referenced_operation_count,
         coverage_state = excluded.coverage_state, row_updated_at_ms = excluded.row_updated_at_ms`,
      source.source_id,
      source.project_id,
      source.source_kind,
      source.source_revision_id,
      source.revision_seq,
      source.revision_kind,
      source.received_at_ms,
      source.source_generation,
      evidenceSpanCount,
      referencedOperationCount,
      coverageState,
      nowMs,
    );
    return [{ projectId: source.project_id, entityId: source.source_id, kind: 'upsert' }];
  }

  list(input: {
    projectId: string;
    limit: number;
    cursor: { receivedAtMs: number; sourceId: string } | null;
    sourceKind: 'AGENT_CONVERSATION' | 'MANUAL_FILE' | null;
    coverageState: 'WAITING' | 'PROCESSED' | 'FAILED' | null;
  }): SourceLibraryRow[] {
    const predicates = ['row.project_id = ?', sourceIsNotDeleted('row.source_id')];
    const parameters: Array<string | number> = [input.projectId];
    if (input.sourceKind !== null) {
      predicates.push('source_kind = ?');
      parameters.push(input.sourceKind);
    }
    if (input.coverageState !== null) {
      predicates.push('coverage_state = ?');
      parameters.push(input.coverageState);
    }
    if (input.cursor !== null) {
      predicates.push('(received_at_ms < ? OR (received_at_ms = ? AND source_id < ?))');
      parameters.push(input.cursor.receivedAtMs, input.cursor.receivedAtMs, input.cursor.sourceId);
    }
    parameters.push(input.limit);
    return this.db.all<SourceRow>(
      `SELECT source_id, project_id, source_kind, latest_revision_id, latest_revision_seq,
              latest_revision_kind, received_at_ms, evidence_span_count,
              referenced_operation_count, coverage_state, row_updated_at_ms
       FROM app_source_library_rows AS row WHERE ${predicates.join(' AND ')}
       ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
      ...parameters,
    ).map((row) => ({
      sourceId: row.source_id,
      projectId: row.project_id,
      sourceKind: row.source_kind,
      latestRevisionId: row.latest_revision_id,
      latestRevisionSeq: row.latest_revision_seq,
      latestRevisionKind: row.latest_revision_kind,
      receivedAtMs: row.received_at_ms,
      evidenceSpanCount: row.evidence_span_count,
      referencedOperationCount: row.referenced_operation_count,
      coverageState: row.coverage_state,
    }));
  }

  row(sourceId: string, projectId: string): SourceLibraryRow | null {
    const row = this.db.get<SourceRow>(
      `SELECT source_id, project_id, source_kind, latest_revision_id, latest_revision_seq,
              latest_revision_kind, received_at_ms, evidence_span_count,
              referenced_operation_count, coverage_state, row_updated_at_ms
       FROM app_source_library_rows AS row
       WHERE row.source_id = ? AND row.project_id = ? AND ${sourceIsNotDeleted('row.source_id')}`,
      sourceId,
      projectId,
    );
    return row === undefined
      ? null
      : {
          sourceId: row.source_id,
          projectId: row.project_id,
          sourceKind: row.source_kind,
          latestRevisionId: row.latest_revision_id,
          latestRevisionSeq: row.latest_revision_seq,
          latestRevisionKind: row.latest_revision_kind,
          receivedAtMs: row.received_at_ms,
          evidenceSpanCount: row.evidence_span_count,
          referencedOperationCount: row.referenced_operation_count,
          coverageState: row.coverage_state,
        };
  }

  supports(operation: LifecycleOperation): boolean {
    return operation.operationKind === 'DELETE_SOURCE';
  }

  apply(operation: LifecycleOperation): ParticipantResult {
    if (!this.supports(operation)) throw new Error('unsupported read-model lifecycle operation');
    const removed = operation.targetIdentityKind === 'SOURCE_ID'
      ? this.db.all<{ source_id: string; project_id: string }>(
          'SELECT source_id, project_id FROM app_source_library_rows WHERE source_id = ?',
          operation.sourceId,
        )
      : operation.targetIdentityKind === 'TURN_SCOPED'
        ? this.db.all<{ source_id: string; project_id: string }>(
            `SELECT row.source_id, row.project_id FROM app_source_library_rows AS row
             JOIN se_sources AS source ON source.source_id = row.source_id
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
          )
        : [];
    if (operation.targetIdentityKind === 'SOURCE_ID') {
      this.db.run('DELETE FROM app_source_library_rows WHERE source_id = ?', operation.sourceId);
    } else if (operation.targetIdentityKind === 'TURN_SCOPED') {
      this.db.run(
        `DELETE FROM app_source_library_rows
         WHERE source_id IN (
           SELECT source.source_id FROM se_sources AS source
           JOIN se_conversation_sources AS conversation ON conversation.source_id = source.source_id
           WHERE conversation.turn_id = ? AND conversation.agent_registration_id = ?
             AND conversation.connector_installation_id = ? AND conversation.native_session_id = ?
             AND conversation.native_turn_id = ? AND source.project_id = ?
         )`,
        operation.conversation.turnId,
        operation.conversation.agentRegistrationId,
        operation.conversation.connectorInstallationId,
        operation.conversation.nativeSessionId,
        operation.conversation.nativeTurnId,
        operation.conversation.projectId,
      );
    }
    this.store?.recordAppliedProjectionChanges({
      space: 'sources',
      entityKind: 'SOURCE',
      entityId: operation.operationId,
      appliedAtMs: Date.now(),
      changes: removed.map((row) => ({ projectId: row.project_id, entityId: row.source_id, kind: 'delete' })),
    });
    return { outcome: 'APPLIED' };
  }
}
