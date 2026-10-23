import { validateVectorQuery } from './context-vector-query-access.js';
import { hasCapabilityExecution } from './context-capability-eligibility.js';
import { createHash } from 'node:crypto';
import { dataUseGrantCovers, exactDataUseScope, parseDataUseScopeJson } from '../../data-lifecycle/data-lifecycle-contract.js';
import type { RetrievalEligibilityRejectionCounts, RetrievalLexicalState, RetrievalRelationState, RetrievalVectorState } from '../context-contract.js';
import { CognitionVectorQueryCapacityExceeded, SqliteCognitionVectorStore } from '../../../adapters/sqlite/cognition-vector-store.js';
import type { SqliteDatabase, SqliteValue } from '../../../adapters/sqlite/database.js';
import { retrievalEligibilityDecision } from '../retrieval-eligibility-sql.js';
import type {
  ContextWorkerPairSelectionRequest,
  ContextWorkerRecheckRequest,
  ContextWorkerResponse,
  ContextWorkerSelectionRequest,
} from './context-worker-protocol.js';

interface OwnerState {
  watermark: number;
  context_watermark: number;
}

interface RankedCandidate {
  revisionId: string;
  cognitionId: string;
  score: number;
}

interface RetrievalEligibilitySnapshot {
  readonly owner: OwnerState;
  readonly deletionGeneration: number;
  readonly eligibleCount: number;
  readonly eligibleRevisionIds: readonly string[];
  readonly relation: {
    readonly sql: string;
    readonly parameters: readonly SqliteValue[];
  };
  readonly protectedSummary: readonly { readonly priority: number; readonly members: string }[];
  readonly digest: string;
  readonly rejectionCounts: RetrievalEligibilityRejectionCounts;
}

const LANE_OVERSAMPLE = 4;

/** The one readonly filter-first selector for Context and global Search. The
 * eligible relation is canonical SQL composed before either score lane; the
 * vector adapter receives the complete exact relation and never post-filters
 * ANN output. */
export function selectContextCandidates(db: SqliteDatabase, request: ContextWorkerSelectionRequest): ContextWorkerResponse {
  return db.transaction(() => {
    const base = { kind: 'RESULT' as const, requestId: request.requestId, generation: request.generation };
    if (!selectionAuthorized(db, request)) return { ...base, outcome: 'REJECTED' };
    const snapshot = captureEligibilitySnapshot(db, request, request.vectorState === 'USED' && request.vectorQuery !== null);
    return snapshot === null ? { ...base, outcome: 'INDEX_STALE' } : rankFromSnapshot(db, request, snapshot);
  });
}

/** Both arms use the published selector under one readonly SQLite snapshot. */
export function selectContextCandidatePair(db: SqliteDatabase, request: ContextWorkerPairSelectionRequest): ContextWorkerResponse {
  return db.transaction(() => {
    const { arms, ...shared } = request;
    const armRequest = (arm: (typeof arms)[number]): ContextWorkerSelectionRequest & { readonly evaluationPair: true } => ({
      ...shared,
      kind: 'SELECT',
      evaluationPair: true,
      weightMode: arm.weightMode,
      vectorState: arm.vectorEnabled ? request.vectorState : 'DISABLED_POLICY',
      vectorQuery: arm.vectorEnabled ? request.vectorQuery : null,
    });
    const base = { kind: 'RESULT' as const, requestId: request.requestId, generation: request.generation };
    const baselineRequest = armRequest(arms[0]);
    if (!selectionAuthorized(db, baselineRequest)) return { ...base, outcome: 'REJECTED' };
    const snapshot = captureEligibilitySnapshot(
      db,
      request,
      request.vectorState === 'USED' && request.vectorQuery !== null && arms.some((arm) => arm.vectorEnabled),
    );
    if (snapshot === null) return { ...base, outcome: 'INDEX_STALE' };
    const baseline = rankFromSnapshot(db, baselineRequest, snapshot);
    if (baseline.outcome !== 'READY') return baseline;
    const candidateRequest = armRequest(arms[1]);
    if (!selectionAuthorized(db, candidateRequest)) return { ...base, outcome: 'REJECTED' };
    const candidate = rankFromSnapshot(db, candidateRequest, snapshot);
    if (candidate.outcome !== 'READY') return candidate;
    if (baseline.trace.eligibilityDigest !== candidate.trace.eligibilityDigest) {
      return { kind: 'RESULT', requestId: request.requestId, generation: request.generation, outcome: 'INDEX_STALE' };
    }
    const { kind: _baselineKind, requestId: _baselineRequestId, generation: _baselineGeneration, outcome: _baselineOutcome, ...baselineResult } = baseline;
    const {
      kind: _candidateKind,
      requestId: _candidateRequestId,
      generation: _candidateGeneration,
      outcome: _candidateOutcome,
      ...candidateResult
    } = candidate;
    return {
      kind: 'RESULT',
      requestId: request.requestId,
      generation: request.generation,
      outcome: 'PAIR_READY',
      baseline: baselineResult,
      candidate: candidateResult,
    };
  });
}

