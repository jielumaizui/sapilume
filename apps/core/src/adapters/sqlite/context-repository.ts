import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';
import type {
  ContextExplanationSummary,
  ContextPackExplanation,
  ContextPackItem,
  ContextPackSnapshot,
  ContextRepository,
  PreparedContextPack,
} from '../../modules/context/context-contract.js';

/** SQLite adapter for Context only; it never reads cg_*, se_* or ar_* tables. */
export class SqliteContextRepository implements ContextRepository {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  persist(prepared: PreparedContextPack): void {
    this.db.run(
      `INSERT INTO ct_context_packs
         (pack_id, pack_identity, request_identity, run_id, project_id, agent_registration_id,
          connector_installation_id, agent_session_generation, native_session_id, native_turn_id, context_permission_generation,
          deletion_generation_observed, cognition_watermark, renderer_version,
          rendered_content, truncated, created_at_ms, invalidated_at_ms, invalidation_reason,
          evaluated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      prepared.packId,
      prepared.packIdentity,
      prepared.requestIdentity,
      prepared.runId,
      prepared.request.projectId,
      prepared.request.agentRegistrationId,
      prepared.request.connectorInstallationId,
      prepared.request.agentSessionGeneration,
      prepared.request.nativeSessionId,
      prepared.request.nativeTurnId,
      prepared.request.contextPermissionGeneration,
      prepared.request.deletionGenerationObserved,
      prepared.cognitionWatermark,
      prepared.rendererVersion,
      prepared.renderedContent,
      prepared.truncated ? 1 : 0,
      Date.now(),
      prepared.evaluatedAtMs,
    );
    for (const [ordinal, item] of prepared.items.entries()) {
      this.db.run(
        `INSERT INTO ct_context_pack_items
           (pack_id, ordinal, cognition_id, cognitive_revision_id, type, effective_scope,
            statement, allowed_influence_json, source_ids_json, inclusion_codes_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        prepared.packId,
        ordinal,
        item.cognitionId,
        item.revisionId,
        item.type,
        item.effectiveScope,
        item.statement,
        JSON.stringify(item.allowedInfluence),
        JSON.stringify(item.sourceIds),
        JSON.stringify(item.inclusionCodes),
      );
    }
    for (const decision of prepared.decisions) {
      this.db.run(
        `INSERT INTO ct_context_decisions
           (decision_id, pack_id, cognition_id, cognitive_revision_id, outcome, reason_codes_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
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

  readFrozen(input: {
    runId: string;
    nativeTurnId: string;
    packIdentity: string;
  }): ContextPackSnapshot | null {
    const row = this.db.get<{
      pack_identity: string;
      rendered_content: string;
      truncated: number;
    }>(
      `SELECT pack_identity, rendered_content, truncated
       FROM ct_context_packs
       WHERE run_id = ? AND native_turn_id = ? AND pack_identity = ?
         AND invalidated_at_ms IS NULL`,
      input.runId,
      input.nativeTurnId,
      input.packIdentity,
    );
    return row === undefined
      ? null
      : { packIdentity: row.pack_identity, content: row.rendered_content, truncated: row.truncated === 1 };
  }

  explanationSummary(input: {
    runId: string;
    nativeTurnId: string;
    packIdentity: string;
  }): ContextExplanationSummary | null {
    const pack = this.db.get<{ pack_id: string; truncated: number }>(
      `SELECT pack_id, truncated FROM ct_context_packs
       WHERE run_id = ? AND native_turn_id = ? AND pack_identity = ?
         AND invalidated_at_ms IS NULL`,
      input.runId,
      input.nativeTurnId,
      input.packIdentity,
    );
    if (pack === undefined) {
      return null;
    }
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

  readExplanation(input: { packId: string; projectId: string }): ContextPackExplanation | null {
    const pack = this.db.get<{
      pack_id: string;
      pack_identity: string;
      run_id: string;
      native_turn_id: string;
      project_id: string;
      agent_registration_id: string;
      truncated: number;
      evaluated_at_ms: number;
    }>(
      `SELECT pack_id, pack_identity, run_id, native_turn_id, project_id,
              agent_registration_id, truncated, evaluated_at_ms
       FROM ct_context_packs
       WHERE pack_id = ? AND project_id = ? AND invalidated_at_ms IS NULL`,
      input.packId,
      input.projectId,
    );
    if (pack === undefined) return null;
    const itemRows = this.db.all<{
      cognition_id: string;
      cognitive_revision_id: string;
      type: string;
      effective_scope: string;
      statement: string;
      allowed_influence_json: string;
      source_ids_json: string;
      inclusion_codes_json: string;
    }>(
      `SELECT cognition_id, cognitive_revision_id, type, effective_scope, statement,
              allowed_influence_json, source_ids_json, inclusion_codes_json
       FROM ct_context_pack_items WHERE pack_id = ? ORDER BY ordinal ASC`,
      pack.pack_id,
    );
    const items = new Map<string, ContextPackItem>(itemRows.map((row) => [
      row.cognitive_revision_id,
      {
        cognitionId: row.cognition_id,
        revisionId: row.cognitive_revision_id,
        type: row.type as ContextPackItem['type'],
        effectiveScope: row.effective_scope,
        statement: row.statement,
        allowedInfluence: JSON.parse(row.allowed_influence_json) as ContextPackItem['allowedInfluence'],
        sourceIds: JSON.parse(row.source_ids_json) as string[],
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
      projectId: pack.project_id,
      agentRegistrationId: pack.agent_registration_id,
      evaluatedAtMs: pack.evaluated_at_ms,
      status: 'FROZEN',
      truncated: pack.truncated === 1,
      decisions,
    };
  }

  findLatestPackForCognition(input: { projectId: string; cognitionId: string }): string | null {
    return this.db.get<{ pack_id: string }>(
      `SELECT pack.pack_id
       FROM ct_context_packs AS pack
       WHERE pack.project_id = ? AND pack.invalidated_at_ms IS NULL
       ORDER BY CASE WHEN EXISTS (
           SELECT 1 FROM ct_context_decisions AS decision
           WHERE decision.pack_id = pack.pack_id AND decision.cognition_id = ?
         ) THEN 0 ELSE 1 END,
         pack.created_at_ms DESC, pack.pack_id DESC LIMIT 1`,
      input.projectId,
      input.cognitionId,
    )?.pack_id ?? null;
  }

  invalidateSource(sourceId: string, nowMs: number): number {
    return this.db.transaction(() => {
      const packIds = this.db.all<{ pack_id: string }>(
        `SELECT pack_id FROM ct_context_packs
         WHERE invalidated_at_ms IS NULL
           AND EXISTS (
             SELECT 1 FROM ct_context_pack_items AS item
             WHERE item.pack_id = ct_context_packs.pack_id
               AND EXISTS (
                 SELECT 1 FROM json_each(item.source_ids_json) WHERE value = ?
               )
           )`,
        sourceId,
      );
      if (packIds.length === 0) {
        return 0;
      }
      this.db.run(
        `UPDATE ct_context_packs
       SET invalidated_at_ms = ?, invalidation_reason = 'SOURCE_DELETED'
       WHERE invalidated_at_ms IS NULL
         AND EXISTS (
           SELECT 1 FROM ct_context_pack_items AS item
           WHERE item.pack_id = ct_context_packs.pack_id
             AND EXISTS (
               SELECT 1 FROM json_each(item.source_ids_json) WHERE value = ?
             )
         )`,
      nowMs,
      sourceId,
      );
      for (const { pack_id: packId } of packIds) {
        this.db.run(
          `INSERT INTO ct_projection_work_receipts
             (receipt_id, receipt_kind, pack_id, state, created_at_ms, completed_at_ms)
           VALUES (?, 'INVALIDATION', ?, 'done', ?, ?)`,
          randomUUID(),
          packId,
          nowMs,
          nowMs,
        );
      }
      return packIds.length;
    });
  }

  purgeExpired(cutoffMs: number): number {
    const nowMs = Date.now();
    const mostRecent = this.db.get<{ created_at_ms: number }>(
      `SELECT created_at_ms FROM ct_projection_work_receipts
       WHERE receipt_kind = 'RETENTION_SWEEP'
       ORDER BY created_at_ms DESC LIMIT 1`,
    );
    if (mostRecent !== undefined && mostRecent.created_at_ms >= nowMs - 24 * 60 * 60 * 1000) {
      return 0;
    }
    return this.db.transaction(() => {
      const receiptId = randomUUID();
      this.db.run(
        `INSERT INTO ct_projection_work_receipts
           (receipt_id, receipt_kind, pack_id, state, created_at_ms, completed_at_ms)
         VALUES (?, 'RETENTION_SWEEP', NULL, 'pending', ?, NULL)`,
        receiptId,
        nowMs,
      );
      const deleted = this.db.run(
        'DELETE FROM ct_context_packs WHERE created_at_ms < ?',
        cutoffMs,
      ).changes;
      this.db.run(
        `UPDATE ct_projection_work_receipts
         SET state = 'done', completed_at_ms = ? WHERE receipt_id = ?`,
        nowMs,
        receiptId,
      );
      return deleted;
    });
  }
}
