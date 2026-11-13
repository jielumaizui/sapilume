import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import {
  type ContextCandidateSelection,
  type ContextEvidencePackagerPort,
  type ContextEvidenceSpan,
  type PackagedContextCandidate,
  type RetrievalTrace,
} from '../../modules/context/context-contract.js';
import { ContextDeadlineExceeded, ContextIndexStale, ContextSelectionUnavailable } from '../../modules/context/context-errors.js';
import { sameContextEvidenceSpans } from '../../modules/context/context-evidence-packager.js';
import type { EvidenceAnswer } from '../../modules/context/evidence-answer-contract.js';
import type { EvidenceAnswerStage } from '../../modules/context/evidence-answer-stage.js';
import { retrievalEligibilityPredicate } from '../../modules/context/retrieval-eligibility-sql.js';
import type { GardenSummary, GardenSummaryReadModel } from './garden-summary-read-model.js';

export interface GlobalSearchResult {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly occurredAtMs: number;
}

export interface CognitionSearchResult extends GlobalSearchResult {
  readonly evidenceSpans: readonly ContextEvidenceSpan[];
}

export interface WorkshopSearchResult extends GlobalSearchResult {
  readonly operationId: string;
  readonly artifactKind: string;
}

export interface GlobalSearchResults {
  readonly cognitions: readonly CognitionSearchResult[];
  readonly sources: readonly GlobalSearchResult[];
  readonly workshopArtifacts: readonly WorkshopSearchResult[];
  readonly cognitionRetrieval: {
    readonly state: 'CURRENT' | 'INDEX_STALE' | 'UNAVAILABLE';
    readonly trace: RetrievalTrace | null;
  };
  readonly evidenceAnswer: EvidenceAnswer;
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
export const GLOBAL_SEARCH_RESULT_TEXT_LIMIT = 512;

export interface GlobalRetrievalSelectorPort {
  search(input: {
    readonly userId: string;
    readonly queryText: string;
    readonly evaluatedAtMs: number;
    readonly limit: number;
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
  }): Promise<ContextCandidateSelection>;
}

function ftsPrefixQuery(query: string): string | null {
  const terms =
    query
      .normalize('NFC')
      .match(/[\p{L}\p{N}_-]+/gu)
      ?.slice(0, SEARCH_TERM_LIMIT) ?? [];
  if (terms.length === 0) return null;
  return terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(' AND ');
}

/** Stateless, rebuildable discovery reads over canonical truth and existing projections. */
export class GlobalDiscoveryReadModel {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly garden: GardenSummaryReadModel,
    private readonly selector: GlobalRetrievalSelectorPort,
    private readonly evidencePackager: ContextEvidencePackagerPort,
    private readonly evidenceAnswer: Pick<EvidenceAnswerStage, 'answer' | 'isCurrent'>,
    private readonly userId: () => string,
    private readonly nowMs: () => number = () => Date.now(),
    private readonly deadlineNowMs: () => number = () => performance.now(),
  ) {}