/** Rechecks the same owner eligibility family immediately before and after
 * remote reranking. It never re-scores and therefore cannot become a second
 * ranking path. */
export function recheckContextCandidateSelection(db: SqliteDatabase, request: ContextWorkerRecheckRequest): ContextWorkerResponse {
  return db.transaction(() => {
    const base = {
      kind: 'RESULT' as const,
      requestId: request.requestId,
      generation: request.generation,
    };
    if (request.consumer === 'CONTEXT' && !hasContextDelivery(db, request)) {
      return { ...base, outcome: 'STALE' as const };
    }
    if (request.consumer === 'WORKSHOP_ANALYSIS' && !hasCapabilityExecution(db, request)) {
      return { ...base, outcome: 'STALE' as const };
    }
    const owner = request.exactCutOnly ? null : currentIndexOwner(db);
    const deletionGeneration = request.exactCutOnly
      ? null
      : db.get<{ deletion_generation: number }>(`SELECT deletion_generation FROM dl_owner_generation_watermarks WHERE metadata_id = 1`)?.deletion_generation;
    if (
      (!request.exactCutOnly &&
        (owner === null ||
          owner.watermark !== request.cognitionWatermark ||
          owner.context_watermark !== request.contextWatermark ||
          deletionGeneration !== request.deletionGeneration)) ||
      !exactCandidateRefsEligible(db, request, request.recheckedAtMs)
    )
      return { ...base, outcome: 'STALE' as const };
    return { ...base, outcome: 'CURRENT' as const };
  });
}

function selectionAuthorized(db: SqliteDatabase, request: ContextWorkerSelectionRequest): boolean {
  if (request.consumer === 'CONTEXT') return hasContextDelivery(db, request);
  if (request.consumer === 'WORKSHOP_ANALYSIS') return hasCapabilityExecution(db, request);
  return true;
}

