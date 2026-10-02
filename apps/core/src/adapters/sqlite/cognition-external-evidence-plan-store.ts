import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { externalEvidencePlanDigest, externalEvidenceQueryDigest } from '../../modules/cognition/external-evidence-query-plan-digest.js';
import {
  ExternalEvidenceReformulationReasonSchema,
  ExternalEvidenceQueryPlanSchema,
  validatePublicEvidenceQuestion,
  type ExternalEvidenceReformulationReason,
  type ExternalEvidenceQueryPlan,
} from '../../modules/cognition/external-evidence-query-plan.js';
import type { EvidenceGapRecord } from '../../modules/cognition/evidence-gap-contract.js';
import { evidenceGapSourceCutDigest } from '../../modules/cognition/evidence-gap-digest.js';
import { JudgmentEvidenceProgressSchema, type JudgmentEvidenceProgress } from '../../modules/cognition/judgment-evidence-progress.js';
import { readJudgmentEvidenceSummary } from '../../modules/cognition/judgment-evidence-summary.js';
import {
  foldDeliveredDecisionSituations,
  type DecisionSituationPresentation,
  type DeliveredDecisionSituation,
} from '../../modules/cognition/judgment-evidence-delivery.js';
import type { SqliteDatabase } from './database.js';
import { SqliteCognitionEvidenceGapStore } from './cognition-evidence-gap-store.js';
import { SqliteJudgmentEvidenceSummaryStore } from './cognition-judgment-evidence-summary-store.js';
import { CognitionExternalEvidencePlanConflict } from './cognition-external-evidence-plan-conflict.js';
import { SqliteCognitionExternalEvidenceRelationStore } from './cognition-external-evidence-relation-store.js';
import { publicEvidenceQueryQuestion, type PublicEvidenceQueryAcceptance } from '../../modules/cognition/public-evidence-query.js';

export { CognitionExternalEvidencePlanConflict } from './cognition-external-evidence-plan-conflict.js';

interface CheckpointRow {
  checkpoint_id: string;
  judgment_revision_id: string;
  owner_fact_refs_json: string;
  result: string;
}

interface PlanRow {
  snapshot_json: string;
  canonical_digest: string;
}

interface CurrentPlanRow extends PlanRow {
  gap_id: string;
}

interface DeliveryRow {
  pack_id: string;
  situation_evidence_key: string;
  handoff_report_id: string | null;
  handoff_at_ms: number | null;
  render_at_ms: number | null;
}

interface CheckpointProgressRow {
  checkpoint_id: string;
  checkpoint_ordinal: number;
  result: string;
  target_gap_id: string | null;
  target_gap_generation: number | null;
  summary_json: string | null;
  canonical_digest: string | null;
}

/** Cognition's immutable, protected local query snapshot; no execution state lives here. */
export class SqliteCognitionExternalEvidencePlanStore {
  private readonly gaps: SqliteCognitionEvidenceGapStore;
  private readonly summaries: SqliteJudgmentEvidenceSummaryStore;
  readonly relations: SqliteCognitionExternalEvidenceRelationStore;
  private publicQueryPlanner: ((checkpointId: string) => void) | null = null;

  constructor(private readonly db: SqliteDatabase) {
    this.gaps = new SqliteCognitionEvidenceGapStore(db);
    this.summaries = new SqliteJudgmentEvidenceSummaryStore(db);
    this.relations = new SqliteCognitionExternalEvidenceRelationStore(db);
  }

  attachPublicQueryPlanner(planner: (checkpointId: string) => void): void {
    this.publicQueryPlanner = planner;
  }

  reconcilePublicQueries(): void {
    if (this.publicQueryPlanner === null) return;
    const checkpoints = this.db.all<{ checkpoint_id: string }>(
      `SELECT checkpoint_id FROM cg_judgment_evidence_checkpoints
       WHERE kind = 'AUTOMATIC_SEARCH_CHECKPOINT' AND result = 'PUBLIC_QUERY_APPROVAL_REQUIRED'
       ORDER BY created_at_ms, checkpoint_id LIMIT 1000`,
    );
    for (const checkpoint of checkpoints) this.publicQueryPlanner(checkpoint.checkpoint_id);
  }