  async search(query: string, limit: number, signal: AbortSignal): Promise<GlobalSearchResults> {
    const match = ftsPrefixQuery(query);
    if (match === null || limit < 1) {
      return {
        cognitions: [],
        sources: [],
        workshopArtifacts: [],
        cognitionRetrieval: { state: 'UNAVAILABLE', trace: null },
        evidenceAnswer: { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'QUESTION_UNAVAILABLE' },
      };
    }
    let cognitions: readonly CognitionSearchResult[] = [];
    let cognitionRetrieval: GlobalSearchResults['cognitionRetrieval'];
    let evidenceAnswer: EvidenceAnswer = { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'NO_EVIDENCE' };
    try {
      const deadlineMs = this.deadlineNowMs() + 1_500;
      const selection = await this.selector.search({
        userId: this.userId(),
        queryText: query,
        evaluatedAtMs: this.nowMs(),
        limit,
        deadlineMs,
        signal,
      });
      const current = this.readEligibleCognitions(selection);
      if (current === null) throw new ContextIndexStale();
      evidenceAnswer = await this.evidenceAnswer.answer({
        question: query,
        retrievalTrace: selection.retrievalTrace,
        candidates: current.candidates,
        deadlineMs,
        signal,
        recheck: async () => this.selectionStillCurrent(selection, current.candidates),
      });
      if (!this.selectionStillCurrent(selection, current.candidates)) throw new ContextIndexStale();
      if (!this.evidenceAnswer.isCurrent(evidenceAnswer)) {
        evidenceAnswer = { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' };
      }
      cognitions = current.results;
      cognitionRetrieval = { state: 'CURRENT', trace: selection.retrievalTrace };
    } catch (error) {
      if (error instanceof ContextIndexStale) {
        cognitionRetrieval = { state: 'INDEX_STALE', trace: null };
        evidenceAnswer = { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'OWNER_STALE' };
      } else if (error instanceof ContextSelectionUnavailable || error instanceof ContextDeadlineExceeded) {
        cognitionRetrieval = { state: 'UNAVAILABLE', trace: null };
        evidenceAnswer = { kind: 'EVIDENCE_LIST_ONLY', reasonCode: 'NO_EVIDENCE' };
      } else {
        throw error;
      }
    }
    const sources = this.db
      .all<SearchRow>(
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
      )
      .map(toSearchResult);
    const workshopArtifacts = this.db
      .all<WorkshopSearchRow>(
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
      )
      .map((row) => ({
        ...toSearchResult(row),
        operationId: row.operation_id,
        artifactKind: row.artifact_kind,
      }));
    return { cognitions, sources, workshopArtifacts, cognitionRetrieval, evidenceAnswer };
  }

  private readEligibleCognitions(selection: ContextCandidateSelection): {
    readonly results: readonly CognitionSearchResult[];
    readonly candidates: readonly PackagedContextCandidate[];
  } | null {
    return this.db.transaction(() => {
      const evaluatedAtMs = this.nowMs();
      const owner = this.db.get<{ watermark: number; context_watermark: number }>(`SELECT watermark, context_watermark FROM cg_owner_state WHERE owner_id = 1`);
      if (owner?.watermark !== Number(selection.cognitionWatermark) || owner.context_watermark !== selection.contextWatermark) return null;
      const deletionGeneration = this.db.get<{ deletion_generation: number }>(
        `SELECT deletion_generation FROM dl_owner_generation_watermarks WHERE metadata_id = 1`,
      )?.deletion_generation;
      if (deletionGeneration !== selection.retrievalTrace.deletionGeneration) return null;
      const count = this.db.get<{ eligible_count: number }>(
        `WITH selected AS (
           SELECT json_extract(value, '$.cognitionId') AS cognition_id,
                  json_extract(value, '$.revisionId') AS revision_id,
                  CAST(key AS INTEGER) AS ordinal
           FROM json_each(?)
         )
         SELECT COUNT(*) AS eligible_count
         FROM selected
         JOIN cg_cognitions AS cognition
           ON cognition.cognition_id = selected.cognition_id
         JOIN cg_revisions AS revision
           ON revision.cognitive_revision_id = selected.revision_id
          AND revision.cognition_id = cognition.cognition_id
         WHERE ${retrievalEligibilityPredicate(false)}`,
        JSON.stringify(selection.candidateRefs),
        evaluatedAtMs,
        evaluatedAtMs,
      );
      if (count?.eligible_count !== selection.candidateRefs.length) return null;
      const candidates = this.evidencePackager.package(selection.candidateRefs);
      return {
        candidates,
        results: candidates.map(({ revision, evidenceSpans }) => ({
          id: revision.cognitionId,
          title: revision.statement.slice(0, 512),
          detail: revision.type,
          occurredAtMs: revision.revisionCreatedAtMs,
          evidenceSpans,
        })),
      };
    });
  }

  private selectionStillCurrent(selection: ContextCandidateSelection, expected: readonly PackagedContextCandidate[]): boolean {
    const current = this.readEligibleCognitions(selection);
    return (
      current !== null &&
      current.candidates.length === expected.length &&
      current.candidates.every(
        (candidate, index) =>
          candidate.revision.revisionId === expected[index]?.revision.revisionId &&
          sameContextEvidenceSpans(candidate.evidenceSpans, expected[index]?.evidenceSpans ?? []),
      )
    );
  }

  gardenSummary(): GardenSummary {
    return this.garden.read();
  }
}

function toSearchResult(row: SearchRow): GlobalSearchResult {
  return {
    id: row.id,
    title: row.title.slice(0, GLOBAL_SEARCH_RESULT_TEXT_LIMIT),
    detail: row.detail.slice(0, GLOBAL_SEARCH_RESULT_TEXT_LIMIT),
    occurredAtMs: row.occurred_at_ms,
  };
}