function rankFromSnapshot(
  db: SqliteDatabase,
  request: ContextWorkerSelectionRequest & { readonly evaluationPair?: true },
  snapshot: RetrievalEligibilitySnapshot,
): ContextWorkerResponse {
  const base = { kind: 'RESULT' as const, requestId: request.requestId, generation: request.generation };
  const laneLimit = Math.min(400, request.limit * LANE_OVERSAMPLE);
  const lexicalState: RetrievalLexicalState = request.terms.length === 0 ? 'NOT_USED_EMPTY_QUERY' : 'USED';
  const lexical = lexicalCandidates(db, request, snapshot.relation, laneLimit);
  let vectorState: RetrievalVectorState = request.vectorState;
  let vector: readonly RankedCandidate[] = [];
  if (request.vectorQuery !== null && request.vectorState === 'USED') {
    const validated = validateVectorQuery(db, request, snapshot.owner);
    if (validated === null) {
      vectorState = 'DISABLED_STALE';
    } else {
      try {
        vector = new SqliteCognitionVectorStore(db)
          .query({
            generationId: request.vectorQuery.generationId,
            eligibleRevisionIds: snapshot.eligibleRevisionIds,
            queryVector: validated,
            limit: laneLimit,
          })
          .map((candidate, rank) => ({ ...candidate, score: reciprocalRank(rank) }));
      } catch (error) {
        if (!(error instanceof CognitionVectorQueryCapacityExceeded)) throw error;
        vectorState = 'DISABLED_CAPACITY';
      }
    }
  }
  const weights = request.consumer === 'GLOBAL_SEARCH' ? 'EQUAL' : (request.weightMode ?? 'EQUAL');
  const lexicalWeight = weights === 'LEXICAL_HEAVY' ? 2 : 1;
  const vectorWeight = weights === 'VECTOR_HEAVY' ? 2 : 1;
  const relationSeeds = mergeLaneScores([
    { candidates: lexical, weight: lexicalWeight },
    { candidates: vector, weight: vectorWeight },
  ]);
  const relation = relationCandidates(db, snapshot.relation, relationSeeds, laneLimit);
  const relationState: RetrievalRelationState = relationSeeds.length === 0 ? 'NOT_USED_NO_SEEDS' : relation.length === 0 ? 'NOT_USED_NO_MATCHES' : 'USED';
  const continuous = request.consumer !== 'GLOBAL_SEARCH' ? continuousCandidates(db, snapshot.relation, request.limit) : [];
  const protectedRefs =
    request.consumer !== 'GLOBAL_SEARCH' ? protectedCandidates(db, snapshot.relation, snapshot.protectedSummary, lexical, Math.min(request.limit, 80)) : [];
  const protectedIds = new Set(protectedRefs.map(({ revisionId }) => revisionId));
  const ordinary = rankCandidates(db, request, lexical, vector, relation, continuous, request.limit + protectedRefs.length, lexicalWeight, vectorWeight)
    .filter(({ revisionId }) => !protectedIds.has(revisionId))
    .slice(0, request.limit - protectedRefs.length);
  const candidateRefs = [...protectedRefs, ...ordinary];
  const rankIn = (lane: readonly RankedCandidate[], revisionId: string): number | null => {
    const index = lane.findIndex((candidate) => candidate.revisionId === revisionId);
    return index < 0 ? null : index + 1;
  };
  return {
    ...base,
    outcome: 'READY',
    candidateRefs,
    protectedCount: protectedRefs.length,
    candidateRanks: candidateRefs.map(({ revisionId }) => ({
      revisionId,
      lexical: rankIn(lexical, revisionId),
      vector: rankIn(vector, revisionId),
      relation: rankIn(relation, revisionId),
      continuous: rankIn(continuous, revisionId),
    })),
    trace: {
      evaluatedAtMs: request.evaluatedAtMs,
      cognitionWatermark: snapshot.owner.watermark,
      contextWatermark: snapshot.owner.context_watermark,
      eligibilityDigest: snapshot.digest,
      deletionGeneration: snapshot.deletionGeneration,
      eligibleCount: snapshot.eligibleCount,
      rejectionCounts: snapshot.rejectionCounts,
      lexicalCandidateCount: lexical.length,
      lexicalState,
      vectorCandidateCount: vector.length,
      vectorState,
      vectorReceipt:
        vectorState === 'USED' && request.vectorQuery !== null
          ? {
              generationId: request.vectorQuery.generationId,
              profileId: request.vectorQuery.profileId,
              profileGeneration: request.vectorQuery.profileGeneration,
              modelId: request.vectorQuery.modelId,
              dimension: request.vectorQuery.dimension,
              destinationFingerprint: request.vectorQuery.destinationFingerprint,
              capabilityFingerprint: request.vectorQuery.capabilityFingerprint,
              indexPermissionId: request.vectorQuery.indexPermissionId,
              indexPermissionGeneration: request.vectorQuery.indexPermissionGeneration,
              queryPermissionId: request.vectorQuery.queryPermissionId,
              queryPermissionGeneration: request.vectorQuery.queryPermissionGeneration,
              ...(request.vectorQuery.inputPermissions === undefined ? {} : { inputPermissions: request.vectorQuery.inputPermissions }),
            }
          : null,
      relationCandidateCount: relation.length,
      relationState,
    },
  };
}

function hasContextDelivery(
  db: SqliteDatabase,
  request: Extract<ContextWorkerSelectionRequest | ContextWorkerRecheckRequest, { consumer: 'CONTEXT' }>,
): boolean {
  const permissionGeneration = db.get<{ current_generation: number }>(
    `SELECT current_generation FROM dl_data_use_generations
     WHERE use_kind = 'CONTEXT_DELIVERY'`,
  )?.current_generation;
  if (!('exactCutOnly' in request && request.exactCutOnly) && permissionGeneration !== request.contextPermissionGeneration) return false;
  const scope = exactDataUseScope({ agent: request.agentRegistrationId });
  return db
    .all<{ scope_json: string }>(
      `SELECT scope_json FROM dl_data_use_grants
     WHERE use_kind = 'CONTEXT_DELIVERY' AND state = 'granted' AND user_id = ?`,
      request.userId,
    )
    .some((row) => dataUseGrantCovers('CONTEXT_DELIVERY', parseDataUseScopeJson(row.scope_json), scope));
}

function currentIndexOwner(db: SqliteDatabase): OwnerState | null {
  const owner = db.get<OwnerState>(`SELECT watermark, context_watermark FROM cg_owner_state WHERE owner_id = 1`);
  const lexical = db.get<{
    owner_watermark: number;
    readiness: string;
    backlog_count: number;
    latest_written: number;
  }>(
    `SELECT owner_watermark, readiness, backlog_count,
            latest_written_owner_watermark AS latest_written
     FROM app_cognition_fts_watermark WHERE metadata_id = 1`,
  );
  return owner !== undefined &&
    lexical !== undefined &&
    lexical.readiness === 'CURRENT' &&
    lexical.backlog_count === 0 &&
    lexical.owner_watermark === lexical.latest_written &&
    lexical.owner_watermark === owner.watermark
    ? owner
    : null;
}

