import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type { SourceLibraryRow } from './read-model-contract.js';
import type { ReadModelProjectionChange } from './read-model-store.js';

interface SourceRow {
  source_id: string;
  source_kind: SourceLibraryRow['sourceKind'];
  latest_revision_id: string;
  latest_revision_seq: number;
  latest_revision_kind: string;
  display_name: string | null;
  folder_id: string | null;
  folder_path: string | null;
  organization_revision: number;
  received_at_ms: number;
  source_generation: number;
  lifecycle_state: SourceLibraryRow['lifecycleState'];
  evidence_span_count: number;
  referenced_operation_count: number;
  coverage_state: SourceLibraryRow['coverageState'];
}

/** Rebuildable global Sources projection; SourceEvidence remains truth. */
export class SourceLibraryReadModel {
  constructor(private readonly db: SqliteDatabase) {}

  applySource(sourceId: string, nowMs = Date.now()): readonly ReadModelProjectionChange[] {
    const source = this.db.get<{
      source_id: string;
      source_kind: SourceLibraryRow['sourceKind'];
      source_generation: number;
      lifecycle_state: SourceLibraryRow['lifecycleState'];
      display_name: string | null;
      folder_id: string | null;
      folder_path: string | null;
      organization_revision: number;
      source_revision_id: string | null;
      revision_seq: number | null;
      revision_kind: string | null;
      committed_at_ms: number | null;
    }>(
      `WITH RECURSIVE folder_chain(folder_id, parent_folder_id, path) AS (
         SELECT folder.folder_id, folder.parent_folder_id, folder.display_name
         FROM se_source_folders AS folder
         JOIN se_source_organizations AS owner ON owner.folder_id = folder.folder_id
         WHERE owner.source_id = ?
         UNION ALL
         SELECT parent.folder_id, parent.parent_folder_id, parent.display_name || ' / ' || child.path
         FROM se_source_folders AS parent
         JOIN folder_chain AS child ON child.parent_folder_id = parent.folder_id
       )
       SELECT source.source_id, source.source_kind, source.source_generation,
              source.lifecycle_state, organization.display_name,
              organization.folder_id, organization.organization_revision,
              (SELECT path FROM folder_chain WHERE parent_folder_id IS NULL) AS folder_path,
              revision.source_revision_id, revision.revision_seq,
              revision.revision_kind, revision.committed_at_ms
       FROM se_sources AS source
       JOIN se_source_organizations AS organization ON organization.source_id = source.source_id
       LEFT JOIN se_source_revisions AS revision ON revision.source_revision_id = (
         SELECT source_revision_id FROM se_source_revisions
         WHERE source_id = source.source_id ORDER BY revision_seq DESC LIMIT 1
       )
       WHERE source.source_id = ?`,
      sourceId,
      sourceId,
    );
    if (
      source === undefined || source.source_revision_id === null ||
      source.revision_seq === null || source.revision_kind === null ||
      source.committed_at_ms === null
    ) {
      const deleted = this.db.run('DELETE FROM app_source_library_rows WHERE source_id = ?', sourceId);
      return deleted.changes === 0 ? [] : [{ entityId: sourceId, kind: 'delete' }];
    }
    const counts = this.db.get<{
      evidence_span_count: number;
      referenced_operation_count: number;
      completed_count: number;
      failed_count: number;
    }>(
      `WITH source_operations AS (
         SELECT operation.operation_id, operation.state
         FROM cg_triggers AS trigger
         JOIN se_source_revisions AS trigger_revision
           ON trigger_revision.source_revision_id = trigger.source_revision_id
         JOIN cg_operations AS operation ON operation.trigger_id = trigger.trigger_id
         WHERE trigger_revision.source_id = ?
       )
       SELECT
         (SELECT COUNT(*) FROM se_evidence_spans AS span
          JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
          JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
          WHERE revision.source_id = ?) AS evidence_span_count,
         COUNT(*) AS referenced_operation_count,
         COALESCE(SUM(CASE WHEN state = 'completed' THEN 1 ELSE 0 END), 0) AS completed_count,
         COALESCE(SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END), 0) AS failed_count
       FROM source_operations`,
      sourceId,
      sourceId,
    );
    const coverageState = (counts?.completed_count ?? 0) > 0
      ? 'PROCESSED'
      : (counts?.failed_count ?? 0) > 0 ? 'FAILED' : 'WAITING';
    this.db.run(
      `INSERT INTO app_source_library_rows (
         source_id, source_kind, latest_revision_id, latest_revision_seq,
         latest_revision_kind, display_name, received_at_ms, source_generation,
         folder_id, folder_path, organization_revision,
         lifecycle_state, evidence_span_count, referenced_operation_count,
         coverage_state, row_updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET
         source_kind = excluded.source_kind,
         latest_revision_id = excluded.latest_revision_id,
         latest_revision_seq = excluded.latest_revision_seq,
         latest_revision_kind = excluded.latest_revision_kind,
         display_name = excluded.display_name,
         folder_id = excluded.folder_id,
         folder_path = excluded.folder_path,
         organization_revision = excluded.organization_revision,
         received_at_ms = excluded.received_at_ms,
         source_generation = excluded.source_generation,
         lifecycle_state = excluded.lifecycle_state,
         evidence_span_count = excluded.evidence_span_count,
         referenced_operation_count = excluded.referenced_operation_count,
         coverage_state = excluded.coverage_state,
         row_updated_at_ms = excluded.row_updated_at_ms`,
      source.source_id,
      source.source_kind,
      source.source_revision_id,
      source.revision_seq,
      source.revision_kind,
      source.display_name,
      source.committed_at_ms,
      source.source_generation,
      source.folder_id,
      source.folder_path,
      source.organization_revision,
      source.lifecycle_state,
      counts?.evidence_span_count ?? 0,
      counts?.referenced_operation_count ?? 0,
      coverageState,
      nowMs,
    );
    return [{ entityId: sourceId, kind: 'upsert' }];
  }

