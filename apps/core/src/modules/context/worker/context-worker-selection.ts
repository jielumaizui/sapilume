import { hasCapabilityExecution } from './context-capability-eligibility.js';
import { createHash } from 'node:crypto';
import { dataUseGrantCovers, exactDataUseScope, parseDataUseScopeJson } from '../../data-lifecycle/data-lifecycle-contract.js';
import type { RetrievalEligibilityRejectionCounts, RetrievalLexicalState, RetrievalRelationState, RetrievalVectorState } from '../context-contract.js';
import { CognitionVectorQueryCapacityExceeded, SqliteCognitionVectorStore } from '../../../adapters/sqlite/cognition-vector-store.js';
import type { SqliteDatabase, SqliteValue } from '../../../adapters/sqlite/database.js';
import { modelDestinationFingerprint } from '../../../support/model-destination-fingerprint.js';
import type { ModelDestinationPolicy } from '../../user-control/user-control-contract.js';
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

interface ModelGrantRow {
  readonly permission_id: string;
  readonly scope_json: string;
  readonly generation: number;
}

interface RetrievalEligibilitySnapshot {
  readonly owner: OwnerState;
  readonly deletionGeneration: number;
  readonly eligible: readonly {
    readonly revisionId: string;
    readonly cognitionId: string;
  }[];
  readonly relation: {
    readonly sql: string;
    readonly parameters: readonly SqliteValue[];
  };
  readonly digest: string;
  readonly rejectionCounts: RetrievalEligibilityRejectionCounts;
}

const LANE_OVERSAMPLE = 4;

/** The one readonly filter-first selector for Context and global Search. The
 * eligible relation is canonical SQL composed before either score lane; the
 * vector adapter receives the complete exact relation and never post-filters
 * ANN output. */
export function selectContextCandidates(db: SqliteDatabase, request: ContextWorkerSelectionRequest): ContextWorkerResponse {
  return db.transaction(() => selectFromSnapshot(db, request));
}