function captureEligibilitySnapshot(
  db: SqliteDatabase,
  request: EligibilityRequest & { readonly limit: number },
  retainRevisionIds: boolean,
): RetrievalEligibilitySnapshot | null {
  const owner = currentIndexOwner(db);
  const deletionGeneration = db.get<{ deletion_generation: number }>(
    `SELECT deletion_generation FROM dl_owner_generation_watermarks WHERE metadata_id = 1`,
  )?.deletion_generation;
  if (owner === null || deletionGeneration === undefined) return null;
  const evaluation = eligibilityEvaluation(request);
  const includeProtected = request.consumer !== 'GLOBAL_SEARCH';
  const pageEvaluation = includeProtected ? eligibilityEvaluation(request, true) : evaluation;
  const protectedLimit = includeProtected ? Math.min(request.limit, 80) : 0;
  const remaining: [number, number, number, number] = [protectedLimit, protectedLimit, protectedLimit, protectedLimit];
  const protectedSummary: { priority: number; members: string }[] = [];
  const rejectionCounts: Record<keyof RetrievalEligibilityRejectionCounts, number> = {
    DELIVERY_DENIED: 0,
    INFLUENCE_NOT_RETRIEVAL: 0,
    NOT_YET_EFFECTIVE: 0,
    TEMPORALLY_EXPIRED: 0,
  };
  let eligibleCount = 0;
  const eligibleRevisionIds: string[] = [];
  const relation = {
    sql: `SELECT revision_id, cognition_id FROM (${evaluation.sql})
          WHERE decision = 'ELIGIBLE'`,
    parameters: evaluation.parameters,
  };
  const hash = createHash('sha256')
    .update('sapilume-retrieval-eligibility-v1\0')
    .update(String(owner.watermark))
    .update('\0')
    .update(String(owner.context_watermark))
    .update('\0')
    .update(String(deletionGeneration))
    .update('\0')
    .update(String(request.evaluatedAtMs))
    .update('\0')
    .update('[');
  // Reduce bounded ordered pages without temporary SQL aggregation; rejected rows still advance the cursor.
  let afterRevision: string | null = null;
  for (;;) {
    const page = db.groupedTuplePage(
      `SELECT revision_id, decision, json_array(revision_id,cognition_id)
      FROM (${pageEvaluation.sql}) ${afterRevision === null ? '' : 'WHERE revision_id > ?'}
      ORDER BY revision_id LIMIT 1024`,
      'ELIGIBLE',
      remaining,
      ...pageEvaluation.parameters,
      ...(afterRevision === null ? [] : [afterRevision]),
    );
    // Each native prefix is a subsequence of this page's original members.
    // Keep separate chunks rather than joining pages into a larger SQL value.
    for (let priority = 0; priority < 4; priority++) {
      const count = page.prefixCounts[priority]!;
      if (count > 0) {
        protectedSummary.push({ priority, members: page.prefixes[priority]! });
        remaining[priority] = remaining[priority]! - count;
      }
    }
    for (const reason of Object.keys(rejectionCounts) as (keyof RetrievalEligibilityRejectionCounts)[]) {
      if (Object.hasOwn(page.counts, reason)) rejectionCounts[reason] += page.counts[reason]!;
    }
    if (page.selectedCount > 0) {
      if (eligibleCount > 0) hash.update(',');
      hash.update(page.members.slice(1, -1));
      eligibleCount += page.selectedCount;
      if (retainRevisionIds) for (const tuple of JSON.parse(page.members) as [string, string][]) eligibleRevisionIds.push(tuple[0]);
    }
    if (page.rowCount < 1024) break;
    afterRevision = page.lastKey!;
  }
  const digest = hash.update(']').digest('hex');
  return {
    owner,
    deletionGeneration,
    eligibleCount,
    eligibleRevisionIds,
    relation,
    protectedSummary,
    digest,
    rejectionCounts,
  };
}

type EligibilityRequest =
  | {
      readonly consumer: 'CONTEXT';
      readonly userId: string;
      readonly agentRegistrationId: string;
      readonly evaluatedAtMs: number;
    }
  | {
      readonly consumer: 'GLOBAL_SEARCH';
      readonly userId: string;
      readonly evaluatedAtMs: number;
    }
  | {
      readonly consumer: 'WORKSHOP_ANALYSIS';
      readonly userId: string;
      readonly executionId: string;
      readonly evaluatedAtMs: number;
    };