  list(input: {
    limit: number;
    cursor: { receivedAtMs: number; sourceId: string } | null;
    sourceKind: SourceLibraryRow['sourceKind'] | null;
    coverageState: SourceLibraryRow['coverageState'] | null;
    folderId: string | null;
  }): SourceLibraryRow[] {
    const predicates: string[] = [];
    const parameters: Array<string | number> = [];
    if (input.sourceKind !== null) {
      predicates.push('source_kind = ?');
      parameters.push(input.sourceKind);
    }
    if (input.coverageState !== null) {
      predicates.push('coverage_state = ?');
      parameters.push(input.coverageState);
    }
    if (input.folderId !== null) {
      predicates.push('folder_id = ?');
      parameters.push(input.folderId);
    }
    if (input.cursor !== null) {
      predicates.push('(received_at_ms < ? OR (received_at_ms = ? AND source_id < ?))');
      parameters.push(input.cursor.receivedAtMs, input.cursor.receivedAtMs, input.cursor.sourceId);
    }
    parameters.push(input.limit);
    return this.db.all<SourceRow>(
      `SELECT source_id, source_kind, latest_revision_id, latest_revision_seq,
              latest_revision_kind, display_name, folder_id, folder_path,
              organization_revision, received_at_ms, source_generation,
              lifecycle_state, evidence_span_count, referenced_operation_count, coverage_state
       FROM app_source_library_rows
       ${predicates.length === 0 ? '' : `WHERE ${predicates.join(' AND ')}`}
       ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
      ...parameters,
    ).map(toSourceRow);
  }

  row(sourceId: string): SourceLibraryRow | null {
    const row = this.db.get<SourceRow>(
      `SELECT source_id, source_kind, latest_revision_id, latest_revision_seq,
              latest_revision_kind, display_name, folder_id, folder_path,
              organization_revision, received_at_ms, source_generation,
              lifecycle_state, evidence_span_count, referenced_operation_count, coverage_state
       FROM app_source_library_rows WHERE source_id = ?`,
      sourceId,
    );
    return row === undefined ? null : toSourceRow(row);
  }
}

function toSourceRow(row: SourceRow): SourceLibraryRow {
  return {
    sourceId: row.source_id,
    sourceKind: row.source_kind,
    latestRevisionId: row.latest_revision_id,
    latestRevisionSeq: row.latest_revision_seq,
    latestRevisionKind: row.latest_revision_kind,
    displayName: row.display_name,
    folderId: row.folder_id,
    folderPath: row.folder_path,
    organizationRevision: row.organization_revision,
    receivedAtMs: row.received_at_ms,
    sourceGeneration: row.source_generation,
    lifecycleState: row.lifecycle_state,
    evidenceSpanCount: row.evidence_span_count,
    referencedOperationCount: row.referenced_operation_count,
    coverageState: row.coverage_state,
  };
}
