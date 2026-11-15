import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  type JudgmentReviewFinding,
  type JudgmentReviewOpportunity,
  type ReviewFindingItem,
  ReviewFindingItemSchema,
  ReviewStateSchema,
} from '../../modules/cognition/judgment-review-contract.js';
import {
  type QuestionIntent,
  QuestionIntentSchema,
  type ReviewQuestion,
  ReviewQuestionSchema,
  type ReviewTarget,
  ReviewTargetSchema,
} from '../../modules/cognition/review-question-contract.js';
import { localReviewQuestion, reviewQuestionIntent } from '../../modules/cognition/review-question-selection.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { SqliteDatabase } from './database.js';
import { currentJudgmentReference } from './judgment-feedback-sql.js';

interface ReviewRow {
  opportunity_id: string;
  judgment_revision_id: string | null;
  target_kind: string;
  outcome_owner: string | null;
  outcome_ref: string | null;
  problem_id: string | null;
  episode_id: string | null;
  execution_id: string | null;
  question_intent_json: string | null;
  question_json: string | null;
  trigger_ref: string;
  review_kind: 'MATERIAL_CHALLENGE' | 'TASK_OUTCOME' | 'TEMPORAL';
  state: string;
  reason: string | null;
  generation: number;
  not_before_ms: number;
  expires_at_ms: number;
  next_eligible_at_ms: number | null;
  presentation_ref: string | null;
  answer_evidence_span_id: string | null;
  restore_epoch: number;
  model_attempt_state: 'SEND_INTENT_DURABLE' | 'SENT' | 'SENT_UNKNOWN' | null;
}

/** Only Cognition changes review state; Source and renderer facts remain refs. */
export class SqliteCognitionJudgmentReviewStore {
  constructor(private readonly db: SqliteDatabase) {}

