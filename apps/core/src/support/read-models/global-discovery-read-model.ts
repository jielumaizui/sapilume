import type { SqliteDatabase } from '../../adapters/sqlite/database.js';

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

export interface GardenSummary {
  readonly allowedSources: number;
  readonly formingOperations: number;
  readonly formingProposals: number;
  readonly activeCognitions: number;
  readonly deliverableInfluences: number;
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
  constructor(private readonly db: SqliteDatabase) {}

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
       JOIN app_source_library_rows AS source ON source.source_id = lexical.source_id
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

  gardenSummary(nowMs = Date.now()): GardenSummary {
    const row = this.db.get<{
      allowed_sources: number;
      forming_operations: number;
      forming_proposals: number;
      active_cognitions: number;
      deliverable_influences: number;
    }>(
      `SELECT
         (SELECT count(*) FROM se_sources WHERE lifecycle_state = 'ACTIVE') AS allowed_sources,
         (SELECT count(*) FROM cg_operations WHERE terminal_at_ms IS NULL) AS forming_operations,
         (SELECT count(*) FROM cg_proposals WHERE disposition = 'DEFERRED') AS forming_proposals,
         (SELECT count(*) FROM cg_cognitions WHERE lifecycle_state = 'ACTIVE') AS active_cognitions,
         (SELECT count(*)
          FROM cg_cognitions AS cognition
          JOIN cg_revisions AS revision
            ON revision.cognitive_revision_id = cognition.current_revision_id
          JOIN json_each(revision.allowed_influence_json) AS influence
          WHERE cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
            AND (revision.temporal_validity NOT IN ('EFFECTIVE_FROM', 'EFFECTIVE_DURING')
                 OR revision.effective_from_ms <= ?)
            AND (revision.temporal_validity NOT IN ('EXPIRES_AT', 'EFFECTIVE_DURING')
                 OR revision.expires_at_ms > ?)
            AND EXISTS (
              SELECT 1
              FROM dl_data_use_grants AS grant_row
              JOIN dl_data_use_generations AS generation
                ON generation.use_kind = grant_row.use_kind
              WHERE grant_row.use_kind = 'CONTEXT_DELIVERY'
                AND grant_row.state = 'granted'
                AND grant_row.generation = generation.current_generation
                AND grant_row.agent_registration_id IS NOT NULL
                AND grant_row.source_id IS NULL AND grant_row.operation_id IS NULL
                AND grant_row.processing_location IS NULL AND grant_row.provider_id IS NULL
                AND grant_row.profile_generation IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM cg_delivery_exceptions AS exception
                  WHERE exception.cognition_id = cognition.cognition_id
                    AND exception.agent_registration_id = grant_row.agent_registration_id
                    AND exception.decision = 'DENY'
                )
            )) AS deliverable_influences`,
      nowMs,
      nowMs,
    );
    if (row === undefined) {
      return {
        allowedSources: 0,
        formingOperations: 0,
        formingProposals: 0,
        activeCognitions: 0,
        deliverableInfluences: 0,
      };
    }
    return {
      allowedSources: row.allowed_sources,
      formingOperations: row.forming_operations,
      formingProposals: row.forming_proposals,
      activeCognitions: row.active_cognitions,
      deliverableInfluences: row.deliverable_influences,
    };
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
