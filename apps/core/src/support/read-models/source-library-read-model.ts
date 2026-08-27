import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type { SourceLibraryRow } from './read-model-contract.js';

interface SourceRow {
  source_id: string;
  source_kind: SourceLibraryRow['sourceKind'];
  origin_agent_id: string | null;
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

export interface SourceLibrarySelection {
  readonly cte: (ids: readonly string[], jsonPayload: string) => { readonly sql: string; readonly parameters: readonly string[] };
  readonly membership: (ids: readonly string[], jsonPayload: string) => { readonly sql: string; readonly parameters: readonly string[] };
}

export const baselineSourceLibrarySelection: SourceLibrarySelection = Object.freeze<SourceLibrarySelection>({
  cte: (_ids, jsonPayload) => ({ sql: 'SELECT CAST(value AS TEXT) FROM json_each(?)', parameters: [jsonPayload] }),
  membership: (_ids, jsonPayload) => ({ sql: 'SELECT CAST(value AS TEXT) FROM json_each(?)', parameters: [jsonPayload] }),
});

type SourceListFilters = {
  sourceKind: SourceLibraryRow['sourceKind'] | null;
  coverageState: SourceLibraryRow['coverageState'] | null;
  folderId: string | null;
  originAgentId: string | null;
  receivedAfterMs: number | null;
  receivedBeforeMs: number | null;
};

function sourceFilters(input: SourceListFilters): { sql: string; parameters: Array<string | number> } {
  const predicates: string[] = [];
  const parameters: Array<string | number> = [];
  for (const [column, value] of [
    ['source_kind', input.sourceKind],
    ['coverage_state', input.coverageState],
    ['folder_id', input.folderId],
    ['origin_agent_id', input.originAgentId],
  ] as const) {
    if (value !== null) {
      predicates.push(`${column} = ?`);
      parameters.push(value);
    }
  }
  if (input.receivedAfterMs !== null) {
    predicates.push('received_at_ms >= ?');
    parameters.push(input.receivedAfterMs);
  }
  if (input.receivedBeforeMs !== null) {
    predicates.push('received_at_ms < ?');
    parameters.push(input.receivedBeforeMs);
  }
  return { sql: predicates.length === 0 ? '' : `WHERE ${predicates.join(' AND ')}`, parameters };
}

/** Rebuildable global Sources projection; SourceEvidence remains truth. */
export class SourceLibraryReadModel {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly selection: SourceLibrarySelection = baselineSourceLibrarySelection,
  ) {}

