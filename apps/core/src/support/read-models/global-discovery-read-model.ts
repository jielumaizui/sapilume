import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import { GardenSummaryReadModel, type GardenSummary } from './garden-summary-read-model.js';

export interface GlobalSearchResult {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly occurredAtMs: number;
}

export interface WorkshopSearchResult extends GlobalSearchResult {
  readonly operationId: string;
  readonly artifactKind: string;
}

export interface GlobalSearchResults {
  readonly cognitions: readonly GlobalSearchResult[];
  readonly sources: readonly GlobalSearchResult[];
  readonly workshopArtifacts: readonly WorkshopSearchResult[];
}

interface SearchRow {
  id: string;
  title: string;
  detail: string;
  occurred_at_ms: number;
}

interface WorkshopSearchRow extends SearchRow {
  operation_id: string;
  artifact_kind: string;
}

const SEARCH_TERM_LIMIT = 8;

function ftsPrefixQuery(query: string): string | null {
  const terms = query.normalize('NFC').match(/[\p{L}\p{N}_-]+/gu)?.slice(0, SEARCH_TERM_LIMIT) ?? [];
  if (terms.length === 0) return null;
  return terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(' AND ');
}

/** Stateless, rebuildable discovery reads over canonical truth and existing projections. */
export class GlobalDiscoveryReadModel {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly garden: GardenSummaryReadModel,
  ) {}

  search(query: string, limit: number): GlobalSearchResults {
    const match = ftsPrefixQuery(query);
    if (match === null || limit < 1) {
      return { cognitions: [], sources: [], workshopArtifacts: [] };
    }
    const cognitions = this.db.all<SearchRow>(
      `SELECT cognition.cognition_id AS id,
              substr(revision.statement, 1, 512) AS title,
              revision.cognition_type AS detail,
              revision.created_at_ms AS occurred_at_ms
       FROM app_cognition_fts AS lexical
       JOIN cg_cognitions AS cognition ON cognition.cognition_id = lexical.cognition_id
       JOIN cg_revisions AS revision ON revision.cognitive_revision_id = lexical.revision_id
       WHERE app_cognition_fts MATCH ?
         AND cognition.lifecycle_state = 'ACTIVE'
         AND cognition.current_revision_id = revision.cognitive_revision_id
         AND revision.lifecycle_state = 'ACTIVE'
       ORDER BY bm25(app_cognition_fts), revision.created_at_ms DESC
       LIMIT ?`,
      match,
      limit,
    ).map(toSearchResult);
    const sources = this.db.all<SearchRow>(
      `SELECT source.source_id AS id,
              COALESCE(source.display_name, source.folder_path, source.source_kind) AS title,
              source.source_kind || CASE WHEN source.folder_path IS NULL
                THEN '' ELSE ' · ' || source.folder_path END AS detail,
              source.received_at_ms AS occurred_at_ms
       FROM app_source_metadata_fts AS lexical
       JOIN app_source_library_rows AS source ON source.rowid = lexical.rowid
       WHERE app_source_metadata_fts MATCH ? AND source.lifecycle_state = 'ACTIVE'
       ORDER BY bm25(app_source_metadata_fts), source.received_at_ms DESC
       LIMIT ?`,
      match,
      limit,
    ).map(toSearchResult);
    const workshopArtifacts = this.db.all<WorkshopSearchRow>(
      `SELECT lexical.artifact_id AS id,
              snippet(app_workshop_fts, 0, '', '', '…', 16) AS title,
              operation.state AS detail,
              operation.updated_at_ms AS occurred_at_ms,
              lexical.operation_id, lexical.artifact_kind
       FROM app_workshop_fts AS lexical
       JOIN app_cognition_workshop_rows AS operation
         ON operation.operation_id = lexical.operation_id
       WHERE app_workshop_fts MATCH ?
       ORDER BY bm25(app_workshop_fts), operation.updated_at_ms DESC
       LIMIT ?`,
      match,
      limit,
    ).map((row) => ({
      ...toSearchResult(row),
      operationId: row.operation_id,
      artifactKind: row.artifact_kind,
    }));
    return { cognitions, sources, workshopArtifacts };
  }

  gardenSummary(): GardenSummary {
    return this.garden.read();
  }
}

function toSearchResult(row: SearchRow): GlobalSearchResult {
  return {
    id: row.id,
    title: row.title,
    detail: row.detail,
    occurredAtMs: row.occurred_at_ms,
  };
}
