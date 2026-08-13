import {
  dataUseGrantCovers,
  exactDataUseScope,
  parseDataUseScopeJson,
} from '../../data-lifecycle/data-lifecycle-contract.js';
import type { SqliteDatabase } from '../../../adapters/sqlite/database.js';
import type {
  ContextWorkerRequest,
  ContextWorkerResponse,
} from './context-worker-protocol.js';

export function selectContextCandidates(
  db: SqliteDatabase,
  request: ContextWorkerRequest,
): ContextWorkerResponse {
  const base = {
    kind: 'RESULT' as const,
    requestId: request.requestId,
    generation: request.generation,
  };
  const permissionGeneration = db.get<{ current_generation: number }>(
    `SELECT current_generation FROM dl_data_use_generations
     WHERE use_kind = 'CONTEXT_DELIVERY'`,
  )?.current_generation;
  const grants = db.all<{ scope_json: string }>(
    `SELECT scope_json FROM dl_data_use_grants
     WHERE use_kind = 'CONTEXT_DELIVERY' AND state = 'granted'
       AND user_id = ? AND generation = ?`,
    request.userId,
    request.contextPermissionGeneration,
  );
  const requestScope = exactDataUseScope({ agent: request.agentRegistrationId });
  if (
    permissionGeneration !== request.contextPermissionGeneration ||
    !grants.some((row) => dataUseGrantCovers(
      'CONTEXT_DELIVERY',
      parseDataUseScopeJson(row.scope_json),
      requestScope,
    ))
  ) return { ...base, outcome: 'REJECTED' };

  const owner = db.get<{ watermark: number; context_watermark: number }>(
    `SELECT watermark, context_watermark FROM cg_owner_state WHERE owner_id = 1`,
  );
  const lexical = db.get<{
    owner_watermark: number; readiness: string; backlog_count: number; latest_written: number;
  }>(
    `SELECT owner_watermark, readiness, backlog_count,
            latest_written_owner_watermark AS latest_written
     FROM app_cognition_fts_watermark WHERE metadata_id = 1`,
  );
  if (owner === undefined || lexical === undefined || lexical.readiness !== 'CURRENT'
    || lexical.backlog_count !== 0 || lexical.owner_watermark !== lexical.latest_written
    || lexical.owner_watermark !== owner.watermark) {
    return { ...base, outcome: 'INDEX_STALE' };
  }

  const hardEligibility = `
    cognition.current_revision_id = revision.cognitive_revision_id
    AND cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
    AND COALESCE(exception.decision, 'INHERIT') != 'DENY'
    AND EXISTS (
      SELECT 1 FROM json_each(revision.allowed_influence_json) WHERE value = 'RETRIEVAL'
    )
    AND (revision.temporal_validity NOT IN ('EFFECTIVE_FROM', 'EFFECTIVE_DURING')
         OR revision.effective_from_ms <= ?)
    AND (revision.temporal_validity NOT IN ('EXPIRES_AT', 'EFFECTIVE_DURING')
         OR revision.expires_at_ms > ?)`;
  const continuousTypes = ['UserDirective', 'UserDecision', 'UserPreference'] as const;
  const candidateCtes: string[] = [];
  const candidateSources: string[] = [];
  const candidateParameters: Array<string | number> = [];
  if (request.terms.length > 0) {
    candidateSources.push('lexical_candidates');
    candidateCtes.push(`lexical_candidates AS (
      SELECT lexical.revision_id, lexical.cognition_id,
             0 AS source_rank, lexical.rank AS lexical_rank
      FROM app_cognition_fts AS lexical
      JOIN cg_revisions AS revision
        ON revision.cognitive_revision_id = lexical.revision_id
      JOIN cg_cognitions AS cognition ON cognition.cognition_id = lexical.cognition_id
      LEFT JOIN cg_delivery_exceptions AS exception
        ON exception.cognition_id = cognition.cognition_id
       AND exception.agent_registration_id = ?
      WHERE app_cognition_fts MATCH ? AND ${hardEligibility}
      ORDER BY lexical.rank LIMIT ?
    )`);
    candidateParameters.push(
      request.agentRegistrationId,
      request.terms.map(ftsTerm).join(' OR '),
      request.evaluatedAtMs,
      request.evaluatedAtMs,
      request.limit,
    );
  }
  for (const [priority, cognitionType] of continuousTypes.entries()) {
    candidateSources.push(`continuous_${priority}`);
    candidateCtes.push(`continuous_${priority} AS (
      SELECT revision.cognitive_revision_id AS revision_id, cognition.cognition_id,
             1 AS source_rank, 0 AS lexical_rank
      FROM cg_revisions AS revision
      JOIN cg_cognitions AS cognition ON cognition.cognition_id = revision.cognition_id
      LEFT JOIN cg_delivery_exceptions AS exception
        ON exception.cognition_id = cognition.cognition_id
       AND exception.agent_registration_id = ?
      WHERE revision.cognition_type = '${cognitionType}' AND ${hardEligibility}
      ORDER BY revision.created_at_ms DESC, revision.cognitive_revision_id LIMIT ?
    )`);
    candidateParameters.push(
      request.agentRegistrationId,
      request.evaluatedAtMs,
      request.evaluatedAtMs,
      request.limit,
    );
  }
  const candidateRefs = db.all<{ revision_id: string; cognition_id: string }>(
    `WITH ${candidateCtes.join(', ')}, candidate_pool AS (
       ${candidateSources.map((source) => `SELECT * FROM ${source}`).join(' UNION ALL ')}
     ), ranked AS (
       SELECT revision_id, cognition_id, MIN(source_rank) AS relevance_rank,
              MIN(lexical_rank) AS lexical_rank
       FROM candidate_pool GROUP BY revision_id, cognition_id
     ), enriched AS (
       SELECT ranked.relevance_rank, ranked.lexical_rank,
              revision.cognitive_revision_id AS revision_id,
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
     ORDER BY relevance_rank, lexical_rank,
              CASE cognition_type WHEN 'UserDirective' THEN 0 WHEN 'UserDecision' THEN 1 ELSE 2 END,
              has_conflict, uncertainty, (readable_basis_count < basis_count),
              applicability_score DESC, organization_score DESC, relation_score DESC,
              CASE assertion_status WHEN 'USER_CONFIRMED' THEN 0 ELSE 1 END,
              created_at_ms DESC, revision_id
     LIMIT ?`,
    ...candidateParameters,
    JSON.stringify(request.terms),
    request.limit,
  ).map((row) => ({ revisionId: row.revision_id, cognitionId: row.cognition_id }));
  return {
    ...base,
    outcome: 'READY',
    cognitionWatermark: owner.watermark,
    contextWatermark: owner.context_watermark,
    candidateRefs,
  };
}

function ftsTerm(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