function eligibilityEvaluation(
  request: EligibilityRequest,
  includeProtected = false,
): {
  readonly sql: string;
  readonly parameters: readonly SqliteValue[];
} {
  const deliveryScoped = request.consumer === 'CONTEXT';
  const exceptionJoin = deliveryScoped
    ? `LEFT JOIN cg_delivery_exceptions AS exception
         ON exception.cognition_id = cognition.cognition_id
        AND exception.agent_registration_id = ?`
    : '';
  const workshopRestriction =
    request.consumer === 'WORKSHOP_ANALYSIS'
      ? `AND EXISTS (
        SELECT 1 FROM cg_revision_evidence AS evidence
        JOIN json_each((SELECT input_cut_json FROM ac_executions WHERE execution_id = ?), '$.refs') AS selected
          ON evidence.evidence_span_id = json_extract(selected.value, '$.evidenceSpanId')
         AND evidence.source_revision_id = json_extract(selected.value, '$.sourceRevisionId')
        WHERE evidence.cognitive_revision_id = revision.cognitive_revision_id
      ) AND NOT EXISTS (
        SELECT 1 FROM cg_revision_evidence AS evidence
        WHERE evidence.cognitive_revision_id = revision.cognitive_revision_id
          AND NOT EXISTS (
            SELECT 1 FROM json_each((SELECT input_cut_json FROM ac_executions WHERE execution_id = ?), '$.refs') AS selected
            WHERE evidence.evidence_span_id = json_extract(selected.value, '$.evidenceSpanId')
              AND evidence.source_revision_id = json_extract(selected.value, '$.sourceRevisionId')
          )
      )`
      : '';
  return {
    sql: `SELECT revision.cognitive_revision_id AS revision_id, cognition.cognition_id,
                 ${retrievalEligibilityDecision(
                   deliveryScoped,
                   includeProtected
                     ? `CASE WHEN (${protectedPredicate('revision.cognitive_revision_id')})
                       THEN ${PROTECTED_PRIORITY_SQL} ELSE 'ELIGIBLE' END`
                     : undefined,
                 )} AS decision
      FROM cg_cognitions AS cognition
      JOIN cg_revisions AS revision
        ON revision.cognitive_revision_id = cognition.current_revision_id
       AND revision.cognition_id = cognition.cognition_id
      ${exceptionJoin}
      WHERE cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE' ${workshopRestriction}`,
    parameters: [
      request.evaluatedAtMs,
      request.evaluatedAtMs,
      ...(deliveryScoped ? [request.agentRegistrationId] : request.consumer === 'WORKSHOP_ANALYSIS' ? [request.executionId, request.executionId] : []),
    ],
  };
}

function exactCandidateRefsEligible(db: SqliteDatabase, request: ContextWorkerRecheckRequest, evaluatedAtMs: number): boolean {
  if (new Set(request.candidateRefs.map(({ revisionId }) => revisionId)).size !== request.candidateRefs.length) {
    return false;
  }
  const evaluation = eligibilityEvaluation({ ...request, evaluatedAtMs });
  const count = db.get<{ eligible_count: number }>(
    `WITH evaluated AS (${evaluation.sql}), requested AS (
       SELECT json_extract(value, '$.revisionId') AS revision_id,
              json_extract(value, '$.cognitionId') AS cognition_id
       FROM json_each(?)
     )
     SELECT count(*) AS eligible_count
     FROM requested JOIN evaluated USING (revision_id, cognition_id)
     WHERE evaluated.decision = 'ELIGIBLE'`,
    ...evaluation.parameters,
    JSON.stringify(request.candidateRefs),
  );
  return count?.eligible_count === request.candidateRefs.length;
}

