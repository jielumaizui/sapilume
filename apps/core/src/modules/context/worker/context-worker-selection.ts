import {
  dataUseGrantCovers,
  exactDataUseScope,
  parseDataUseScopeJson,
} from '../../data-lifecycle/data-lifecycle-contract.js';
import type { RetrievalVectorState } from '../context-contract.js';
import { SqliteCognitionVectorStore } from '../../../adapters/sqlite/cognition-vector-store.js';
import type { SqliteDatabase, SqliteValue } from '../../../adapters/sqlite/database.js';
import { modelDestinationFingerprint } from '../../../support/model-destination-fingerprint.js';
import type { ModelDestinationPolicy } from '../../user-control/user-control-contract.js';
import { retrievalEligibilityPredicate } from '../retrieval-eligibility-sql.js';
import type {
  ContextWorkerRequest,
  ContextWorkerResponse,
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

const VECTOR_ELIGIBLE_LIMIT = 100_000;
const LANE_OVERSAMPLE = 4;

/** The one readonly filter-first selector for Context and global Search. The
 * eligible relation is canonical SQL composed before either score lane; the
 * vector adapter receives the complete exact relation and never post-filters
 * ANN output. */
export function selectContextCandidates(
  db: SqliteDatabase,
  request: ContextWorkerRequest,
): ContextWorkerResponse {
  const base = {
    kind: 'RESULT' as const,
    requestId: request.requestId,
    generation: request.generation,
  };
  if (request.consumer === 'CONTEXT' && !hasContextDelivery(db, request)) {
    return { ...base, outcome: 'REJECTED' };
  }
  const owner = currentIndexOwner(db);
  if (owner === null) return { ...base, outcome: 'INDEX_STALE' };

  const eligibility = eligibilityQuery(request);
  const eligibleCount = db.get<{ count: number }>(
    `WITH eligible AS (${eligibility.sql}) SELECT count(*) AS count FROM eligible`,
    ...eligibility.parameters,
  )?.count ?? 0;
  const laneLimit = Math.min(400, request.limit * LANE_OVERSAMPLE);
  const lexical = lexicalCandidates(db, request, eligibility, laneLimit);
  let vectorState: RetrievalVectorState = request.vectorState;
  let vector: readonly RankedCandidate[] = [];
  if (request.vectorQuery !== null && request.vectorState === 'USED') {
    const validated = validateVectorQuery(db, request, owner);
    if (validated === null || eligibleCount > VECTOR_ELIGIBLE_LIMIT) {
      vectorState = 'DISABLED_STALE';
    } else {
      const eligible = db.all<{ revision_id: string }>(
        `WITH eligible AS (${eligibility.sql}) SELECT revision_id FROM eligible ORDER BY revision_id`,
        ...eligibility.parameters,
      ).map((row) => row.revision_id);
      vector = new SqliteCognitionVectorStore(db).query({
        generationId: request.vectorQuery.generationId,
        eligibleRevisionIds: eligible,
        queryVector: validated,
        limit: laneLimit,
      }).map((candidate, rank) => ({ ...candidate, score: reciprocalRank(rank) }));
    }
  }
  const continuous = request.consumer === 'CONTEXT'
    ? continuousCandidates(db, eligibility, request.limit)
    : [];
  const candidateRefs = rankCandidates(
    db,
    request,
    lexical,
    vector,
    continuous,
  );
  return {
    ...base,
    outcome: 'READY',
    candidateRefs: [...candidateRefs],
    trace: {
      evaluatedAtMs: request.evaluatedAtMs,
      cognitionWatermark: owner.watermark,
      contextWatermark: owner.context_watermark,
      eligibleCount,
      lexicalCandidateCount: lexical.length,
      vectorCandidateCount: vector.length,
      vectorState,
    },
  };
}

function hasContextDelivery(
  db: SqliteDatabase,
  request: Extract<ContextWorkerRequest, { consumer: 'CONTEXT' }>,
): boolean {
  const permissionGeneration = db.get<{ current_generation: number }>(
    `SELECT current_generation FROM dl_data_use_generations
     WHERE use_kind = 'CONTEXT_DELIVERY'`,
  )?.current_generation;
  if (permissionGeneration !== request.contextPermissionGeneration) return false;
  const scope = exactDataUseScope({ agent: request.agentRegistrationId });
  return db.all<{ scope_json: string }>(
    `SELECT scope_json FROM dl_data_use_grants
     WHERE use_kind = 'CONTEXT_DELIVERY' AND state = 'granted' AND user_id = ?`,
    request.userId,
  ).some((row) => dataUseGrantCovers(
    'CONTEXT_DELIVERY',
    parseDataUseScopeJson(row.scope_json),
    scope,
  ));
}

function currentIndexOwner(db: SqliteDatabase): OwnerState | null {
  const owner = db.get<OwnerState>(
    `SELECT watermark, context_watermark FROM cg_owner_state WHERE owner_id = 1`,
  );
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
  return owner !== undefined && lexical !== undefined && lexical.readiness === 'CURRENT' &&
    lexical.backlog_count === 0 && lexical.owner_watermark === lexical.latest_written &&
    lexical.owner_watermark === owner.watermark
    ? owner
    : null;
}

function eligibilityQuery(request: ContextWorkerRequest): {
  readonly sql: string;
  readonly parameters: readonly SqliteValue[];
} {
  const exceptionJoin = request.consumer === 'CONTEXT'
    ? `LEFT JOIN cg_delivery_exceptions AS exception
         ON exception.cognition_id = cognition.cognition_id
        AND exception.agent_registration_id = ?`
    : '';
  return {
    sql: `
      SELECT revision.cognitive_revision_id AS revision_id, cognition.cognition_id
      FROM cg_cognitions AS cognition
      JOIN cg_revisions AS revision
        ON revision.cognitive_revision_id = cognition.current_revision_id
       AND revision.cognition_id = cognition.cognition_id
      ${exceptionJoin}
      WHERE ${retrievalEligibilityPredicate(request.consumer === 'CONTEXT')}`,
    parameters: request.consumer === 'CONTEXT'
      ? [request.agentRegistrationId, request.evaluatedAtMs, request.evaluatedAtMs]
      : [request.evaluatedAtMs, request.evaluatedAtMs],
  };
}

function lexicalCandidates(
  db: SqliteDatabase,
  request: ContextWorkerRequest,
  eligibility: ReturnType<typeof eligibilityQuery>,
  limit: number,
): readonly RankedCandidate[] {
  if (request.terms.length === 0) return [];
  const match = request.consumer === 'GLOBAL_SEARCH'
    ? request.terms.map((term) => `${ftsTerm(term)}*`).join(' AND ')
    : request.terms.map(ftsTerm).join(' OR ');
  return db.all<{ revision_id: string; cognition_id: string }>(
    `WITH eligible AS (${eligibility.sql})
     SELECT eligible.revision_id, eligible.cognition_id
     FROM eligible
     JOIN app_cognition_fts AS lexical ON lexical.revision_id = eligible.revision_id
     WHERE app_cognition_fts MATCH ?
     ORDER BY bm25(app_cognition_fts), eligible.revision_id LIMIT ?`,
    ...eligibility.parameters,
    match,
    limit,
  ).map((row, rank) => ({
    revisionId: row.revision_id,
    cognitionId: row.cognition_id,
    score: reciprocalRank(rank),
  }));
}

function continuousCandidates(
  db: SqliteDatabase,
  eligibility: ReturnType<typeof eligibilityQuery>,
  limit: number,
): readonly RankedCandidate[] {
  return db.all<{ revision_id: string; cognition_id: string; cognition_type: string }>(
    `WITH eligible AS (${eligibility.sql})
     SELECT eligible.revision_id, eligible.cognition_id, revision.cognition_type
     FROM eligible
     JOIN cg_revisions AS revision ON revision.cognitive_revision_id = eligible.revision_id
     WHERE revision.cognition_type IN ('UserDirective', 'UserDecision', 'UserPreference')
     ORDER BY CASE revision.cognition_type
                WHEN 'UserDirective' THEN 0 WHEN 'UserDecision' THEN 1 ELSE 2 END,
              revision.created_at_ms DESC, eligible.revision_id LIMIT ?`,
    ...eligibility.parameters,
    limit,
  ).map((row, rank) => ({
    revisionId: row.revision_id,
    cognitionId: row.cognition_id,
    score: reciprocalRank(rank + 20),
  }));
}

function validateVectorQuery(
  db: SqliteDatabase,
  request: ContextWorkerRequest,
  owner: OwnerState,
): Float32Array | null {
  const proof = request.vectorQuery;
  if (proof === null) return null;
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
  if (generation === undefined || generation.status !== 'ACTIVE' ||
    generation.profile_id !== proof.profileId ||
    generation.profile_generation !== proof.profileGeneration ||
    generation.destination_fingerprint !== proof.destinationFingerprint ||
    generation.capability_fingerprint !== proof.capabilityFingerprint ||
    generation.model_id !== proof.modelId || generation.dimension !== proof.dimension ||
    generation.permission_id !== proof.indexPermissionId ||
    generation.permission_generation !== proof.indexPermissionGeneration ||
    generation.deletion_generation !== proof.deletionGeneration ||
    generation.cognition_watermark !== proof.cognitionWatermark ||
    generation.current_head_digest !== proof.currentHeadDigest ||
    owner.watermark !== proof.cognitionWatermark ||
    deletionGeneration !== proof.deletionGeneration ||
    activeHeadCount !== generation.expected_item_count) return null;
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
  if (profile === undefined || profile.model_role !== 'EMBEDDING' || profile.state !== 'active' ||
    profile.generation !== proof.profileGeneration || profile.model_id !== proof.modelId ||
    profile.capability_fingerprint !== proof.capabilityFingerprint ||
    JSON.parse(profile.limits_json).dimension !== proof.dimension ||
    modelDestinationFingerprint(
      JSON.parse(profile.destination_json) as ModelDestinationPolicy,
    ) !== proof.destinationFingerprint) return null;
  const currentPermissionGeneration = db.get<{ current_generation: number }>(
    `SELECT current_generation FROM dl_data_use_generations WHERE use_kind = 'MODEL_PROCESSING'`,
  )?.current_generation;
  if (currentPermissionGeneration !== proof.indexPermissionGeneration ||
    currentPermissionGeneration !== proof.queryPermissionGeneration) return null;
  const expectedBase = {
    processingLocation: 'REMOTE',
    provider: proof.profileId,
    profileGeneration: proof.profileGeneration,
    modelRole: 'EMBEDDING',
    destinationFingerprint: proof.destinationFingerprint,
  } as const;
  return grantCovers(db, request.userId, proof.indexPermissionId, exactDataUseScope({
    ...expectedBase,
    modelPurpose: 'EMBEDDING_INDEX',
  })) && grantCovers(db, request.userId, proof.queryPermissionId, exactDataUseScope({
    ...expectedBase,
    modelPurpose: 'EMBEDDING_QUERY',
  })) ? vector : null;
}

function grantCovers(
  db: SqliteDatabase,
  userId: string,
  permissionId: string,
  scope: ReturnType<typeof exactDataUseScope>,
): boolean {
  const grant = db.get<{ scope_json: string }>(
    `SELECT scope_json FROM dl_data_use_grants
     WHERE permission_id = ? AND use_kind = 'MODEL_PROCESSING'
       AND user_id = ? AND state = 'granted'`,
    permissionId,
    userId,
  );
  return grant !== undefined && dataUseGrantCovers(
    'MODEL_PROCESSING',
    parseDataUseScopeJson(grant.scope_json),
    scope,
  );
}

function rankCandidates(
  db: SqliteDatabase,
  request: ContextWorkerRequest,
  lexical: readonly RankedCandidate[],
  vector: readonly RankedCandidate[],
  continuous: readonly RankedCandidate[],
): readonly { revisionId: string; cognitionId: string }[] {
  const combined = new Map<string, RankedCandidate>();
  for (const lane of [lexical, vector, continuous]) {
    for (const candidate of lane) {
      const current = combined.get(candidate.revisionId);
      combined.set(candidate.revisionId, {
        revisionId: candidate.revisionId,
        cognitionId: candidate.cognitionId,
        score: (current?.score ?? 0) + candidate.score,
      });
    }
  }
  if (combined.size === 0) return [];
  const candidates = [...combined.values()].sort((left, right) =>
    right.score - left.score || left.revisionId.localeCompare(right.revisionId));
  return db.all<{ revision_id: string; cognition_id: string }>(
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
              COALESCE((SELECT COUNT(*) FROM cg_relations AS relation
                        WHERE relation.lifecycle_state = 'ACTIVE'
                          AND (relation.from_revision_id = revision.cognitive_revision_id
                            OR relation.to_revision_id = revision.cognitive_revision_id)), 0) AS relation_score,
              CASE WHEN EXISTS (
                SELECT 1 FROM cg_relations AS relation
                WHERE relation.lifecycle_state = 'ACTIVE' AND relation.relation_type = 'CONTRADICTS'
                  AND (relation.from_revision_id = revision.cognitive_revision_id
                    OR relation.to_revision_id = revision.cognitive_revision_id)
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
    request.limit,
  ).map((row) => ({ revisionId: row.revision_id, cognitionId: row.cognition_id }));
}

function reciprocalRank(rank: number): number {
  return 1 / (60 + rank + 1);
}

function ftsTerm(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
