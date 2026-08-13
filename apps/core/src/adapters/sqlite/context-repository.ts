import { randomUUID } from 'node:crypto';
import {
  dataUseGrantCovers,
  exactDataUseScope,
  parseDataUseScopeJson,
} from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SqliteDatabase } from './database.js';
import type {
  ContextExplanationSummary,
  ContextPackExplanation,
  ContextPackItem,
  ContextPackSnapshot,
  ContextRepository,
  PreparedContextPack,
} from '../../modules/context/context-contract.js';
import { ContextStateCorrupt } from '../../modules/context/context.js';

/** Context persistence plus its atomic final reads from canonical owner facts. */
export class SqliteContextRepository implements ContextRepository {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  finalRecheck(
    prepared: PreparedContextPack,
    committedAtMs: number,
  ): 'OK' | 'INDEX_STALE' | 'REJECTED' {
    const cognitionWatermark = Number(prepared.cognitionWatermark);
    const permissionGeneration = this.db.get<{ current_generation: number }>(
      `SELECT current_generation FROM dl_data_use_generations
       WHERE use_kind = 'CONTEXT_DELIVERY'`,
    )?.current_generation;
    if (permissionGeneration !== prepared.request.contextPermissionGeneration) return 'REJECTED';
    // Owner-direct recheck: the exact receiving-Agent grant the request was
    // authorized under must still be granted at the same generation.
    const grants = this.db.all<{ scope_json: string }>(
      `SELECT scope_json FROM dl_data_use_grants
       WHERE use_kind = 'CONTEXT_DELIVERY' AND state = 'granted'
         AND user_id = ? AND generation = ?`,
      prepared.request.userId,
      prepared.request.contextPermissionGeneration,
    );
    const requestScope = exactDataUseScope({ agent: prepared.request.agentRegistrationId });
    if (!grants.some((row) => dataUseGrantCovers(
      'CONTEXT_DELIVERY',
      parseDataUseScopeJson(row.scope_json),
      requestScope,
    ))) return 'REJECTED';
    const owner = this.db.get<{ watermark: number; context_watermark: number }>(
      `SELECT watermark, context_watermark FROM cg_owner_state WHERE owner_id = 1`,
    );
    if (owner === undefined || !Number.isSafeInteger(cognitionWatermark)
      || owner.watermark !== cognitionWatermark
      || owner.context_watermark !== prepared.contextWatermark) return 'INDEX_STALE';
    if (prepared.items.length === 0) return 'OK';
    const refs = JSON.stringify(prepared.items.map((item) => ({
      cognitionId: item.cognitionId,
      revisionId: item.revisionId,
    })));
    const counts = this.db.get<{ current_count: number; eligible_count: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN
           cognition.current_revision_id = revision.cognitive_revision_id
           AND cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
           THEN 1 ELSE 0 END), 0) AS current_count,
         COALESCE(SUM(CASE WHEN
           cognition.current_revision_id = revision.cognitive_revision_id
           AND cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
           AND COALESCE(exception.decision, 'INHERIT') != 'DENY'
           AND EXISTS (
             SELECT 1 FROM json_each(revision.allowed_influence_json)
             WHERE value = 'RETRIEVAL'
           )
           AND (revision.temporal_validity NOT IN ('EFFECTIVE_FROM', 'EFFECTIVE_DURING')
                OR revision.effective_from_ms <= ?)
           AND (revision.temporal_validity NOT IN ('EXPIRES_AT', 'EFFECTIVE_DURING')
                OR revision.expires_at_ms > ?)
           THEN 1 ELSE 0 END), 0) AS eligible_count
       FROM json_each(?) AS requested
       JOIN cg_cognitions AS cognition
         ON cognition.cognition_id = json_extract(requested.value, '$.cognitionId')
       JOIN cg_revisions AS revision
         ON revision.cognitive_revision_id = json_extract(requested.value, '$.revisionId')
        AND revision.cognition_id = cognition.cognition_id
       LEFT JOIN cg_delivery_exceptions AS exception
         ON exception.cognition_id = cognition.cognition_id
        AND exception.agent_registration_id = ?`,
      committedAtMs,
      committedAtMs,
      refs,
      prepared.request.agentRegistrationId,
    );
    if (counts?.current_count !== prepared.items.length) return 'INDEX_STALE';
    return counts.eligible_count === prepared.items.length ? 'OK' : 'REJECTED';
  }

  persist(prepared: PreparedContextPack): void {
    const cognitionWatermark = Number(prepared.cognitionWatermark);
    if (!Number.isSafeInteger(cognitionWatermark) || cognitionWatermark < 0) {
      throw new ContextStateCorrupt();
    }
    this.db.run(
      `INSERT INTO ct_context_packs (
         pack_id, pack_identity, request_identity, run_id, agent_registration_id,
         connector_installation_id, agent_session_generation, native_session_id,
         native_turn_id, context_permission_generation, deletion_generation_observed,
         cognition_watermark, renderer_version, rendered_content, truncated,
         evaluated_at_ms, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      prepared.packId,
      prepared.packIdentity,
      prepared.requestIdentity,
      prepared.runId,
      prepared.request.agentRegistrationId,
      prepared.request.connectorInstallationId,
      prepared.request.agentSessionGeneration,
      prepared.request.nativeSessionId,
      prepared.request.nativeTurnId,
      prepared.request.contextPermissionGeneration,
      prepared.request.deletionGenerationObserved,
      cognitionWatermark,
      prepared.rendererVersion,
      prepared.renderedContent,
      prepared.truncated ? 1 : 0,
      prepared.evaluatedAtMs,
      Date.now(),
    );
    for (const [ordinal, item] of prepared.items.entries()) {
      this.db.run(
        `INSERT INTO ct_context_pack_items (
           pack_id, ordinal, cognition_id, cognitive_revision_id, cognition_type,
           statement, applicability_summary, allowed_influence_json, temporal_summary,
           uncertainty, conflict_notice, provenance_health, inclusion_codes_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        prepared.packId,
        ordinal,
        item.cognitionId,
        item.revisionId,
        item.type,
        item.statement,
        item.applicabilitySummary,
        JSON.stringify(item.allowedInfluence),
        item.temporalSummary,
        item.uncertainty,
        item.conflictNotice,
        item.provenanceHealth,
        JSON.stringify(item.inclusionCodes),
      );
    }
    for (const sourceId of prepared.sourceIds) {
      this.db.run(
        `INSERT INTO ct_context_pack_sources (pack_id, source_id) VALUES (?, ?)`,
        prepared.packId,
        sourceId,
      );
    }
    for (const decision of prepared.decisions) {
      this.db.run(
        `INSERT INTO ct_context_decisions (
           decision_id, pack_id, cognition_id, cognitive_revision_id, outcome,
           reason_codes_json, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        randomUUID(),
        prepared.packId,
        decision.cognitionId,
        decision.revisionId,
        decision.outcome,
        JSON.stringify(decision.reasonCodes),
        prepared.evaluatedAtMs,
      );
    }
  }