  challengeInterpretationSuperseded(evidenceSpanId: string, revisionId: string): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM cg_user_reference_facts AS reference
       WHERE reference.user_evidence_span_id = ? AND reference.target_revision_id = ?
         AND ${currentJudgmentReference('reference')}
         AND NOT EXISTS (SELECT 1 FROM cg_judgment_signals AS current
           WHERE current.reference_id = reference.reference_id AND current.kind = 'REJECTS_STANDARD')
         AND EXISTS (SELECT 1 FROM cg_judgment_signals AS previous
           WHERE previous.user_evidence_span_id = reference.user_evidence_span_id
             AND previous.target_revision_id = reference.target_revision_id AND previous.kind = 'REJECTS_STANDARD'
             AND previous.reference_id <> reference.reference_id)`,
        evidenceSpanId,
        revisionId,
      ) !== undefined
    );
  }

  ensureChallenge(input: {
    readonly judgmentRevisionId: string;
    readonly intent?: QuestionIntent;
    readonly triggerRef: string;
    readonly triggerGeneration: number;
    readonly restoreEpoch: number;
    readonly applicabilityDigest: string;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    return this.ensure({
      target: { kind: 'JUDGMENT_REVISION', judgmentRevisionId: input.judgmentRevisionId },
      ...(input.intent === undefined ? {} : { intent: input.intent }),
      triggerRef: input.triggerRef,
      triggerGeneration: input.triggerGeneration,
      restoreEpoch: input.restoreEpoch,
      applicabilityDigest: input.applicabilityDigest,
      reviewKind: 'MATERIAL_CHALLENGE',
      nowMs: input.nowMs,
    });
  }

  dueTemporalCandidates(
    nowMs: number,
    allowedSinceMs: number,
  ): readonly { readonly judgmentRevisionId: string; readonly revisionNo: number; readonly dueAtMs: number }[] {
    return this.db
      .all<{ judgment_revision_id: string; revision_no: number; due_at_ms: number }>(
        `SELECT revision.cognitive_revision_id AS judgment_revision_id, revision.revision_no,
              revision.expires_at_ms AS due_at_ms
       FROM cg_judgment_standard_payloads AS payload
       JOIN cg_revisions AS revision ON revision.cognitive_revision_id = payload.cognitive_revision_id
       JOIN cg_cognitions AS cognition ON cognition.cognition_id = revision.cognition_id
       WHERE cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'
         AND cognition.current_revision_id = revision.cognitive_revision_id
         AND revision.expires_at_ms IS NOT NULL AND revision.expires_at_ms BETWEEN ? AND ?
         AND NOT EXISTS (SELECT 1 FROM cg_judgment_review_opportunities AS review
           WHERE review.judgment_revision_id = revision.cognitive_revision_id AND review.review_kind = 'TEMPORAL')
       ORDER BY revision.expires_at_ms, revision.cognitive_revision_id LIMIT 32`,
        allowedSinceMs,
        nowMs,
      )
      .map((row) => ({ judgmentRevisionId: row.judgment_revision_id, revisionNo: row.revision_no, dueAtMs: row.due_at_ms }));
  }

  ensureTemporal(input: {
    readonly judgmentRevisionId: string;
    readonly intent?: QuestionIntent;
    readonly revisionNo: number;
    readonly dueAtMs: number;
    readonly restoreEpoch: number;
    readonly applicabilityDigest: string;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    return this.ensure({
      target: { kind: 'JUDGMENT_REVISION', judgmentRevisionId: input.judgmentRevisionId },
      ...(input.intent === undefined ? {} : { intent: input.intent }),
      triggerOwner: 'COGNITION',
      triggerRef: input.judgmentRevisionId,
      triggerGeneration: input.revisionNo,
      restoreEpoch: input.restoreEpoch,
      applicabilityDigest: input.applicabilityDigest,
      reviewKind: 'TEMPORAL',
      notBeforeMs: input.dueAtMs,
      nowMs: input.nowMs,
    });
  }

  ensureTask(input: {
    readonly target: Extract<ReviewTarget, { kind: 'EPISODE' | 'EXECUTION' }>;
    readonly intent: QuestionIntent;
    readonly triggerRef: string;
    readonly triggerGeneration: number;
    readonly restoreEpoch: number;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    const prior = this.db.get<ReviewRow>(
      'SELECT * FROM cg_judgment_review_opportunities WHERE episode_id = ? AND target_kind = ?',
      input.target.episodeId,
      input.target.kind,
    );
    return prior === undefined
      ? this.ensure({ ...input, reviewKind: 'TASK_OUTCOME', applicabilityDigest: createHash('sha256').update(canonicalJsonScj1(input.intent)).digest('hex') })
      : this.decode(prior);
  }

  private ensure(input: {
    readonly target: ReviewTarget;
    readonly intent?: QuestionIntent;
    readonly triggerRef: string;
    readonly triggerOwner?: 'SOURCE_EVIDENCE' | 'COGNITION';
    readonly triggerGeneration: number;
    readonly restoreEpoch: number;
    readonly applicabilityDigest: string;
    readonly reviewKind: 'MATERIAL_CHALLENGE' | 'TASK_OUTCOME' | 'TEMPORAL';
    readonly notBeforeMs?: number;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    const identity = createHash('sha256')
      .update(
        canonicalJsonScj1({
          restoreEpoch: input.restoreEpoch,
          target: input.target,
          triggerOwner: input.triggerOwner ?? 'SOURCE_EVIDENCE',
          triggerRef: input.triggerRef,
          triggerGeneration: input.triggerGeneration,
          reviewKind: input.reviewKind,
          applicabilityDigest: input.applicabilityDigest,
          policyVersion: 2,
        }),
      )
      .digest('hex');
    const prior = this.db.get<ReviewRow>('SELECT * FROM cg_judgment_review_opportunities WHERE identity_digest = ?', identity);
    if (prior !== undefined) return this.decode(prior);
    const opportunityId = randomUUID();
    const intent = QuestionIntentSchema.parse(input.intent ?? reviewQuestionIntent(input.target, [input.triggerRef]));
    const question = localReviewQuestion(intent);
    const task = input.target.kind === 'EPISODE' || input.target.kind === 'EXECUTION' ? input.target : null;
    this.db.run(
      `INSERT INTO cg_judgment_review_opportunities
       (opportunity_id, identity_digest, target_kind, judgment_revision_id, outcome_owner, outcome_ref, trigger_owner, trigger_ref,
        trigger_generation, review_kind, restore_epoch, applicability_digest, policy_version,
        state, reason, generation, not_before_ms, expires_at_ms, next_eligible_at_ms,
        presentation_ref, answer_evidence_span_id, created_at_ms, updated_at_ms, problem_id, episode_id, execution_id, question_intent_json, question_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2,
               ?, NULL, 1, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      opportunityId,
      identity,
      input.target.kind,
      input.target.kind === 'JUDGMENT_REVISION' ? input.target.judgmentRevisionId : null,
      input.target.kind === 'OUTCOME_REF' ? input.target.outcomeOwner : null,
      input.target.kind === 'OUTCOME_REF' ? input.target.outcomeRef : null,
      input.triggerOwner ?? 'SOURCE_EVIDENCE',
      input.triggerRef,
      input.triggerGeneration,
      input.reviewKind,
      input.restoreEpoch,
      input.applicabilityDigest,
      question === null ? 'QUESTION_PENDING' : 'PENDING',
      input.notBeforeMs ?? input.nowMs,
      (input.notBeforeMs ?? input.nowMs) + 30 * 86_400_000,
      input.nowMs,
      input.nowMs,
      task?.problemId ?? null,
      task?.episodeId ?? null,
      task?.executionId ?? null,
      canonicalJsonScj1(intent),
      question === null ? null : canonicalJsonScj1(question),
    );
    return this.require(opportunityId);
  }

  list(): readonly JudgmentReviewOpportunity[] {
    return this.db.all<ReviewRow>('SELECT * FROM cg_judgment_review_opportunities ORDER BY created_at_ms, opportunity_id').map((row) => this.decode(row));
  }

  require(opportunityId: string): JudgmentReviewOpportunity {
    const row = this.db.get<ReviewRow>('SELECT * FROM cg_judgment_review_opportunities WHERE opportunity_id = ?', opportunityId);
    if (row === undefined) throw new Error('JUDGMENT_REVIEW_NOT_FOUND');
    return this.decode(row);
  }

  prepare(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly presentationRef: string;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    const current = this.require(input.opportunityId);
    if (current.generation !== input.expectedGeneration || !['PENDING', 'ELIGIBLE', 'DEFERRED'].includes(current.state) || input.nowMs >= current.expiresAtMs)
      throw new Error('JUDGMENT_REVIEW_STALE');
    let generation = current.generation;
    if (current.state === 'PENDING' || current.state === 'DEFERRED') {
      if (input.nowMs < (current.nextEligibleAtMs ?? current.notBeforeMs)) throw new Error('JUDGMENT_REVIEW_NOT_ELIGIBLE');
      if (
        this.db.run(
          `UPDATE cg_judgment_review_opportunities SET state = 'ELIGIBLE', reason = NULL, next_eligible_at_ms = NULL,
             generation = generation + 1, updated_at_ms = ?
         WHERE opportunity_id = ? AND generation = ? AND state IN ('PENDING', 'DEFERRED')`,
          input.nowMs,
          input.opportunityId,
          generation,
        ).changes !== 1
      )
        throw new Error('JUDGMENT_REVIEW_STALE');
      generation += 1;
    }
    if (
      this.db.run(
        `UPDATE cg_judgment_review_opportunities
       SET state = 'DELIVERY_UNCONFIRMED', reason = 'PRESENTATION_UNKNOWN', presentation_ref = ?, generation = generation + 1, updated_at_ms = ?
       WHERE opportunity_id = ? AND generation = ? AND state = 'ELIGIBLE'`,
        input.presentationRef,
        input.nowMs,
        input.opportunityId,
        generation,
      ).changes !== 1
    )
      throw new Error('JUDGMENT_REVIEW_STALE');
    return this.require(input.opportunityId);
  }

  defer(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly reason: 'WAITING_SAFE_BOUNDARY' | 'INTERACTION_BUSY' | 'DELIVERY_BUDGET_EXHAUSTED';
    readonly nextEligibleAtMs: number;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    if (input.nextEligibleAtMs <= input.nowMs) throw new Error('JUDGMENT_REVIEW_NOT_ELIGIBLE');
    if (
      this.db.run(
        `UPDATE cg_judgment_review_opportunities
       SET state = 'DEFERRED', reason = ?, next_eligible_at_ms = ?, generation = generation + 1, updated_at_ms = ?
       WHERE opportunity_id = ? AND generation = ? AND state IN ('PENDING', 'ELIGIBLE', 'DEFERRED') AND expires_at_ms > ?`,
        input.reason,
        input.nextEligibleAtMs,
        input.nowMs,
        input.opportunityId,
        input.expectedGeneration,
        input.nowMs,
      ).changes !== 1
    )
      throw new Error('JUDGMENT_REVIEW_STALE');
    return this.require(input.opportunityId);
  }

  expireDue(nowMs: number): number {
    return this.db.run(
      `UPDATE cg_judgment_review_opportunities
       SET state = 'EXPIRED', claim_token = NULL, lease_until_ms = NULL,
           model_attempt_state = CASE WHEN model_attempt_state = 'SEND_INTENT_DURABLE' THEN 'SENT_UNKNOWN' ELSE model_attempt_state END,
           model_settled_at_ms = CASE WHEN model_attempt_state = 'SEND_INTENT_DURABLE' THEN ? ELSE model_settled_at_ms END,
           reason = CASE state
             WHEN 'DELIVERY_UNCONFIRMED' THEN 'DELIVERY_NO_RESPONSE_UNCONFIRMED'
             WHEN 'OFFERED' THEN 'PRESENTED_NO_RESPONSE_CONFIRMED'
             ELSE 'NOT_PRESENTED_BEFORE_EXPIRY' END,
           next_eligible_at_ms = NULL, generation = generation + 1, updated_at_ms = ?
       WHERE expires_at_ms <= ? AND state IN ('QUESTION_PENDING', 'PENDING', 'ELIGIBLE', 'DEFERRED', 'DELIVERY_UNCONFIRMED', 'OFFERED')`,
      nowMs,
      nowMs,
      nowMs,
    ).changes;
  }

  invalidateForSource(sourceId: string, nowMs: number): number {
    const affected = this.db.all<{ opportunity_id: string }>(
      `SELECT opportunity_id FROM cg_judgment_review_opportunities
       WHERE trigger_ref IN (
         SELECT span.evidence_span_id FROM se_evidence_spans AS span
         JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
         JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
         WHERE revision.source_id = ?
       ) OR answer_evidence_span_id IN (
         SELECT span.evidence_span_id FROM se_evidence_spans AS span
         JOIN se_evidence AS evidence ON evidence.evidence_id = span.evidence_id
       JOIN se_source_revisions AS revision ON revision.source_revision_id = evidence.source_revision_id
       WHERE revision.source_id = ?
       ) OR judgment_revision_id IN (
         SELECT payload.cognitive_revision_id FROM cg_judgment_standard_payloads AS payload
         JOIN se_source_revisions AS revision ON revision.source_revision_id = payload.norm_source_revision_id
         WHERE revision.source_id = ?
       )`,
      sourceId,
      sourceId,
      sourceId,
    );
    let changed = 0;
    for (const row of affected) {
      this.db.run(
        `UPDATE cg_evidence_gaps SET state = 'INVALIDATED', generation = generation + 1, updated_at_ms = ?
         WHERE target_kind = 'REVIEW_FINDING_ITEM' AND state <> 'INVALIDATED'
           AND review_finding_id IN (SELECT finding_id FROM cg_judgment_review_findings WHERE opportunity_id = ?)`,
        nowMs,
        row.opportunity_id,
      );
      changed += this.db.run(
        `UPDATE cg_judgment_review_opportunities
         SET state = 'INVALIDATED', reason = 'TARGET_INVALIDATED', next_eligible_at_ms = NULL,
             claim_token = NULL, lease_until_ms = NULL, generation = generation + 1, updated_at_ms = ?
         WHERE opportunity_id = ? AND state IN
           ('QUESTION_PENDING', 'PENDING', 'ELIGIBLE', 'DEFERRED', 'DELIVERY_UNCONFIRMED', 'OFFERED', 'ANSWERED', 'ANALYSIS_PENDING')`,
        nowMs,
        row.opportunity_id,
      ).changes;
    }
    return changed;
  }

  invalidateForRevision(revisionId: string, nowMs: number): number {
    this.db.run(
      `UPDATE cg_evidence_gaps SET state = 'INVALIDATED', generation = generation + 1, updated_at_ms = ?
       WHERE target_kind = 'REVIEW_FINDING_ITEM' AND judgment_revision_id = ? AND state <> 'INVALIDATED'`,
      nowMs,
      revisionId,
    );
    return this.db.run(
      `UPDATE cg_judgment_review_opportunities
       SET state = 'INVALIDATED', reason = 'TARGET_INVALIDATED', next_eligible_at_ms = NULL,
           claim_token = NULL, lease_until_ms = NULL, analysis_retry_at_ms = NULL,
           generation = generation + 1, updated_at_ms = ?
       WHERE judgment_revision_id = ? AND state IN
         ('QUESTION_PENDING', 'PENDING', 'ELIGIBLE', 'DEFERRED', 'DELIVERY_UNCONFIRMED', 'OFFERED', 'ANSWERED', 'ANALYSIS_PENDING')`,
      nowMs,
      revisionId,
    ).changes;
  }

  snooze(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly nextEligibleAtMs: number;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    const current = this.require(input.opportunityId);
    if (
      current.generation !== input.expectedGeneration ||
      !['ELIGIBLE', 'OFFERED', 'DELIVERY_UNCONFIRMED'].includes(current.state) ||
      input.nextEligibleAtMs <= input.nowMs ||
      input.nextEligibleAtMs >= current.expiresAtMs
    )
      throw new Error('JUDGMENT_REVIEW_STALE');
    if (
      this.db.run(
        `UPDATE cg_judgment_review_opportunities
       SET state = 'DEFERRED', reason = 'SNOOZED_BY_USER', next_eligible_at_ms = ?,
           generation = generation + 1, updated_at_ms = ?
       WHERE opportunity_id = ? AND generation = ? AND state IN ('ELIGIBLE', 'OFFERED', 'DELIVERY_UNCONFIRMED')`,
        input.nextEligibleAtMs,
        input.nowMs,
        input.opportunityId,
        input.expectedGeneration,
      ).changes !== 1
    )
      throw new Error('JUDGMENT_REVIEW_STALE');
    return this.require(input.opportunityId);
  }

  dismiss(input: { readonly opportunityId: string; readonly expectedGeneration: number; readonly nowMs: number }): JudgmentReviewOpportunity {
    if (
      this.db.run(
        `UPDATE cg_judgment_review_opportunities
       SET state = 'DISMISSED', claim_token = NULL, lease_until_ms = NULL, reason = 'DISMISSED_BY_USER', next_eligible_at_ms = NULL,
           generation = generation + 1, updated_at_ms = ?
       WHERE opportunity_id = ? AND generation = ?
         AND state IN ('QUESTION_PENDING', 'PENDING', 'ELIGIBLE', 'DEFERRED', 'DELIVERY_UNCONFIRMED', 'OFFERED')`,
        input.nowMs,
        input.opportunityId,
        input.expectedGeneration,
      ).changes !== 1
    )
      throw new Error('JUDGMENT_REVIEW_STALE');
    return this.require(input.opportunityId);
  }

  dismissUnanswered(nowMs: number): number {
    return this.db.run(
      `UPDATE cg_judgment_review_opportunities
       SET state = 'DISMISSED', claim_token = NULL, lease_until_ms = NULL, reason = 'DISABLED_BY_USER', next_eligible_at_ms = NULL,
           generation = generation + 1, updated_at_ms = ?
       WHERE state IN ('QUESTION_PENDING', 'PENDING', 'ELIGIBLE', 'DEFERRED', 'DELIVERY_UNCONFIRMED', 'OFFERED')`,
      nowMs,
    ).changes;
  }

  dismissKind(kind: 'MATERIAL_CHALLENGE' | 'TASK_OUTCOME' | 'TEMPORAL', nowMs: number): number {
    return this.db.run(
      `UPDATE cg_judgment_review_opportunities
       SET state = 'DISMISSED', claim_token = NULL, lease_until_ms = NULL, reason = 'DISABLED_BY_USER', next_eligible_at_ms = NULL,
           generation = generation + 1, updated_at_ms = ?
       WHERE review_kind = ? AND state IN ('QUESTION_PENDING', 'PENDING', 'ELIGIBLE', 'DEFERRED', 'DELIVERY_UNCONFIRMED', 'OFFERED')`,
      nowMs,
      kind,
    ).changes;
  }

  confirmRender(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly presentationRef: string;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    if (
      this.db.run(
        `UPDATE cg_judgment_review_opportunities
       SET state = 'OFFERED', reason = NULL, generation = generation + 1, updated_at_ms = ?
       WHERE opportunity_id = ? AND generation = ? AND state = 'DELIVERY_UNCONFIRMED' AND presentation_ref = ?`,
        input.nowMs,
        input.opportunityId,
        input.expectedGeneration,
        input.presentationRef,
      ).changes !== 1
    )
      throw new Error('JUDGMENT_REVIEW_STALE');
    return this.require(input.opportunityId);
  }

  answer(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly evidenceSpanId: string;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    if (
      this.db.run(
        `UPDATE cg_judgment_review_opportunities
       SET state = 'ANSWERED', answer_evidence_span_id = ?, generation = generation + 1, updated_at_ms = ?
       WHERE opportunity_id = ? AND generation = ? AND state IN ('OFFERED', 'DELIVERY_UNCONFIRMED')`,
        input.evidenceSpanId,
        input.nowMs,
        input.opportunityId,
        input.expectedGeneration,
      ).changes !== 1
    )
      throw new Error('JUDGMENT_REVIEW_STALE');
    return this.require(input.opportunityId);
  }

  findingFor(opportunityId: string): JudgmentReviewFinding | null {
    const row = this.db.get<{ finding_id: string; opportunity_id: string; answer_evidence_span_id: string; items_json: string; reason: string | null }>(
      'SELECT * FROM cg_judgment_review_findings WHERE opportunity_id = ?',
      opportunityId,
    );
    return row === undefined
      ? null
      : {
          findingId: row.finding_id,
          opportunityId: row.opportunity_id,
          answerEvidenceSpanId: row.answer_evidence_span_id,
          items: z.array(ReviewFindingItemSchema).min(1).max(8).parse(JSON.parse(row.items_json)),
          reason: row.reason,
        };
  }

  recentFindingOpportunityIds(limit: number): readonly string[] {
    return this.db
      .all<{ opportunity_id: string }>(
        `SELECT finding.opportunity_id FROM cg_judgment_review_findings AS finding
       JOIN cg_judgment_review_opportunities AS opportunity ON opportunity.opportunity_id = finding.opportunity_id
       WHERE opportunity.state = 'COMPLETED'
       ORDER BY finding.created_at_ms DESC, finding.finding_id DESC LIMIT ?`,
        Math.min(Math.max(limit, 0), 20),
      )
      .map((row) => row.opportunity_id);
  }

  recoverExpiredClaims(nowMs: number): number {
    const expired = this.expireDue(nowMs);
    this.db.run(
      `UPDATE cg_judgment_review_opportunities SET model_attempt_state = 'SENT_UNKNOWN', model_settled_at_ms = ?
       WHERE state IN ('QUESTION_PENDING', 'ANALYSIS_PENDING') AND model_attempt_state = 'SEND_INTENT_DURABLE'
         AND claim_token IS NOT NULL AND lease_until_ms <= ?`,
      nowMs,
      nowMs,
    );
    return (
      expired +
      this.db.run(
        `UPDATE cg_judgment_review_opportunities
       SET claim_token = NULL, lease_until_ms = NULL, analysis_retry_at_ms = ?, generation = generation + 1, updated_at_ms = ?
       WHERE state IN ('QUESTION_PENDING', 'ANALYSIS_PENDING') AND claim_token IS NOT NULL AND lease_until_ms <= ?`,
        nowMs,
        nowMs,
        nowMs,
      ).changes
    );
  }

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.db.transaction(() => {
      const rows = this.db.all<{ opportunity_id: string; generation: number }>(
        `SELECT opportunity_id, generation FROM cg_judgment_review_opportunities
         WHERE (state = 'ANSWERED' OR (state IN ('QUESTION_PENDING', 'ANALYSIS_PENDING') AND claim_token IS NULL))
           AND (analysis_retry_at_ms IS NULL OR analysis_retry_at_ms <= ?)
         ORDER BY updated_at_ms, opportunity_id LIMIT ?`,
        nowMs,
        Math.min(limit, 16),
      );
      return rows.flatMap((row) => {
        const token = randomUUID();
        const leaseUntilMs = nowMs + 30_000;
        const changed = this.db.run(
          `UPDATE cg_judgment_review_opportunities
           SET state = CASE WHEN state = 'QUESTION_PENDING' THEN state ELSE 'ANALYSIS_PENDING' END, claim_token = ?, lease_until_ms = ?,
               analysis_retry_at_ms = NULL, generation = generation + 1, updated_at_ms = ?
           WHERE opportunity_id = ? AND generation = ? AND state IN ('QUESTION_PENDING', 'ANSWERED', 'ANALYSIS_PENDING') AND claim_token IS NULL`,
          token,
          leaseUntilMs,
          nowMs,
          row.opportunity_id,
          row.generation,
        ).changes;
        return changed === 1
          ? [{ ownerId: 'cognition-judgment-review', workId: row.opportunity_id, claimToken: token, leaseUntilMs, deadlineMs: leaseUntilMs }]
          : [];
      });
    });
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return (
      this.db.run(
        `UPDATE cg_judgment_review_opportunities SET lease_until_ms = ?
       WHERE opportunity_id = ? AND claim_token = ? AND state IN ('QUESTION_PENDING', 'ANALYSIS_PENDING')`,
        leaseUntilMs,
        claim.workId,
        claim.claimToken,
      ).changes === 1
    );
  }

  failClaim(claim: OwnerWorkClaim, nowMs: number): void {
    this.db.run(
      `UPDATE cg_judgment_review_opportunities
       SET claim_token = NULL, lease_until_ms = NULL, analysis_retry_at_ms = ?, generation = generation + 1, updated_at_ms = ?,
           model_attempt_state = CASE WHEN model_attempt_state = 'SEND_INTENT_DURABLE' THEN 'SENT_UNKNOWN' ELSE model_attempt_state END,
           model_settled_at_ms = CASE WHEN model_attempt_state = 'SEND_INTENT_DURABLE' THEN ? ELSE model_settled_at_ms END
       WHERE opportunity_id = ? AND claim_token = ? AND state IN ('QUESTION_PENDING', 'ANALYSIS_PENDING')`,
      nowMs + 60_000,
      nowMs,
      nowMs,
      claim.workId,
      claim.claimToken,
    );
  }

  beginModelAttempt(input: {
    readonly claim: OwnerWorkClaim;
    readonly snapshot: Record<string, unknown>;
    readonly nowMs: number;
    readonly check: () => void;
  }): void {
    this.db.transaction(() => {
      input.check();
      if (
        this.db.run(
          `UPDATE cg_judgment_review_opportunities
       SET model_attempt_state = 'SEND_INTENT_DURABLE', model_attempt_json = ?, updated_at_ms = ?
       WHERE opportunity_id = ? AND claim_token = ? AND state IN ('QUESTION_PENDING', 'ANALYSIS_PENDING')
         AND model_attempt_state IS NULL AND lease_until_ms > ?`,
          canonicalJsonScj1({ ...input.snapshot, claimToken: input.claim.claimToken }),
          input.nowMs,
          input.claim.workId,
          input.claim.claimToken,
          input.nowMs,
        ).changes !== 1
      )
        throw new Error('JUDGMENT_REVIEW_CLAIM_STALE');
    });
  }

  settleModelAttempt(
    claim: OwnerWorkClaim,
    settlement: {
      readonly state: 'SENT' | 'SENT_UNKNOWN';
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
      readonly latencyMs: number | null;
      readonly errorCode: string | null;
      readonly responseModelId: string | null;
    },
    nowMs: number,
  ): void {
    if (
      this.db.run(
        `UPDATE cg_judgment_review_opportunities
       SET model_attempt_state = ?, model_attempt_json = json_set(model_attempt_json, '$.settlement', json(?)),
           model_settled_at_ms = ?, updated_at_ms = ?
       WHERE opportunity_id = ? AND json_extract(model_attempt_json, '$.claimToken') = ? AND model_attempt_state IN ('SEND_INTENT_DURABLE', 'SENT_UNKNOWN')`,
        settlement.state,
        canonicalJsonScj1(settlement),
        nowMs,
        nowMs,
        claim.workId,
        claim.claimToken,
      ).changes !== 1
    )
      throw new Error('JUDGMENT_REVIEW_CLAIM_STALE');
  }

  settleQuestion(claim: OwnerWorkClaim, question: ReviewQuestion | null, reason: string | null, nowMs: number): void {
    const parsed = question === null ? null : ReviewQuestionSchema.parse(question);
    if (
      this.db.run(
        `UPDATE cg_judgment_review_opportunities SET question_json = ?, state = ?, reason = ?,
        claim_token = NULL, lease_until_ms = NULL, analysis_retry_at_ms = NULL, generation = generation + 1, updated_at_ms = ?
        WHERE opportunity_id = ? AND claim_token = ? AND state = 'QUESTION_PENDING' AND lease_until_ms > ?`,
        parsed === null ? null : canonicalJsonScj1(parsed),
        parsed === null ? 'DISMISSED' : 'PENDING',
        reason,
        nowMs,
        claim.workId,
        claim.claimToken,
        nowMs,
      ).changes !== 1
    )
      throw new Error('JUDGMENT_REVIEW_CLAIM_STALE');
  }

  invalidateClaim(claim: OwnerWorkClaim, nowMs: number): boolean {
    return (
      this.db.run(
        `UPDATE cg_judgment_review_opportunities
       SET state = 'INVALIDATED', reason = 'TARGET_INVALIDATED', claim_token = NULL,
           lease_until_ms = NULL, analysis_retry_at_ms = NULL, generation = generation + 1, updated_at_ms = ?
       WHERE opportunity_id = ? AND claim_token = ? AND state IN ('QUESTION_PENDING', 'ANALYSIS_PENDING')`,
        nowMs,
        claim.workId,
        claim.claimToken,
      ).changes === 1
    );
  }

  settleFinding(input: {
    readonly claim: OwnerWorkClaim;
    readonly items: readonly ReviewFindingItem[];
    readonly reason: string | null;
    readonly nowMs: number;
    readonly addGaps: (findingId: string) => void;
  }): JudgmentReviewFinding {
    return this.db.transaction(() => {
      const current = this.require(input.claim.workId);
      const claim = this.db.get<{ claim_token: string | null; lease_until_ms: number | null }>(
        'SELECT claim_token, lease_until_ms FROM cg_judgment_review_opportunities WHERE opportunity_id = ?',
        input.claim.workId,
      );
      if (
        current.state !== 'ANALYSIS_PENDING' ||
        claim?.claim_token !== input.claim.claimToken ||
        (claim.lease_until_ms ?? 0) < input.nowMs ||
        current.answerEvidenceSpanId === null
      )
        throw new Error('JUDGMENT_REVIEW_CLAIM_STALE');
      const items = z.array(ReviewFindingItemSchema).min(1).max(8).parse(input.items);
      if (
        items.some((item) => canonicalJsonScj1(item.target) !== canonicalJsonScj1(current.target)) ||
        (current.target.kind !== 'JUDGMENT_REVISION' && items.some((item) => !['OUTCOME_ONLY', 'NO_CHANGE', 'INSUFFICIENT'].includes(item.kind)))
      )
        throw new Error('JUDGMENT_REVIEW_FINDING_TARGET_INVALID');
      const findingId = randomUUID();
      this.db.run(
        `INSERT INTO cg_judgment_review_findings
         (finding_id, opportunity_id, answer_evidence_span_id, items_json, reason, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
        findingId,
        current.opportunityId,
        current.answerEvidenceSpanId,
        JSON.stringify(items),
        input.reason,
        input.nowMs,
      );
      input.addGaps(findingId);
      if (
        this.db.run(
          `UPDATE cg_judgment_review_opportunities
         SET state = 'COMPLETED', claim_token = NULL, lease_until_ms = NULL,
             generation = generation + 1, updated_at_ms = ?
         WHERE opportunity_id = ? AND claim_token = ? AND state IN ('QUESTION_PENDING', 'ANALYSIS_PENDING')`,
          input.nowMs,
          current.opportunityId,
          input.claim.claimToken,
        ).changes !== 1
      )
        throw new Error('JUDGMENT_REVIEW_CLAIM_STALE');
      return this.findingFor(current.opportunityId)!;
    });
  }

  private decode(row: ReviewRow): JudgmentReviewOpportunity {
    const target = ReviewTargetSchema.parse(
      row.target_kind === 'JUDGMENT_REVISION'
        ? { kind: row.target_kind, judgmentRevisionId: row.judgment_revision_id }
        : row.target_kind === 'OUTCOME_REF'
          ? { kind: row.target_kind, outcomeOwner: row.outcome_owner, outcomeRef: row.outcome_ref }
          : { kind: row.target_kind, problemId: row.problem_id, episodeId: row.episode_id, executionId: row.execution_id },
    );
    return {
      opportunityId: row.opportunity_id,
      target,
      triggerRef: row.trigger_ref,
      reviewKind: row.review_kind,
      state: ReviewStateSchema.parse(row.state),
      reason: row.reason,
      generation: z.number().int().min(1).parse(row.generation),
      notBeforeMs: row.not_before_ms,
      expiresAtMs: row.expires_at_ms,
      nextEligibleAtMs: row.next_eligible_at_ms,
      presentationRef: row.presentation_ref,
      answerEvidenceSpanId: row.answer_evidence_span_id,
      restoreEpoch: row.restore_epoch,
      questionIntent: row.question_intent_json === null ? null : QuestionIntentSchema.parse(JSON.parse(row.question_intent_json)),
      question: row.question_json === null ? null : ReviewQuestionSchema.parse(JSON.parse(row.question_json)),
      modelAttemptState: row.model_attempt_state,
    };
  }
}