  applySources(sourceIds: readonly string[], nowMs = Date.now()): void {
    const ids = [...new Set(sourceIds)];
    if (ids.length === 0) return;
    const payload = JSON.stringify(ids);
    const selected = this.selection.cte(ids, payload);
    this.db.run(
      `WITH RECURSIVE
       selected(source_id) AS (
         ${selected.sql}
       ),
       latest AS (
         SELECT revision.* FROM se_source_revisions AS revision
         JOIN selected ON selected.source_id = revision.source_id
         WHERE NOT EXISTS (
           SELECT 1 FROM se_source_revisions AS newer
           WHERE newer.source_id = revision.source_id
             AND newer.revision_seq > revision.revision_seq
         )
       ),
       folder_chain(source_id, folder_id, parent_folder_id, path) AS (
         SELECT owner.source_id, folder.folder_id, folder.parent_folder_id, folder.display_name
         FROM selected
         JOIN se_source_organizations AS owner ON owner.source_id = selected.source_id
         JOIN se_source_folders AS folder ON folder.folder_id = owner.folder_id
         UNION ALL
         SELECT child.source_id, parent.folder_id, parent.parent_folder_id,
                parent.display_name || ' / ' || child.path
         FROM folder_chain AS child
         JOIN se_source_folders AS parent ON parent.folder_id = child.parent_folder_id
       ),
       span_counts AS (
         SELECT revision.source_id, COUNT(*) AS count
         FROM selected
         JOIN se_source_revisions AS revision ON revision.source_id = selected.source_id
         JOIN se_evidence AS evidence ON evidence.source_revision_id = revision.source_revision_id
         JOIN se_evidence_spans AS span ON span.evidence_id = evidence.evidence_id
         GROUP BY revision.source_id
       ),
       operation_counts AS (
         SELECT revision.source_id, COUNT(*) AS count,
                SUM(CASE WHEN operation.state = 'completed' THEN 1 ELSE 0 END) AS completed,
                SUM(CASE WHEN operation.state = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM selected
         JOIN se_source_revisions AS revision ON revision.source_id = selected.source_id
         JOIN cg_triggers AS trigger ON trigger.source_revision_id = revision.source_revision_id
         JOIN cg_operations AS operation ON operation.trigger_id = trigger.trigger_id
         GROUP BY revision.source_id
       )
       INSERT INTO app_source_library_rows (
         source_id, source_kind, origin_agent_id, latest_revision_id, latest_revision_seq,
         latest_revision_kind, display_name, received_at_ms, source_generation,
         folder_id, folder_path, organization_revision, lifecycle_state,
         evidence_span_count, referenced_operation_count, coverage_state, row_updated_at_ms
       )
       SELECT source.source_id, source.source_kind, source.origin_agent_id,
              latest.source_revision_id,
              latest.revision_seq, latest.revision_kind, owner.display_name,
              latest.committed_at_ms, source.source_generation, owner.folder_id,
              (SELECT path FROM folder_chain
               WHERE folder_chain.source_id = source.source_id
                 AND folder_chain.parent_folder_id IS NULL),
              owner.organization_revision, source.lifecycle_state,
              COALESCE(span_counts.count, 0), COALESCE(operation_counts.count, 0),
              CASE WHEN COALESCE(operation_counts.completed, 0) > 0 THEN 'PROCESSED'
                   WHEN COALESCE(operation_counts.failed, 0) > 0 THEN 'FAILED'
                   ELSE 'WAITING' END,
              ?
       FROM selected
       JOIN se_sources AS source ON source.source_id = selected.source_id
       JOIN se_source_organizations AS owner ON owner.source_id = source.source_id
       JOIN latest ON latest.source_id = source.source_id
       LEFT JOIN span_counts ON span_counts.source_id = source.source_id
       LEFT JOIN operation_counts ON operation_counts.source_id = source.source_id
       WHERE 1
       ON CONFLICT(source_id) DO UPDATE SET
         source_kind=excluded.source_kind, origin_agent_id=excluded.origin_agent_id,
         latest_revision_id=excluded.latest_revision_id,
         latest_revision_seq=excluded.latest_revision_seq, latest_revision_kind=excluded.latest_revision_kind,
         display_name=excluded.display_name, folder_id=excluded.folder_id,
         folder_path=excluded.folder_path, organization_revision=excluded.organization_revision,
         received_at_ms=excluded.received_at_ms, source_generation=excluded.source_generation,
         lifecycle_state=excluded.lifecycle_state, evidence_span_count=excluded.evidence_span_count,
         referenced_operation_count=excluded.referenced_operation_count,
         coverage_state=excluded.coverage_state, row_updated_at_ms=excluded.row_updated_at_ms`,
      ...selected.parameters,
      nowMs,
    );
    const selectedIds = this.selection.membership(ids, payload);
    this.db.run(
      `INSERT OR REPLACE INTO app_source_metadata_fts (rowid, text)
       SELECT rowid, trim(
                COALESCE(display_name, '') || ' ' || COALESCE(folder_path, '') || ' ' ||
                source_kind || ' ' || latest_revision_kind
              )
       FROM app_source_library_rows
       WHERE source_id IN (${selectedIds.sql})`,
      ...selectedIds.parameters,
    );
  }

  list(
    input: {
      limit: number;
      cursor: { receivedAtMs: number; sourceId: string } | null;
    } & SourceListFilters,
  ): SourceLibraryRow[] {
    const filters = sourceFilters(input);
    const parameters = [...filters.parameters];
    const cursorPredicate =
      input.cursor === null ? '' : `${filters.sql === '' ? 'WHERE' : 'AND'} (received_at_ms < ? OR (received_at_ms = ? AND source_id < ?))`;
    if (input.cursor !== null) {
      parameters.push(input.cursor.receivedAtMs, input.cursor.receivedAtMs, input.cursor.sourceId);
    }
    parameters.push(input.limit);
    return this.db
      .all<SourceRow>(
        `SELECT source_id, source_kind, origin_agent_id, latest_revision_id, latest_revision_seq,
              latest_revision_kind, display_name, folder_id, folder_path,
              organization_revision, received_at_ms, source_generation,
              lifecycle_state, evidence_span_count, referenced_operation_count, coverage_state
       FROM app_source_library_rows
       ${filters.sql} ${cursorPredicate}
       ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        ...parameters,
      )
      .map(toSourceRow);
  }

  count(filters: SourceListFilters): number {
    const query = sourceFilters(filters);
    return this.db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM app_source_library_rows ${query.sql}`, ...query.parameters)?.count ?? 0;
  }

  row(sourceId: string): SourceLibraryRow | null {
    const row = this.db.get<SourceRow>(
      `SELECT source_id, source_kind, origin_agent_id, latest_revision_id, latest_revision_seq,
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
    originAgentId: row.origin_agent_id,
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