  readFrozen(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextPackSnapshot | null {
    const row = this.db.get<{ pack_identity: string; rendered_content: string; truncated: number }>(
      `SELECT pack_identity, rendered_content, truncated FROM ct_context_packs
       WHERE run_id = ? AND native_turn_id = ? AND pack_identity = ? AND invalidated_at_ms IS NULL`,
      input.runId,
      input.nativeTurnId,
      input.packIdentity,
    );
    return row === undefined ? null : {
      packIdentity: row.pack_identity,
      content: row.rendered_content,
      truncated: row.truncated === 1,
    };
  }

  explanationSummary(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextExplanationSummary | null {
    const pack = this.db.get<{ pack_id: string; truncated: number }>(
      `SELECT pack_id, truncated FROM ct_context_packs
       WHERE run_id = ? AND native_turn_id = ? AND pack_identity = ? AND invalidated_at_ms IS NULL`,
      input.runId,
      input.nativeTurnId,
      input.packIdentity,
    );
    if (pack === undefined) return null;
    const counts = this.db.get<{ included: number; excluded: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN outcome = 'INCLUDED' THEN 1 ELSE 0 END), 0) AS included,
         COALESCE(SUM(CASE WHEN outcome = 'EXCLUDED' THEN 1 ELSE 0 END), 0) AS excluded
       FROM ct_context_decisions WHERE pack_id = ?`,
      pack.pack_id,
    );
    const reasons = this.db.all<{ reason_codes_json: string }>(
      `SELECT reason_codes_json FROM ct_context_decisions
       WHERE pack_id = ? ORDER BY created_at_ms, decision_id LIMIT 16`,
      pack.pack_id,
    ).flatMap((row) => JSON.parse(row.reason_codes_json) as string[]);
    return {
      includedCount: counts?.included ?? 0,
      excludedCount: counts?.excluded ?? 0,
      truncated: pack.truncated === 1,
      reasonCodes: [...new Set(reasons)].slice(0, 16),
    };
  }

  readExplanation(packId: string): ContextPackExplanation | null {
    const pack = this.db.get<{
      pack_id: string;
      pack_identity: string;
      run_id: string;
      native_turn_id: string;
      truncated: number;
      evaluated_at_ms: number;
    }>(
      `SELECT pack_id, pack_identity, run_id, native_turn_id, truncated, evaluated_at_ms
       FROM ct_context_packs WHERE pack_id = ? AND invalidated_at_ms IS NULL`,
      packId,
    );
    if (pack === undefined) return null;
    const itemRows = this.db.all<{
      cognition_id: string;
      cognitive_revision_id: string;
      cognition_type: string;
      statement: string;
      applicability_summary: string;
      allowed_influence_json: string;
      temporal_summary: string;
      uncertainty: number;
      conflict_notice: string | null;
      provenance_health: 'HEALTHY' | 'DEGRADED' | 'MISSING';
      inclusion_codes_json: string;
    }>(
      `SELECT cognition_id, cognitive_revision_id, cognition_type, statement,
              applicability_summary, allowed_influence_json, temporal_summary,
              uncertainty, conflict_notice, provenance_health, inclusion_codes_json
       FROM ct_context_pack_items WHERE pack_id = ? ORDER BY ordinal`,
      pack.pack_id,
    );
    const items = new Map<string, ContextPackItem>(itemRows.map((row) => [
      row.cognitive_revision_id,
      {
        cognitionId: row.cognition_id,
        revisionId: row.cognitive_revision_id,
        type: row.cognition_type as ContextPackItem['type'],
        applicabilitySummary: row.applicability_summary,
        statement: row.statement,
        allowedInfluence: JSON.parse(row.allowed_influence_json) as ContextPackItem['allowedInfluence'],
        temporalSummary: row.temporal_summary,
        uncertainty: row.uncertainty,
        conflictNotice: row.conflict_notice,
        provenanceHealth: row.provenance_health,
        inclusionCodes: JSON.parse(row.inclusion_codes_json) as ContextPackItem['inclusionCodes'],
      },
    ]));
    const decisions = this.db.all<{
      cognition_id: string | null;
      cognitive_revision_id: string | null;
      outcome: 'INCLUDED' | 'EXCLUDED';
      reason_codes_json: string;
    }>(
      `SELECT cognition_id, cognitive_revision_id, outcome, reason_codes_json
       FROM ct_context_decisions WHERE pack_id = ? ORDER BY created_at_ms, decision_id`,
      pack.pack_id,
    ).map((row) => ({
      cognitionId: row.cognition_id,
      revisionId: row.cognitive_revision_id,
      outcome: row.outcome,
      reasonCodes: JSON.parse(row.reason_codes_json) as ContextPackExplanation['decisions'][number]['reasonCodes'],
      item: row.cognitive_revision_id === null ? null : (items.get(row.cognitive_revision_id) ?? null),
    }));
    return {
      packId: pack.pack_id,
      packIdentity: pack.pack_identity,
      runId: pack.run_id,
      nativeTurnId: pack.native_turn_id,
      evaluatedAtMs: pack.evaluated_at_ms,
      status: 'FROZEN',
      truncated: pack.truncated === 1,
      decisions,
    };
  }

  findLatestPackForCognition(cognitionId: string): string | null {
    return this.db.get<{ pack_id: string }>(
      `SELECT pack.pack_id FROM ct_context_packs AS pack
       WHERE pack.invalidated_at_ms IS NULL AND EXISTS (
         SELECT 1 FROM ct_context_decisions AS decision
         WHERE decision.pack_id = pack.pack_id AND decision.cognition_id = ?
       )
       ORDER BY pack.created_at_ms DESC, pack.pack_id DESC LIMIT 1`,
      cognitionId,
    )?.pack_id ?? null;
  }

  invalidateSource(sourceId: string, nowMs: number): number {
    return this.db.transaction(() => {
      this.db.run(
        `INSERT INTO ct_work_receipts (
           receipt_id, receipt_kind, pack_id, state, due_at_ms, created_at_ms, completed_at_ms
         )
         SELECT 'source-invalidation:' || pack.pack_id, 'SOURCE_INVALIDATION',
                pack.pack_id, 'completed', ?, ?, ?
         FROM ct_context_pack_sources AS source
         JOIN ct_context_packs AS pack ON pack.pack_id = source.pack_id
         WHERE source.source_id = ? AND pack.invalidated_at_ms IS NULL`,
        nowMs,
        nowMs,
        nowMs,
        sourceId,
      );
      return this.db.run(
        `UPDATE ct_context_packs
         SET invalidated_at_ms = ?, invalidation_reason = 'SOURCE_DELETED'
         WHERE invalidated_at_ms IS NULL AND pack_id IN (
           SELECT pack_id FROM ct_context_pack_sources WHERE source_id = ?
         )`,
        nowMs,
        sourceId,
      ).changes;
    });
  }

  purgeExpired(cutoffMs: number): number {
    return this.db.run('DELETE FROM ct_context_packs WHERE created_at_ms < ?', cutoffMs).changes;
  }
}