/** Both arms use the published selector under one readonly SQLite snapshot. */
export function selectContextCandidatePair(db: SqliteDatabase, request: ContextWorkerPairSelectionRequest): ContextWorkerResponse {
  return db.transaction(() => {
    const { arms, ...shared } = request;
    const selectArm = (arm: (typeof arms)[number]) =>
      selectFromSnapshot(db, {
        ...shared,
        kind: 'SELECT',
        evaluationPair: true,
        weightMode: arm.weightMode,
        vectorState: arm.vectorEnabled ? request.vectorState : 'DISABLED_POLICY',
        vectorQuery: arm.vectorEnabled ? request.vectorQuery : null,
      });
    const baseline = selectArm(arms[0]);
    if (baseline.outcome !== 'READY') return baseline;
    const candidate = selectArm(arms[1]);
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

function selectFromSnapshot(db: SqliteDatabase, request: ContextWorkerSelectionRequest & { readonly evaluationPair?: true }): ContextWorkerResponse {
  const base = {
    kind: 'RESULT' as const,
    requestId: request.requestId,
    generation: request.generation,
  };
  if (request.consumer === 'CONTEXT' && !hasContextDelivery(db, request)) {
    return { ...base, outcome: 'REJECTED' };
  }
  if (request.consumer === 'WORKSHOP_ANALYSIS' && !hasCapabilityExecution(db, request)) {
    return { ...base, outcome: 'REJECTED' };
  }
  const snapshot = captureEligibilitySnapshot(db, request);
  if (snapshot === null) return { ...base, outcome: 'INDEX_STALE' };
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
            eligibleRevisionIds: snapshot.eligible.map((candidate) => candidate.revisionId),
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
  const protectedRefs = request.consumer !== 'GLOBAL_SEARCH' ? protectedCandidates(db, snapshot.relation, lexical, Math.min(request.limit, 80)) : [];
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
      eligibleCount: snapshot.eligible.length,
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

function captureEligibilitySnapshot(db: SqliteDatabase, request: EligibilityRequest): RetrievalEligibilitySnapshot | null {
  const owner = currentIndexOwner(db);
  const deletionGeneration = db.get<{ deletion_generation: number }>(
    `SELECT deletion_generation FROM dl_owner_generation_watermarks WHERE metadata_id = 1`,
  )?.deletion_generation;
  if (owner === null || deletionGeneration === undefined) return null;
  const evaluation = eligibilityEvaluation(request);
  const rows = db.all<{
    revision_id: string;
    cognition_id: string;
    decision: keyof RetrievalEligibilityRejectionCounts | 'ELIGIBLE';
  }>(`${evaluation.sql} ORDER BY revision_id`, ...evaluation.parameters);
  const rejectionCounts: Record<keyof RetrievalEligibilityRejectionCounts, number> = {
    DELIVERY_DENIED: 0,
    INFLUENCE_NOT_RETRIEVAL: 0,
    NOT_YET_EFFECTIVE: 0,
    TEMPORALLY_EXPIRED: 0,
  };
  const eligible = rows.flatMap((row) => {
    if (row.decision !== 'ELIGIBLE') {
      rejectionCounts[row.decision] += 1;
      return [];
    }
    return [{ revisionId: row.revision_id, cognitionId: row.cognition_id }];
  });
  const eligibleRelationJson = JSON.stringify(eligible.map((candidate) => [candidate.revisionId, candidate.cognitionId]));
  const relation = {
    sql: `SELECT revision_id, cognition_id FROM (${evaluation.sql})
          WHERE decision = 'ELIGIBLE'`,
    parameters: evaluation.parameters,
  };
  const digest = createHash('sha256')
    .update('sapilume-retrieval-eligibility-v1\0')
    .update(String(owner.watermark))
    .update('\0')
    .update(String(owner.context_watermark))
    .update('\0')
    .update(String(deletionGeneration))
    .update('\0')
    .update(String(request.evaluatedAtMs))
    .update('\0')
    .update(eligibleRelationJson)
    .digest('hex');
  return {
    owner,
    deletionGeneration,
    eligible,
    relation,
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

function eligibilityEvaluation(request: EligibilityRequest): {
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
                 ${retrievalEligibilityDecision(deliveryScoped)} AS decision
      FROM cg_cognitions AS cognition
      JOIN cg_revisions AS revision
        ON revision.cognitive_revision_id = cognition.current_revision_id
       AND revision.cognition_id = cognition.cognition_id
      ${exceptionJoin}
      WHERE cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE' ${workshopRestriction}`,
    parameters: deliveryScoped
      ? [request.evaluatedAtMs, request.evaluatedAtMs, request.agentRegistrationId]
      : request.consumer === 'WORKSHOP_ANALYSIS'
        ? [request.evaluatedAtMs, request.evaluatedAtMs, request.executionId, request.executionId]
        : [request.evaluatedAtMs, request.evaluatedAtMs],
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
       OR eligible.cognition_id IN (SELECT value FROM query_refs))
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
     WHERE revision.cognition_type IN ('UserDirective', 'UserDecision', 'UserPreference')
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

function protectedCandidates(
  db: SqliteDatabase,
  eligibleRelation: RetrievalEligibilitySnapshot['relation'],
  lexical: readonly RankedCandidate[],
  limit: number,
): readonly { revisionId: string; cognitionId: string }[] {
  return db
    .all<{ revision_id: string; cognition_id: string }>(
      `WITH eligible AS (${eligibleRelation.sql}), lexical_rank AS MATERIALIZED (
         SELECT json_extract(value, '$.revisionId') AS revision_id,
                CAST(key AS INTEGER) AS ordinal FROM json_each(?)
       )
       SELECT eligible.revision_id, eligible.cognition_id
       FROM eligible
       JOIN cg_revisions AS revision ON revision.cognitive_revision_id = eligible.revision_id
       LEFT JOIN lexical_rank ON lexical_rank.revision_id = eligible.revision_id
       WHERE revision.cognition_type IN ('UserDirective', 'UserDecision', 'UserPreference')
          OR EXISTS (
            SELECT 1 FROM cg_relations AS relation
            WHERE relation.lifecycle_state = 'ACTIVE' AND relation.relation_type = 'CONTRADICTS'
              AND relation.from_revision_id = eligible.revision_id
          )
          OR EXISTS (
            SELECT 1 FROM cg_relations AS relation
            WHERE relation.lifecycle_state = 'ACTIVE' AND relation.relation_type = 'CONTRADICTS'
              AND relation.to_revision_id = eligible.revision_id
          )
       ORDER BY CASE revision.cognition_type
                  WHEN 'UserDirective' THEN 0 WHEN 'UserDecision' THEN 1
                  WHEN 'UserPreference' THEN 2 ELSE 3 END,
                lexical_rank.ordinal IS NULL, lexical_rank.ordinal, eligible.revision_id
       LIMIT ?`,
      ...eligibleRelation.parameters,
      JSON.stringify(lexical),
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

function validateVectorQuery(
  db: SqliteDatabase,
  request: ContextWorkerSelectionRequest & { readonly evaluationPair?: true },
  owner: OwnerState,
): Float32Array | null {
  const proof = request.vectorQuery;
  if (proof === null) return null;
  const queryPurpose = proof.queryPurpose ?? 'EMBEDDING_QUERY';
  if (queryPurpose !== (request.evaluationPair ? 'EVOLUTION_EVALUATION' : 'EMBEDDING_QUERY')) return null;
  const bytes = Buffer.from(proof.vectorBase64, 'base64');
  if (bytes.byteLength !== proof.dimension * Float32Array.BYTES_PER_ELEMENT) return null;
  const copied = Uint8Array.from(bytes);
  const vector = new Float32Array(copied.buffer);
  let magnitude = 0;
  for (const value of vector) magnitude += value * value;
  if (!Number.isFinite(magnitude) || magnitude <= 0) return null;
  const generation = db.get<{
    profile_id: string;
    profile_generation: number;
    destination_fingerprint: string;
    capability_fingerprint: string;
    model_id: string;
    dimension: number;
    permission_id: string;
    permission_generation: number;
    deletion_generation: number;
    cognition_watermark: number;
    current_head_digest: string;
    expected_item_count: number;
    status: string;
  }>(
    `SELECT profile_id, profile_generation, destination_fingerprint,
            capability_fingerprint, model_id, dimension, permission_id,
            permission_generation, deletion_generation, cognition_watermark,
            current_head_digest, expected_item_count, status
     FROM app_cognition_vector_generations WHERE generation_id = ?`,
    proof.generationId,
  );
  const deletionGeneration = db.get<{ deletion_generation: number }>(
    `SELECT deletion_generation FROM dl_owner_generation_watermarks WHERE metadata_id = 1`,
  )?.deletion_generation;
  const activeHeadCount = db.get<{ count: number }>(
    `SELECT count(*) AS count FROM cg_cognitions AS cognition
     JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
     WHERE cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'`,
  )?.count;
  if (
    generation === undefined ||
    generation.status !== 'ACTIVE' ||
    generation.profile_id !== proof.profileId ||
    generation.profile_generation !== proof.profileGeneration ||
    generation.destination_fingerprint !== proof.destinationFingerprint ||
    generation.capability_fingerprint !== proof.capabilityFingerprint ||
    generation.model_id !== proof.modelId ||
    generation.dimension !== proof.dimension ||
    generation.permission_id !== proof.indexPermissionId ||
    generation.permission_generation !== proof.indexPermissionGeneration ||
    generation.deletion_generation !== proof.deletionGeneration ||
    generation.cognition_watermark !== proof.cognitionWatermark ||
    generation.current_head_digest !== proof.currentHeadDigest ||
    owner.watermark !== proof.cognitionWatermark ||
    deletionGeneration !== proof.deletionGeneration ||
    activeHeadCount !== generation.expected_item_count
  )
    return null;
  const profile = db.get<{
    model_role: string;
    model_id: string;
    destination_json: string;
    limits_json: string;
    capability_fingerprint: string | null;
    state: string;
    generation: number;
  }>(
    `SELECT model_role, model_id, destination_json, limits_json,
            capability_fingerprint, state, generation
     FROM uc_cognition_model_profiles WHERE profile_id = ?`,
    proof.profileId,
  );
  if (
    profile === undefined ||
    profile.model_role !== 'EMBEDDING' ||
    profile.state !== 'active' ||
    profile.generation !== proof.profileGeneration ||
    profile.model_id !== proof.modelId ||
    profile.capability_fingerprint !== proof.capabilityFingerprint ||
    JSON.parse(profile.limits_json).dimension !== proof.dimension ||
    modelDestinationFingerprint(JSON.parse(profile.destination_json) as ModelDestinationPolicy) !== proof.destinationFingerprint
  )
    return null;
  const expectedBase = {
    processingLocation: 'REMOTE',
    provider: proof.profileId,
    profileGeneration: proof.profileGeneration,
    modelRole: 'EMBEDDING',
    destinationFingerprint: proof.destinationFingerprint,
  } as const;
  const grants = db.all<ModelGrantRow>(
    `SELECT permission_id, scope_json, generation FROM dl_data_use_grants
     WHERE use_kind = 'MODEL_PROCESSING' AND user_id = ? AND state = 'granted'`,
    request.userId,
  );
  return exactGrantCovers(
    grants,
    proof.indexPermissionId,
    proof.indexPermissionGeneration,
    exactDataUseScope({
      ...expectedBase,
      modelPurpose: 'EMBEDDING_INDEX',
    }),
  ) &&
    exactGrantCovers(
      grants,
      proof.queryPermissionId,
      proof.queryPermissionGeneration,
      exactDataUseScope({
        ...expectedBase,
        modelPurpose: queryPurpose,
      }),
    )
    ? vector
    : null;
}

function exactGrantCovers(grants: readonly ModelGrantRow[], permissionId: string, generation: number, scope: ReturnType<typeof exactDataUseScope>): boolean {
  const matching = grants.filter((grant) => dataUseGrantCovers('MODEL_PROCESSING', parseDataUseScopeJson(grant.scope_json), scope));
  return matching.length === 1 && matching[0]!.permission_id === permissionId && matching[0]!.generation === generation;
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