function lexicalCandidates(
  db: SqliteDatabase,
  request: ContextWorkerSelectionRequest,
  eligibleRelation: RetrievalEligibilitySnapshot['relation'],
  limit: number,
): readonly RankedCandidate[] {
  if (request.terms.length === 0) return [];
  const match = request.consumer === 'GLOBAL_SEARCH' ? request.terms.map((term) => `${ftsTerm(term)}*`).join(' AND ') : request.terms.map(ftsTerm).join(' OR ');
  return db
    .all<{ revision_id: string; cognition_id: string }>(
      `WITH eligible AS (${eligibleRelation.sql}),
     query_refs AS MATERIALIZED (SELECT value FROM json_each(?)), lexical_matches AS MATERIALIZED (
     SELECT eligible.revision_id, eligible.cognition_id, bm25(app_cognition_fts) AS score
     FROM eligible
     JOIN app_cognition_fts AS lexical ON lexical.revision_id = eligible.revision_id
     WHERE app_cognition_fts MATCH ?
     ORDER BY score, eligible.revision_id LIMIT ?), matches AS (
     SELECT revision_id, cognition_id, score FROM lexical_matches
     UNION ALL
     SELECT eligible.revision_id, eligible.cognition_id, -1000000 AS score
     FROM eligible WHERE eligible.revision_id IN (SELECT value FROM query_refs)
     UNION ALL
     SELECT eligible.revision_id, eligible.cognition_id, -1000000 AS score
     FROM eligible WHERE eligible.cognition_id IN (SELECT value FROM query_refs))
     SELECT revision_id, cognition_id FROM matches
     GROUP BY revision_id, cognition_id ORDER BY MIN(score), revision_id LIMIT ?`,
      ...eligibleRelation.parameters,
      JSON.stringify(request.terms),
      match,
      limit,
      limit,
    )
    .map((row, rank) => ({
      revisionId: row.revision_id,
      cognitionId: row.cognition_id,
      score: reciprocalRank(rank),
    }));
}

function continuousCandidates(db: SqliteDatabase, eligibleRelation: RetrievalEligibilitySnapshot['relation'], limit: number): readonly RankedCandidate[] {
  return db
    .all<{ revision_id: string; cognition_id: string; cognition_type: string }>(
      `WITH eligible AS (${eligibleRelation.sql})
     SELECT eligible.revision_id, eligible.cognition_id, revision.cognition_type
     FROM eligible
     JOIN cg_revisions AS revision ON revision.cognitive_revision_id = eligible.revision_id
     WHERE revision.lifecycle_state = 'ACTIVE' AND revision.cognition_type IN ('UserDirective', 'UserDecision', 'UserPreference')
     ORDER BY CASE revision.cognition_type
                WHEN 'UserDirective' THEN 0 WHEN 'UserDecision' THEN 1 ELSE 2 END,
              revision.created_at_ms DESC, eligible.revision_id LIMIT ?`,
      ...eligibleRelation.parameters,
      limit,
    )
    .map((row, rank) => ({
      revisionId: row.revision_id,
      cognitionId: row.cognition_id,
      score: reciprocalRank(rank + 20),
    }));
}

const PROTECTED_PRIORITY_SQL = `CASE revision.cognition_type
  WHEN 'UserDirective' THEN 0 WHEN 'UserDecision' THEN 1
  WHEN 'UserPreference' THEN 2 ELSE 3 END`;

function protectedPredicate(revisionId: string): string {
  return `revision.cognition_type IN ('UserDirective', 'UserDecision', 'UserPreference')
    OR EXISTS (
      SELECT 1 FROM cg_relations AS relation
      WHERE relation.lifecycle_state = 'ACTIVE' AND relation.relation_type = 'CONTRADICTS'
        AND relation.from_revision_id = ${revisionId}
    ) OR EXISTS (
      SELECT 1 FROM cg_relations AS relation
      WHERE relation.lifecycle_state = 'ACTIVE' AND relation.relation_type = 'CONTRADICTS'
        AND relation.to_revision_id = ${revisionId}
    )`;
}

function protectedCandidates(
  db: SqliteDatabase,
  eligibleRelation: RetrievalEligibilitySnapshot['relation'],
  summary: RetrievalEligibilitySnapshot['protectedSummary'],
  lexical: readonly RankedCandidate[],
  limit: number,
): readonly { revisionId: string; cognitionId: string }[] {
  // Per priority, a nonlexical row beyond its first K BINARY IDs cannot enter
  // the global first K. All lexical protected rows are checked independently.
  // Each chunk stays within the original page's SQLite string-length bound.
  const summaryChunks = summary.length === 0 ? 'SELECT NULL, NULL WHERE 0' : `VALUES ${summary.map(({ priority }) => `(${priority}, ?)`).join(',')}`;
  return db
    .all<{ revision_id: string; cognition_id: string }>(
      `WITH eligible AS (${eligibleRelation.sql}), lexical_rank AS MATERIALIZED (
         SELECT json_extract(value, '$.revisionId') AS revision_id,
                CAST(key AS INTEGER) AS ordinal FROM json_each(?)
       ), summary_chunks(priority, members) AS (${summaryChunks}), summary AS (
         SELECT json_extract(value, '$[0]') AS revision_id,
                json_extract(value, '$[1]') AS cognition_id, summary_chunks.priority
         FROM summary_chunks JOIN json_each(summary_chunks.members)
       ), lexical_protected AS (
         SELECT eligible.revision_id, eligible.cognition_id, ${PROTECTED_PRIORITY_SQL} AS priority
         FROM eligible JOIN cg_revisions AS revision ON revision.cognitive_revision_id = eligible.revision_id
         WHERE eligible.revision_id IN (SELECT revision_id FROM lexical_rank)
           AND (${protectedPredicate('eligible.revision_id')})
       ), candidates AS (
         SELECT revision_id, cognition_id, priority FROM summary UNION
         SELECT revision_id, cognition_id, priority FROM lexical_protected
       )
       SELECT candidates.revision_id, candidates.cognition_id FROM candidates
       LEFT JOIN lexical_rank ON lexical_rank.revision_id = candidates.revision_id
       ORDER BY candidates.priority, lexical_rank.ordinal IS NULL, lexical_rank.ordinal, candidates.revision_id
       LIMIT ?`,
      ...eligibleRelation.parameters,
      JSON.stringify(lexical),
      ...summary.map(({ members }) => members),
      limit,
    )
    .map((row) => ({ revisionId: row.revision_id, cognitionId: row.cognition_id }));
}