  settleAssessedEvidence(input: {
    operationId: string;
    state: 'PARTIALLY_ADDRESSED' | 'ADDRESSED' | 'CLOSED_UNRESOLVED';
    sourceCutDigest: string;
    nowMs: number;
  }): void {
    this.db.transaction(() => {
      const operation = this.db.get<{
        gap_id: string;
        gap_generation: number;
        checkpoint_id: string;
        status: string;
      }>(
        `SELECT gap_id, gap_generation, checkpoint_id, status
         FROM se_external_search_operations WHERE operation_id = ?`,
        input.operationId,
      );
      if (operation === undefined || !['COMPLETED', 'PARTIAL', 'FAILED'].includes(operation.status)) throw new CognitionExternalEvidencePlanConflict();
      if (
        this.db.get(
          `SELECT 1 FROM se_external_search_attempts
           WHERE operation_id = ? AND attempt_kind = 'SEARCH' AND state = 'SUCCEEDED' LIMIT 1`,
          input.operationId,
        ) === undefined
      )
        return;
      const gap = this.gaps.read(operation.gap_id);
      if (
        gap === null ||
        gap.state !== 'OPEN' ||
        gap.generation !== operation.gap_generation ||
        evidenceGapSourceCutDigest(this.relations.currentGapSourceCut(gap, input.nowMs)) !== input.sourceCutDigest
      )
        return;
      const settled = this.gaps.transition({
        gapId: gap.gapId,
        expectedGeneration: gap.generation,
        state: input.state,
        sourceCutDigest: input.sourceCutDigest,
        updatedAtMs: input.nowMs,
      });
      this.db.run(
        `INSERT INTO cg_external_evidence_settlements (
           operation_id, gap_id, checkpoint_id, settled_gap_generation,
           state, reason_code, source_cut_digest, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        input.operationId,
        gap.gapId,
        operation.checkpoint_id,
        settled.generation,
        input.state,
        input.state === 'ADDRESSED' ? 'FULL_COVERAGE' : input.state === 'PARTIALLY_ADDRESSED' ? 'PARTIAL_COVERAGE' : 'NO_QUALIFYING_EVIDENCE',
        settled.sourceCutDigest,
        input.nowMs,
      );
    });
  }

  /** Remove protected queries when an exact request or public basis Source is cut. */
  invalidateForDeletedSource(sourceId: string, nowMs: number): void {
    this.relations.invalidateForDeletedSource(sourceId);
    this.db.run(
      `DELETE FROM cg_external_evidence_query_plans
       WHERE EXISTS (SELECT 1 FROM json_each(cg_external_evidence_query_plans.snapshot_json, '$.acceptance.basis') AS basis
                     JOIN se_source_revisions AS revision
                       ON revision.source_revision_id = json_extract(basis.value, '$.sourceRevisionId')
                     WHERE revision.source_id = ?)`,
      sourceId,
    );
    const affectedGaps = this.db.all<{ gap_id: string }>(
      `SELECT DISTINCT operation.gap_id
       FROM se_web_source_receipts AS receipt
       JOIN se_external_search_operations AS operation ON operation.operation_id = receipt.operation_id
       WHERE receipt.source_id = ?`,
      sourceId,
    );
    for (const { gap_id: gapId } of affectedGaps) {
      const gap = this.gaps.read(gapId);
      if (gap?.state !== 'ADDRESSED' && gap?.state !== 'PARTIALLY_ADDRESSED') continue;
      const sourceCutDigest = evidenceGapSourceCutDigest(this.relations.currentGapSourceCut(gap, nowMs));
      if (sourceCutDigest !== gap.sourceCutDigest)
        this.gaps.reopen({
          gapId,
          expectedGeneration: gap.generation,
          sourceCutDigest,
          updatedAtMs: nowMs,
        });
    }
    const requestSpans = `SELECT span.evidence_span_id
      FROM se_evidence_spans AS span
      JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
      JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
      WHERE revision.source_id = ?`;
    this.db.run(
      `DELETE FROM cg_judgment_evidence_checkpoints
       WHERE kind = 'USER_REQUEST_ADMISSION' AND user_evidence_span_id IN (${requestSpans})`,
      sourceId,
    );
    this.db.run(
      `UPDATE cg_evidence_gaps
       SET state = 'INVALIDATED', generation = generation + 1, source_cut_digest = ?, updated_at_ms = ?
       WHERE target_kind = 'USER_REQUEST' AND state <> 'INVALIDATED' AND user_evidence_span_id IN (${requestSpans})`,
      evidenceGapSourceCutDigest([]),
      nowMs,
      sourceId,
    );
    this.db.run(
      `DELETE FROM cg_external_evidence_query_plans
       WHERE EXISTS (SELECT 1 FROM cg_evidence_gaps AS gap
                     WHERE gap.gap_id = cg_external_evidence_query_plans.gap_id
                       AND (gap.state <> 'OPEN' OR gap.generation <> cg_external_evidence_query_plans.gap_generation))`,
    );
  }

  reconcileDeliveredForPack(packId: string, nowMs: number): void {
    const rows = this.db.all<{ revision_id: string | null }>(
      `SELECT DISTINCT json_extract(situation.value, '$.revisionId') AS revision_id
       FROM ct_p5_decision_pack_bindings AS binding
       JOIN json_each(binding.situations_json) AS situation
       WHERE binding.pack_id = ? AND binding.invalidated_at_ms IS NULL`,
      packId,
    );
    for (const row of rows) this.reconcileDeliveredRevision(this.revisionId(row.revision_id), nowMs);
  }

  reconcileDelivered(nowMs: number): void {
    const rows = this.db.all<{ revision_id: string | null }>(
      `SELECT DISTINCT json_extract(situation.value, '$.revisionId') AS revision_id
       FROM ct_p5_decision_pack_bindings AS binding
       JOIN json_each(binding.situations_json) AS situation
       WHERE binding.invalidated_at_ms IS NULL
       UNION SELECT judgment_revision_id AS revision_id
       FROM cg_judgment_evidence_checkpoints WHERE checkpoint_ordinal IN (2, 3, 6, 9)`,
    );
    for (const row of rows) this.reconcileDeliveredRevision(this.revisionId(row.revision_id), nowMs);
  }

  private revisionId(value: string | null): string {
    if (typeof value !== 'string' || value.length === 0) throw new CognitionExternalEvidencePlanConflict();
    return value;
  }

  private reconcileDeliveredRevision(revisionId: string, nowMs: number): void {
    this.db.transaction(() => {
      const delivered = this.readDeliveredSituations(revisionId, nowMs);
      const current = this.db.get(
        `SELECT 1 FROM cg_cognitions AS cognition
         JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
         WHERE revision.cognitive_revision_id = ? AND cognition.lifecycle_state = 'ACTIVE'
           AND revision.lifecycle_state = 'ACTIVE' AND (revision.expires_at_ms IS NULL OR revision.expires_at_ms > ?)`,
        revisionId,
        nowMs,
      );
      const existing = this.db.get<{ checkpoint_id: string; owner_fact_refs_json: string }>(
        'SELECT checkpoint_id, owner_fact_refs_json FROM cg_judgment_evidence_checkpoints WHERE judgment_revision_id = ? AND checkpoint_ordinal = 2',
        revisionId,
      );
      const precheckDelivered = delivered.length >= 2 ? this.readDeliveredSituations(revisionId, delivered[1]!.deliveredAtMs).slice(0, 2) : [];
      const ownerFactRefsJson = canonicalJsonScj1([...new Set(precheckDelivered.flatMap((item) => item.ownerFactRefs))].sort());
      if (existing?.owner_fact_refs_json === ownerFactRefsJson && delivered.length >= 2) {
        this.reconcileAutomaticCheckpoints(revisionId, delivered, current !== undefined, nowMs);
        return;
      }
      if (existing !== undefined) this.db.run('DELETE FROM cg_judgment_evidence_checkpoints WHERE checkpoint_id = ?', existing.checkpoint_id);
      if (delivered.length < 2 || current === undefined) {
        this.reconcileAutomaticCheckpoints(revisionId, delivered, current !== undefined, nowMs);
        return;
      }
      this.db.run(
        `INSERT INTO cg_judgment_evidence_checkpoints (
           checkpoint_id, kind, judgment_revision_id, user_evidence_span_id, checkpoint_ordinal,
           distinct_situation_count, owner_fact_refs_json, result, created_at_ms
        ) VALUES (?, 'LOCAL_PRECHECK', ?, NULL, 2, 2, ?, 'PRECHECK_RECORDED', ?)`,
        randomUUID(),
        revisionId,
        ownerFactRefsJson,
        nowMs,
      );
      this.reconcileAutomaticCheckpoints(revisionId, delivered, true, nowMs);
    });
  }

  private reconcileAutomaticCheckpoints(revisionId: string, delivered: readonly DeliveredDecisionSituation[], current: boolean, nowMs: number): void {
    for (const ordinal of [3, 6, 9] as const) {
      const existing = this.db.get<{ checkpoint_id: string; owner_fact_refs_json: string }>(
        `SELECT checkpoint_id, owner_fact_refs_json FROM cg_judgment_evidence_checkpoints
         WHERE judgment_revision_id = ? AND checkpoint_ordinal = ?`,
        revisionId,
        ordinal,
      );
      if (delivered.length < ordinal) {
        if (existing !== undefined) this.db.run('DELETE FROM cg_judgment_evidence_checkpoints WHERE checkpoint_id = ?', existing.checkpoint_id);
        continue;
      }
      const deliveredAtCheckpoint = this.readDeliveredSituations(revisionId, delivered[ordinal - 1]!.deliveredAtMs).slice(0, ordinal);
      const ownerFactRefsJson = canonicalJsonScj1([...new Set(deliveredAtCheckpoint.flatMap((item) => item.ownerFactRefs))].sort());
      const summary = current ? this.summaries.derive(revisionId, ordinal, deliveredAtCheckpoint) : null;
      const savedSummary =
        existing === undefined
          ? undefined
          : this.db.get<{ canonical_digest: string }>(
              'SELECT canonical_digest FROM cg_judgment_evidence_summaries WHERE checkpoint_id = ?',
              existing.checkpoint_id,
            );
      if (existing?.owner_fact_refs_json === ownerFactRefsJson && (summary === null || savedSummary?.canonical_digest === summary.canonicalDigest)) {
        this.publicQueryPlanner?.(existing.checkpoint_id);
        continue;
      }
      if (existing !== undefined) this.db.run('DELETE FROM cg_judgment_evidence_checkpoints WHERE checkpoint_id = ?', existing.checkpoint_id);
      if (summary === null) continue;
      const candidate = this.materialGap(revisionId);
      const checkpointId = randomUUID();
      this.db.run(
        `INSERT INTO cg_judgment_evidence_checkpoints (
           checkpoint_id, kind, judgment_revision_id, user_evidence_span_id, target_gap_id, target_gap_generation, checkpoint_ordinal,
           distinct_situation_count, owner_fact_refs_json, result, created_at_ms
         ) VALUES (?, 'AUTOMATIC_SEARCH_CHECKPOINT', ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        checkpointId,
        revisionId,
        candidate?.gapId ?? null,
        candidate?.generation ?? null,
        ordinal,
        ordinal,
        ownerFactRefsJson,
        candidate === null ? 'NO_MATERIAL_EVIDENCE_CHANGE' : 'PUBLIC_QUERY_APPROVAL_REQUIRED',
        nowMs,
      );
      this.summaries.save(checkpointId, summary, nowMs);
      if (candidate !== null) this.publicQueryPlanner?.(checkpointId);
    }
  }

  private materialGap(revisionId: string): EvidenceGapRecord | null {
    for (const gap of this.gaps.listOpenForJudgmentRevision(revisionId)) {
      if (gap.autoSearchDepth !== 0 || !gap.requirement.acceptableSourceKindIds.includes('WEB')) continue;
      const searched = this.db.get(
        `SELECT 1 FROM cg_judgment_evidence_checkpoints AS checkpoint
         JOIN cg_evidence_gaps AS previous ON previous.gap_id = checkpoint.target_gap_id
         WHERE previous.judgment_revision_id = ? AND previous.causal_root_ref = ? LIMIT 1`,
        revisionId,
        gap.causalRootRef,
      );
      if (searched !== undefined) continue;
      return gap;
    }
    return null;
  }

  readDeliveredSituations(judgmentRevisionId: string, nowMs: number): readonly DeliveredDecisionSituation[] {
    const rows = this.db.all<DeliveryRow>(
      `SELECT binding.pack_id,
              json_extract(situation.value, '$.situationEvidenceKey') AS situation_evidence_key,
              delivery.handoff_success_report_id AS handoff_report_id,
              delivery.handoff_success_at_ms AS handoff_at_ms,
              render.rendered_at_ms AS render_at_ms
       FROM ct_p5_decision_pack_bindings AS binding
       JOIN json_each(binding.situations_json) AS situation
       LEFT JOIN ar_context_delivery_results AS delivery
         ON delivery.exposure_id = binding.exposure_id AND delivery.handoff = 'REPORTED'
       LEFT JOIN ct_p5_render_receipts AS render ON render.pack_id = binding.pack_id
       WHERE binding.invalidated_at_ms IS NULL
         AND json_extract(situation.value, '$.revisionId') = ?
         AND (delivery.handoff_success_at_ms <= ? OR render.rendered_at_ms <= ?)
       ORDER BY binding.created_at_ms, binding.pack_id`,
      judgmentRevisionId,
      nowMs,
      nowMs,
    );
    const facts: DecisionSituationPresentation[] = [];
    for (const row of rows) {
      if (!/^[a-f0-9]{64}$/u.test(row.situation_evidence_key)) throw new CognitionExternalEvidencePlanConflict();
      const handoffAtMs = row.handoff_at_ms !== null && row.handoff_at_ms <= nowMs ? row.handoff_at_ms : null;
      const renderAtMs = row.render_at_ms !== null && row.render_at_ms <= nowMs ? row.render_at_ms : null;
      const deliveredAtMs = Math.min(handoffAtMs ?? Infinity, renderAtMs ?? Infinity);
      if (!Number.isFinite(deliveredAtMs)) throw new CognitionExternalEvidencePlanConflict();
      facts.push({
        situationEvidenceKey: row.situation_evidence_key,
        deliveredAtMs,
        handoffReportId: handoffAtMs === null ? null : row.handoff_report_id,
        renderPackId: renderAtMs === null ? null : row.pack_id,
      });
    }
    return foldDeliveredDecisionSituations(facts);
  }

  readProgress(judgmentRevisionId: string, nowMs: number): JudgmentEvidenceProgress {
    const delivered = this.readDeliveredSituations(judgmentRevisionId, nowMs);
    const checkpoints = this.db.all<CheckpointProgressRow>(
      `SELECT checkpoint.checkpoint_id, checkpoint.checkpoint_ordinal,
              CASE WHEN settlement.state = 'CLOSED_UNRESOLVED' THEN 'SEARCH_EXHAUSTED_UNRESOLVED'
                   WHEN EXISTS (SELECT 1 FROM cg_external_evidence_query_plans AS plan
                                WHERE plan.checkpoint_id = checkpoint.checkpoint_id) THEN 'SEARCH_PLANNED'
                   ELSE checkpoint.result END AS result,
              checkpoint.target_gap_id,
              checkpoint.target_gap_generation,
              summary.summary_json, summary.canonical_digest
       FROM cg_judgment_evidence_checkpoints AS checkpoint
       LEFT JOIN cg_judgment_evidence_summaries AS summary ON summary.checkpoint_id = checkpoint.checkpoint_id
       LEFT JOIN cg_external_evidence_settlements AS settlement ON settlement.checkpoint_id = checkpoint.checkpoint_id
       WHERE checkpoint.judgment_revision_id = ? AND checkpoint.checkpoint_ordinal IS NOT NULL
       ORDER BY checkpoint.checkpoint_ordinal`,
      judgmentRevisionId,
    );
    return JudgmentEvidenceProgressSchema.parse({
      distinctSituationCount: delivered.length,
      handoffOnlyCount: delivered.filter((item) => item.fidelity === 'HANDOFF_REPORTED').length,
      renderedCount: delivered.filter((item) => item.fidelity === 'RENDER_CONFIRMED').length,
      nextCheckpointOrdinal: ([2, 3, 6, 9] as const).find((ordinal) => ordinal > delivered.length) ?? null,
      checkpoints: checkpoints.map((checkpoint) => {
        if (
          (checkpoint.checkpoint_ordinal === 2) !== (checkpoint.summary_json === null) ||
          (checkpoint.summary_json === null) !== (checkpoint.canonical_digest === null)
        )
          throw new CognitionExternalEvidencePlanConflict();
        const summary =
          checkpoint.summary_json === null || checkpoint.canonical_digest === null
            ? null
            : readJudgmentEvidenceSummary(checkpoint.summary_json, checkpoint.canonical_digest);
        if (summary !== null && (summary.ordinal !== checkpoint.checkpoint_ordinal || summary.revisionId !== judgmentRevisionId))
          throw new CognitionExternalEvidencePlanConflict();
        const target = checkpoint.target_gap_id === null ? null : this.gaps.read(checkpoint.target_gap_id);
        if (checkpoint.target_gap_id !== null && (target === null || target.target.judgmentRevisionId !== judgmentRevisionId))
          throw new CognitionExternalEvidencePlanConflict();
        const plan = target === null ? null : this.readInitialForGap(target.gapId, target.generation);
        return {
          ordinal: checkpoint.checkpoint_ordinal,
          result: checkpoint.result,
          summary:
            summary === null
              ? null
              : {
                  positiveCount: summary.positiveCount,
                  negativeCount: summary.negativeCount,
                  unknownCount: summary.unknownCount,
                  coverageBitmap: summary.coverageBitmap,
                },
          publicQuery:
            target === null || target.state !== 'OPEN' || target.generation !== checkpoint.target_gap_generation
              ? null
              : {
                  state: plan === null ? 'AWAITING_CONFIRMATION' : 'PREPARED',
                  checkpointId: checkpoint.checkpoint_id,
                  gapId: target.gapId,
                  gapGeneration: target.generation,
                  requirementOrdinal: target.target.requirementOrdinal,
                },
        };
      }),
    });
  }

  readAutomaticApprovalTarget(checkpointId: string): { gap: EvidenceGapRecord; ordinal: 3 | 6 | 9; summaryDigest: string } | null {
    const checkpoint = this.db.get<{
      kind: string;
      result: string;
      checkpoint_ordinal: number | null;
      target_gap_id: string | null;
      target_gap_generation: number | null;
      canonical_digest: string | null;
      summary_json: string | null;
    }>(
      `SELECT checkpoint.kind, checkpoint.result, checkpoint.checkpoint_ordinal, checkpoint.target_gap_id,
              checkpoint.target_gap_generation, summary.canonical_digest, summary.summary_json
       FROM cg_judgment_evidence_checkpoints AS checkpoint
       LEFT JOIN cg_judgment_evidence_summaries AS summary ON summary.checkpoint_id = checkpoint.checkpoint_id
       WHERE checkpoint.checkpoint_id = ?`,
      checkpointId,
    );
    if (
      checkpoint?.kind !== 'AUTOMATIC_SEARCH_CHECKPOINT' ||
      checkpoint.result !== 'PUBLIC_QUERY_APPROVAL_REQUIRED' ||
      (checkpoint.checkpoint_ordinal !== 3 && checkpoint.checkpoint_ordinal !== 6 && checkpoint.checkpoint_ordinal !== 9) ||
      checkpoint.target_gap_id === null ||
      checkpoint.target_gap_generation === null ||
      checkpoint.canonical_digest === null
    )
      return null;
    if (checkpoint.summary_json === null) return null;
    readJudgmentEvidenceSummary(checkpoint.summary_json, checkpoint.canonical_digest);
    const gap = this.gaps.read(checkpoint.target_gap_id);
    return gap?.generation === checkpoint.target_gap_generation
      ? { gap, ordinal: checkpoint.checkpoint_ordinal, summaryDigest: checkpoint.canonical_digest }
      : null;
  }

  ensureUserRequestCheckpoint(judgmentRevisionId: string, userEvidenceSpanId: string, nowMs: number): string {
    const existing = this.db.get<CheckpointRow>(
      'SELECT * FROM cg_judgment_evidence_checkpoints WHERE user_evidence_span_id = ? AND judgment_revision_id = ?',
      userEvidenceSpanId,
      judgmentRevisionId,
    );
    const refsJson = canonicalJsonScj1([userEvidenceSpanId]);
    if (existing !== undefined) {
      if (existing.judgment_revision_id !== judgmentRevisionId || existing.owner_fact_refs_json !== refsJson || existing.result !== 'SEARCH_PLANNED')
        throw new CognitionExternalEvidencePlanConflict();
      return existing.checkpoint_id;
    }
    const checkpointId = randomUUID();
    this.db.run(
      `INSERT INTO cg_judgment_evidence_checkpoints (
         checkpoint_id, kind, judgment_revision_id, user_evidence_span_id, checkpoint_ordinal,
         distinct_situation_count, owner_fact_refs_json, result, created_at_ms
       ) VALUES (?, 'USER_REQUEST_ADMISSION', ?, ?, NULL, NULL, ?, 'SEARCH_PLANNED', ?)`,
      checkpointId,
      judgmentRevisionId,
      userEvidenceSpanId,
      refsJson,
      nowMs,
    );
    return checkpointId;
  }

  ensureInitialPlan(input: {
    readonly gap: EvidenceGapRecord;
    readonly checkpointId: string;
    readonly checkpointOrdinal?: 3 | 6 | 9;
    readonly rollingSummaryDigest?: string;
    readonly publicQueryApprovalCommandId?: string;
    readonly publicEnvelope?: PublicEvidenceQueryAcceptance;
    readonly publicQuestion: string;
    readonly deleteGeneration: number;
    readonly nowMs: number;
  }): ExternalEvidenceQueryPlan {
    const publicQuestion = validatePublicEvidenceQuestion(input.publicQuestion);
    if (input.gap.autoSearchDepth !== 0 || input.gap.state !== 'OPEN') throw new CognitionExternalEvidencePlanConflict();
    const checkpoint = this.db.get<{
      kind: string;
      result: string;
      checkpoint_ordinal: number | null;
      judgment_revision_id: string;
      target_gap_id: string | null;
      target_gap_generation: number | null;
    }>(
      `SELECT kind, result, checkpoint_ordinal, judgment_revision_id, target_gap_id, target_gap_generation
       FROM cg_judgment_evidence_checkpoints WHERE checkpoint_id = ?`,
      input.checkpointId,
    );
    const automatic = input.checkpointOrdinal !== undefined;
    if (
      checkpoint?.judgment_revision_id !== input.gap.target.judgmentRevisionId ||
      (automatic &&
        (checkpoint?.kind !== 'AUTOMATIC_SEARCH_CHECKPOINT' ||
          checkpoint.result !== 'PUBLIC_QUERY_APPROVAL_REQUIRED' ||
          checkpoint.target_gap_id !== input.gap.gapId ||
          checkpoint.target_gap_generation !== input.gap.generation ||
          checkpoint.checkpoint_ordinal !== input.checkpointOrdinal ||
          input.gap.target.kind === 'USER_REQUEST' ||
          input.rollingSummaryDigest === undefined ||
          (input.publicQueryApprovalCommandId === undefined && input.publicEnvelope === undefined) ||
          this.db.get<{ canonical_digest: string }>('SELECT canonical_digest FROM cg_judgment_evidence_summaries WHERE checkpoint_id = ?', input.checkpointId)
            ?.canonical_digest !== input.rollingSummaryDigest)) ||
      (!automatic &&
        (checkpoint?.kind !== 'USER_REQUEST_ADMISSION' ||
          checkpoint.result !== 'SEARCH_PLANNED' ||
          input.gap.target.kind !== 'USER_REQUEST' ||
          input.publicQueryApprovalCommandId !== undefined ||
          input.publicEnvelope !== undefined)) ||
      (input.publicEnvelope !== undefined && input.publicQueryApprovalCommandId !== undefined)
    )
      throw new CognitionExternalEvidencePlanConflict();
    const existing = this.db.get<PlanRow>(
      'SELECT snapshot_json, canonical_digest FROM cg_external_evidence_query_plans WHERE gap_id = ? AND gap_generation = ? AND plan_generation = 1',
      input.gap.gapId,
      input.gap.generation,
    );
    if (existing !== undefined) {
      const plan = this.decode(existing);
      if (
        plan.checkpointId !== input.checkpointId ||
        plan.rounds[0]?.publicQuestion !== publicQuestion ||
        plan.publicQueryApprovalCommandId !== (input.publicQueryApprovalCommandId ?? null) ||
        (input.publicEnvelope !== undefined && canonicalJsonScj1(plan.acceptance) !== canonicalJsonScj1(input.publicEnvelope))
      )
        throw new CognitionExternalEvidencePlanConflict();
      return plan;
    }
    const payload = {
      planId: randomUUID(),
      planGeneration: 1,
      parentPlanRef: null,
      gapId: input.gap.gapId,
      gapGeneration: input.gap.generation,
      causalRootRef: input.gap.causalRootRef,
      autoSearchDepth: 0,
      checkpointId: input.checkpointId,
      checkpointOrdinal: input.checkpointOrdinal ?? null,
      rollingSummaryRef: automatic ? input.checkpointId : null,
      rollingSummaryDigest: input.rollingSummaryDigest ?? null,
      publicQueryApprovalCommandId: input.publicQueryApprovalCommandId ?? null,
      rounds: [
        {
          ordinal: 1,
          publicQuestion,
          maxResults: 5,
          queryDigest: externalEvidenceQueryDigest(publicQuestion),
          prerequisiteRoundRef: null,
          reformulationReason: null,
        },
      ],
      requiredSourceKindIds: ['WEB'],
      excludedSensitiveTerms: [],
      freshnessRequirement: 'CURRENT_PUBLIC_EVIDENCE',
      maxFetches: 5,
      maxProviderSendIntents: 2,
      planVersion: 2,
      acceptance: input.publicEnvelope ?? { mode: 'EXACT_USER_QUERY' },
      deleteGeneration: input.deleteGeneration,
      retentionClass: 'LOCAL_PROTECTED_QUERY',
      createdAtMs: input.nowMs,
    } as const;
    const plan = ExternalEvidenceQueryPlanSchema.parse({ ...payload, canonicalDigest: externalEvidencePlanDigest(payload) });
    this.db.run(
      `INSERT INTO cg_external_evidence_query_plans (
         plan_id, plan_generation, parent_plan_id, gap_id, gap_generation, checkpoint_id,
         snapshot_json, canonical_digest, created_at_ms
       ) VALUES (?, 1, NULL, ?, ?, ?, ?, ?, ?)`,
      plan.planId,
      plan.gapId,
      plan.gapGeneration,
      plan.checkpointId,
      canonicalJsonScj1(plan),
      plan.canonicalDigest,
      plan.createdAtMs,
    );
    return plan;
  }

  ensureSuccessor(input: {
    readonly gap: EvidenceGapRecord;
    readonly expectedCurrentPlanId: string;
    readonly expectedCurrentPlanGeneration: 1 | 2;
    readonly roundOneResultSetDigest: string;
    readonly reformulationReason: ExternalEvidenceReformulationReason;
    readonly nowMs: number;
  }): ExternalEvidenceQueryPlan {
    const resultSetDigest = z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .parse(input.roundOneResultSetDigest);
    const reason = ExternalEvidenceReformulationReasonSchema.parse(input.reformulationReason);
    return this.db.transaction(() => {
      const parent = this.read(input.expectedCurrentPlanId);
      if (parent?.planGeneration !== 1) throw new CognitionExternalEvidencePlanConflict();
      const prefix =
        reason === 'SINGLE_PROVENANCE_GROUP' ? 'Which independent public sources directly answer: ' : 'Which readable primary public sources directly answer: ';
      const publicQuestion = validatePublicEvidenceQuestion(
        parent.acceptance?.mode === 'PUBLIC_ENVELOPE'
          ? publicEvidenceQueryQuestion(parent.acceptance, 2)
          : `${prefix}${parent.rounds[0].publicQuestion}`.slice(0, 240),
      );
      const existing = this.db.get<PlanRow>(
        'SELECT snapshot_json, canonical_digest FROM cg_external_evidence_query_plans WHERE gap_id = ? AND gap_generation = ? AND plan_generation = 2',
        input.gap.gapId,
        input.gap.generation,
      );
      if (existing !== undefined) {
        const successor = this.decode(existing);
        if (
          successor.planGeneration !== 2 ||
          successor.parentPlanRef !== input.expectedCurrentPlanId ||
          successor.rounds[1].publicQuestion !== publicQuestion ||
          successor.rounds[1].prerequisiteRoundRef !== resultSetDigest ||
          successor.rounds[1].reformulationReason !== reason
        )
          throw new CognitionExternalEvidencePlanConflict();
        return successor;
      }
      if (input.expectedCurrentPlanGeneration !== 1 || input.gap.state !== 'OPEN') throw new CognitionExternalEvidencePlanConflict();
      const latest = this.db.get<{ plan_id: string; plan_generation: number }>(
        `SELECT plan_id, plan_generation FROM cg_external_evidence_query_plans
         WHERE gap_id = ? AND gap_generation = ? ORDER BY plan_generation DESC LIMIT 1`,
        input.gap.gapId,
        input.gap.generation,
      );
      if (
        parent?.planGeneration !== 1 ||
        parent.gapId !== input.gap.gapId ||
        parent.gapGeneration !== input.gap.generation ||
        latest?.plan_id !== parent.planId ||
        latest.plan_generation !== 1
      )
        throw new CognitionExternalEvidencePlanConflict();
      const { canonicalDigest: _parentDigest, ...parentPayload } = parent;
      const payload = {
        ...parentPayload,
        planId: randomUUID(),
        planGeneration: 2,
        parentPlanRef: parent.planId,
        rounds: [
          parent.rounds[0],
          {
            ordinal: 2,
            publicQuestion,
            maxResults: 5,
            queryDigest: externalEvidenceQueryDigest(publicQuestion),
            prerequisiteRoundRef: resultSetDigest,
            reformulationReason: reason,
          },
        ],
        createdAtMs: input.nowMs,
      } as const;
      const successor = ExternalEvidenceQueryPlanSchema.parse({ ...payload, canonicalDigest: externalEvidencePlanDigest(payload) });
      this.db.run(
        `INSERT INTO cg_external_evidence_query_plans (
           plan_id, plan_generation, parent_plan_id, gap_id, gap_generation,
           checkpoint_id, snapshot_json, canonical_digest, created_at_ms
         ) VALUES (?, 2, ?, ?, ?, ?, ?, ?, ?)`,
        successor.planId,
        successor.parentPlanRef,
        successor.gapId,
        successor.gapGeneration,
        successor.checkpointId,
        canonicalJsonScj1(successor),
        successor.canonicalDigest,
        successor.createdAtMs,
      );
      return successor;
    });
  }

  read(planId: string): ExternalEvidenceQueryPlan | null {
    const row = this.db.get<PlanRow>('SELECT snapshot_json, canonical_digest FROM cg_external_evidence_query_plans WHERE plan_id = ?', planId);
    return row === undefined ? null : this.decode(row);
  }

  readInitialForGap(gapId: string, gapGeneration: number): ExternalEvidenceQueryPlan | null {
    const row = this.db.get<PlanRow>(
      'SELECT snapshot_json, canonical_digest FROM cg_external_evidence_query_plans WHERE gap_id = ? AND gap_generation = ? AND plan_generation = 1',
      gapId,
      gapGeneration,
    );
    return row === undefined ? null : this.decode(row);
  }

  readForAutomaticCheckpoint(checkpointId: string): { gap: EvidenceGapRecord; plan: ExternalEvidenceQueryPlan } | null {
    const row = this.db.get<CurrentPlanRow>(
      `SELECT plan.gap_id, plan.snapshot_json, plan.canonical_digest
       FROM cg_external_evidence_query_plans AS plan
       JOIN cg_judgment_evidence_checkpoints AS checkpoint ON checkpoint.checkpoint_id = plan.checkpoint_id
       JOIN cg_evidence_gaps AS gap ON gap.gap_id = plan.gap_id
       WHERE checkpoint.checkpoint_id = ? AND checkpoint.kind = 'AUTOMATIC_SEARCH_CHECKPOINT'
         AND checkpoint.target_gap_id = gap.gap_id AND checkpoint.target_gap_generation = plan.gap_generation
         AND ((gap.state = 'OPEN' AND gap.generation = plan.gap_generation)
           OR (gap.state IN ('ADDRESSED', 'PARTIALLY_ADDRESSED', 'CLOSED_UNRESOLVED')
             AND gap.generation = plan.gap_generation + 1))
       ORDER BY plan.plan_generation DESC LIMIT 1`,
      checkpointId,
    );
    if (row === undefined) return null;
    const plan = this.decode(row);
    const gap = this.gaps.read(row.gap_id);
    if (
      gap === null ||
      (!(gap.state === 'OPEN' && gap.generation === plan.gapGeneration) &&
        !(gap.generation === plan.gapGeneration + 1 && ['ADDRESSED', 'PARTIALLY_ADDRESSED', 'CLOSED_UNRESOLVED'].includes(gap.state))) ||
      plan.checkpointId !== checkpointId
    )
      throw new CognitionExternalEvidencePlanConflict();
    return { gap, plan };
  }

  readLatestForRequirement(judgmentRevisionId: string, requirementOrdinal: number): { gap: EvidenceGapRecord; plan: ExternalEvidenceQueryPlan } | null {
    const row = this.db.get<CurrentPlanRow>(
      `SELECT plan.gap_id, plan.snapshot_json, plan.canonical_digest
       FROM cg_external_evidence_query_plans AS plan
       JOIN cg_evidence_gaps AS gap ON gap.gap_id = plan.gap_id
       WHERE gap.judgment_revision_id = ? AND gap.requirement_ordinal = ?
         AND ((gap.state = 'OPEN' AND gap.generation = plan.gap_generation)
           OR (gap.state IN ('ADDRESSED', 'PARTIALLY_ADDRESSED', 'CLOSED_UNRESOLVED')
             AND gap.generation = plan.gap_generation + 1))
       ORDER BY plan.created_at_ms DESC, plan.plan_generation DESC, plan.plan_id DESC LIMIT 1`,
      judgmentRevisionId,
      requirementOrdinal,
    );
    if (row === undefined) return null;
    const plan = this.decode(row);
    const gap = this.gaps.read(row.gap_id);
    if (
      gap === null ||
      (!(gap.state === 'OPEN' && gap.generation === plan.gapGeneration) &&
        !(gap.generation === plan.gapGeneration + 1 && ['ADDRESSED', 'PARTIALLY_ADDRESSED', 'CLOSED_UNRESOLVED'].includes(gap.state))) ||
      gap.gapId !== plan.gapId
    )
      throw new CognitionExternalEvidencePlanConflict();
    return { gap, plan };
  }

  private decode(row: PlanRow): ExternalEvidenceQueryPlan {
    const plan = ExternalEvidenceQueryPlanSchema.parse(JSON.parse(row.snapshot_json));
    const { canonicalDigest, ...payload } = plan;
    if (canonicalDigest !== row.canonical_digest || canonicalDigest !== externalEvidencePlanDigest(payload)) throw new CognitionExternalEvidencePlanConflict();
    return plan;
  }
}