function mergeLaneScores(lanes: readonly { readonly candidates: readonly RankedCandidate[]; readonly weight: number }[]): readonly RankedCandidate[] {
  const merged = new Map<string, RankedCandidate>();
  for (const lane of lanes) {
    for (const candidate of lane.candidates) {
      const current = merged.get(candidate.revisionId);
      merged.set(candidate.revisionId, {
        ...candidate,
        score: (current?.score ?? 0) + candidate.score * lane.weight,
      });
    }
  }
  return [...merged.values()].sort((left, right) => right.score - left.score || left.revisionId.localeCompare(right.revisionId));
}

/** One-hop expansion over admitted canonical relations. Both the seed and its
 * neighbour must belong to the frozen eligible relation; historical or
 * merely proposed relations never enter retrieval. */
function relationCandidates(
  db: SqliteDatabase,
  eligibleRelation: RetrievalEligibilitySnapshot['relation'],
  seeds: readonly RankedCandidate[],
  limit: number,
): readonly RankedCandidate[] {
  if (seeds.length === 0) return [];
  const seedJson = JSON.stringify(seeds.map((candidate, ordinal) => [candidate.revisionId, ordinal]));
  return db
    .all<{ revision_id: string; cognition_id: string }>(
      `WITH eligible AS (${eligibleRelation.sql}), seeds AS (
       SELECT json_extract(value, '$[0]') AS revision_id,
              CAST(json_extract(value, '$[1]') AS INTEGER) AS ordinal
       FROM json_each(?)
     ), neighbours AS (
       SELECT relation.to_revision_id AS revision_id, seeds.ordinal, relation.relation_id
       FROM seeds
       JOIN cg_relations AS relation
         ON relation.from_revision_id = seeds.revision_id AND relation.lifecycle_state = 'ACTIVE'
       UNION ALL
       SELECT relation.from_revision_id AS revision_id, seeds.ordinal, relation.relation_id
       FROM seeds
       JOIN cg_relations AS relation
         ON relation.to_revision_id = seeds.revision_id AND relation.lifecycle_state = 'ACTIVE'
     ), bounded AS (
       SELECT neighbours.revision_id, MIN(neighbours.ordinal) AS seed_ordinal,
              MIN(neighbours.relation_id) AS relation_id
       FROM neighbours
       JOIN eligible ON eligible.revision_id = neighbours.revision_id
       WHERE NOT EXISTS (
         SELECT 1 FROM seeds WHERE seeds.revision_id = neighbours.revision_id
       )
       GROUP BY neighbours.revision_id
       ORDER BY seed_ordinal, relation_id, neighbours.revision_id
       LIMIT ?
     )
     SELECT bounded.revision_id, eligible.cognition_id
     FROM bounded JOIN eligible USING (revision_id)
     ORDER BY bounded.seed_ordinal, bounded.relation_id, bounded.revision_id`,
      ...eligibleRelation.parameters,
      seedJson,
      limit,
    )
    .map((row, rank) => ({
      revisionId: row.revision_id,
      cognitionId: row.cognition_id,
      score: reciprocalRank(rank + limit),
    }));
}

function rankCandidates(
  db: SqliteDatabase,
  request: ContextWorkerSelectionRequest,
  lexical: readonly RankedCandidate[],
  vector: readonly RankedCandidate[],
  relation: readonly RankedCandidate[],
  continuous: readonly RankedCandidate[],
  limit: number,
  lexicalWeight: number,
  vectorWeight: number,
): readonly { revisionId: string; cognitionId: string }[] {
  const candidates = mergeLaneScores([
    { candidates: lexical, weight: lexicalWeight },
    { candidates: vector, weight: vectorWeight },
    { candidates: relation, weight: 1 },
    { candidates: continuous, weight: 1 },
  ]);
  if (candidates.length === 0) return [];
  return db
    .all<{ revision_id: string; cognition_id: string }>(
      `WITH ranked AS (
       SELECT json_extract(value, '$.revisionId') AS revision_id,
              json_extract(value, '$.cognitionId') AS cognition_id,
              CAST(json_extract(value, '$.score') AS REAL) AS lane_score
       FROM json_each(?)
     ), enriched AS (
       SELECT ranked.lane_score, revision.cognitive_revision_id AS revision_id,
              cognition.cognition_id, revision.cognition_type, revision.uncertainty,
              revision.assertion_status, revision.created_at_ms,
              (SELECT COUNT(*) FROM json_each(?) AS term
               WHERE instr(lower(revision.applicability_json), lower(CAST(term.value AS TEXT))) > 0
              ) AS applicability_score,
              COALESCE((SELECT COUNT(*) FROM cg_topic_memberships AS topic
                        WHERE topic.cognition_id = cognition.cognition_id), 0)
              + COALESCE((SELECT COUNT(*) FROM cg_collection_items AS item
                          WHERE item.cognition_id = cognition.cognition_id), 0) AS organization_score,
              (SELECT COUNT(*) FROM cg_relations AS relation
               WHERE relation.lifecycle_state = 'ACTIVE'
                 AND relation.from_revision_id = revision.cognitive_revision_id)
              + (SELECT COUNT(*) FROM cg_relations AS relation
                 WHERE relation.lifecycle_state = 'ACTIVE'
                   AND relation.to_revision_id = revision.cognitive_revision_id
                   AND relation.from_revision_id <> revision.cognitive_revision_id) AS relation_score,
              CASE WHEN EXISTS (
                SELECT 1 FROM cg_relations AS relation
                WHERE relation.lifecycle_state = 'ACTIVE' AND relation.relation_type = 'CONTRADICTS'
                  AND relation.from_revision_id = revision.cognitive_revision_id
              ) OR EXISTS (
                SELECT 1 FROM cg_relations AS relation
                WHERE relation.lifecycle_state = 'ACTIVE' AND relation.relation_type = 'CONTRADICTS'
                  AND relation.to_revision_id = revision.cognitive_revision_id
              ) THEN 1 ELSE 0 END AS has_conflict,
              (SELECT COUNT(*) FROM cg_revision_evidence AS basis
               WHERE basis.cognitive_revision_id = revision.cognitive_revision_id
                 AND basis.link_role = 'BASIS') AS basis_count,
              (SELECT COUNT(*) FROM cg_revision_evidence AS basis
               JOIN se_source_revisions AS source_revision
                 ON source_revision.source_revision_id = basis.source_revision_id
               JOIN se_sources AS source ON source.source_id = source_revision.source_id
               WHERE basis.cognitive_revision_id = revision.cognitive_revision_id
                 AND basis.link_role = 'BASIS' AND source.lifecycle_state = 'ACTIVE'
                 AND source_revision.content_id IS NOT NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM dl_deletion_tombstones AS tombstone
                   WHERE lower(tombstone.target_type) = 'source'
                     AND tombstone.target_key = source.source_id
                 )) AS readable_basis_count
       FROM ranked
       JOIN cg_cognitions AS cognition ON cognition.cognition_id = ranked.cognition_id
       JOIN cg_revisions AS revision ON revision.cognitive_revision_id = ranked.revision_id
     )
     SELECT revision_id, cognition_id FROM enriched
     ORDER BY lane_score DESC,
              CASE cognition_type WHEN 'UserDirective' THEN 0 WHEN 'UserDecision' THEN 1 ELSE 2 END,
              has_conflict, uncertainty, (readable_basis_count < basis_count),
              applicability_score DESC, organization_score DESC, relation_score DESC,
              CASE assertion_status WHEN 'USER_CONFIRMED' THEN 0 ELSE 1 END,
              created_at_ms DESC, revision_id LIMIT ?`,
      JSON.stringify(candidates),
      JSON.stringify(request.terms),
      limit,
    )
    .map((row) => ({ revisionId: row.revision_id, cognitionId: row.cognition_id }));
}

function reciprocalRank(rank: number): number {
  return 1 / (60 + rank + 1);
}

function ftsTerm(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
