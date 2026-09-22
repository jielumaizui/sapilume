import { createHash } from 'node:crypto';
import type { SqliteCognitionJudgmentReviewStore, JudgmentReviewOpportunity } from '../../adapters/sqlite/cognition-judgment-review-store.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { P5Settings } from '../user-control/p5-settings.js';
import type { JudgmentStandards } from './judgment-standards.js';
import type { SqliteCognitionEvidenceGapStore } from '../../adapters/sqlite/cognition-evidence-gap-store.js';
import { JudgmentReviewWork, type JudgmentReviewModelDependencies } from './judgment-review-work.js';

/** Cognition's single review opportunity owner; no separate reminder state. */
export class JudgmentReviews {
  constructor(
    private readonly store: SqliteCognitionJudgmentReviewStore,
    private readonly standards: JudgmentStandards,
    private readonly sourceEvidence: SourceEvidence,
    private readonly settings: P5Settings,
    private readonly gaps: SqliteCognitionEvidenceGapStore,
    private readonly model: JudgmentReviewModelDependencies,
  ) {}

  observeMaterialChallenge(input: { readonly judgmentRevisionId: string; readonly evidenceSpanId: string }): JudgmentReviewOpportunity | null {
    const settings = this.settings.read();
    if (!settings.p5Enabled || !settings.proactiveReviewEnabled || settings.disabledReviewKinds.includes('CONTESTED')) return null;
    const standard = this.standards.activeReviewTarget(input.judgmentRevisionId);
    if (standard === null) return null;
    const span = this.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [input.evidenceSpanId] }).spans[0];
    if (span?.role !== 'USER' || !span.eligibleForCognition) return null;
    const source = this.sourceEvidence.evidenceProvenance([input.evidenceSpanId]).items[0];
    if (source?.sourceGeneration === undefined) return null;
    return this.store.ensureChallenge({
      judgmentRevisionId: standard.revisionId,
      triggerRef: input.evidenceSpanId,
      triggerGeneration: source.sourceGeneration,
      restoreEpoch: this.standards.restoreEpoch(),
      applicabilityDigest: createHash('sha256').update(canonicalJsonScj1(standard.payload.applicability)).digest('hex'),
      nowMs: Date.now(),
    });
  }

  observeTaskOutcome(input: {
    readonly evidenceSpanId: string;
    readonly taskOutcome: 'ACHIEVED' | 'PARTIAL' | 'NOT_ACHIEVED' | 'UNKNOWN';
  }): JudgmentReviewOpportunity | null {
    const settings = this.settings.read();
    if (!settings.p5Enabled || !settings.proactiveReviewEnabled || settings.disabledReviewKinds.includes('OUTCOME') || input.taskOutcome === 'UNKNOWN')
      return null;
    const span = this.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [input.evidenceSpanId] }).spans[0];
    if (span?.role !== 'USER' || !span.eligibleForCognition) return null;
    const source = this.sourceEvidence.evidenceProvenance([input.evidenceSpanId]).items[0];
    if (source?.sourceGeneration === undefined) return null;
    return this.store.ensureOutcome({
      outcomeRef: input.evidenceSpanId,
      triggerGeneration: source.sourceGeneration,
      restoreEpoch: this.standards.restoreEpoch(),
      applicabilityDigest: createHash('sha256')
        .update(canonicalJsonScj1({ taskOutcome: input.taskOutcome }))
        .digest('hex'),
      nowMs: Date.now(),
    });
  }

  list(): readonly JudgmentReviewOpportunity[] {
    return this.store.list();
  }

  listPresentable(nowMs: number): readonly JudgmentReviewOpportunity[] {
    this.discoverTemporalDue(nowMs);
    return this.store
      .list()
      .filter(
        (item) =>
          item.expiresAtMs > nowMs &&
          this.targetReadable(item.opportunityId) &&
          (item.state === 'OFFERED' ||
            item.state === 'ELIGIBLE' ||
            (item.state === 'PENDING' && item.notBeforeMs <= nowMs) ||
            (item.state === 'DEFERRED' && item.nextEligibleAtMs !== null && item.nextEligibleAtMs <= nowMs)),
      )
      .sort(
        (left, right) =>
          (left.reviewKind === 'MATERIAL_CHALLENGE' ? 0 : left.reviewKind === 'TEMPORAL' ? 1 : 2) -
            (right.reviewKind === 'MATERIAL_CHALLENGE' ? 0 : right.reviewKind === 'TEMPORAL' ? 1 : 2) || left.notBeforeMs - right.notBeforeMs,
      );
  }

  private discoverTemporalDue(nowMs: number): void {
    const allowedSinceMs = this.settings.temporalReviewAllowedSinceMs();
    if (allowedSinceMs === null) return;
    for (const candidate of this.store.dueTemporalCandidates(nowMs, allowedSinceMs)) {
      const standard = this.standards.activeReviewTarget(candidate.judgmentRevisionId);
      if (standard?.projection.eligibility !== 'ELIGIBLE' || !standard.projection.reviewDue) continue;
      this.store.ensureTemporal({
        judgmentRevisionId: standard.revisionId,
        revisionNo: candidate.revisionNo,
        dueAtMs: candidate.dueAtMs,
        restoreEpoch: this.standards.restoreEpoch(),
        applicabilityDigest: createHash('sha256').update(canonicalJsonScj1(standard.payload.applicability)).digest('hex'),
        nowMs,
      });
    }
  }

  findingFor(opportunityId: string) {
    const finding = this.store.findingFor(opportunityId);
    if (finding === null || !this.targetReadable(opportunityId)) return null;
    const answer = this.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [finding.answerEvidenceSpanId] }).spans[0];
    return answer?.role === 'USER' && answer.eligibleForCognition ? finding : null;
  }

  recentFindings(): readonly { readonly opportunity: JudgmentReviewOpportunity; readonly finding: NonNullable<ReturnType<JudgmentReviews['findingFor']>> }[] {
    return this.store
      .recentFindingOpportunityIds(20)
      .flatMap((opportunityId) => {
        const finding = this.findingFor(opportunityId);
        return finding === null ? [] : [{ opportunity: this.require(opportunityId), finding }];
      })
      .slice(0, 3);
  }

  invalidateForSource(sourceId: string, nowMs: number): number {
    return this.store.invalidateForSource(sourceId, nowMs);
  }

  work(): JudgmentReviewWork {
    return new JudgmentReviewWork(this.store, this.gaps, this.standards, this.sourceEvidence, this.settings, this.model);
  }

  require(opportunityId: string): JudgmentReviewOpportunity {
    return this.store.require(opportunityId);
  }

  targetReadable(opportunityId: string): boolean {
    const opportunity = this.require(opportunityId);
    if (opportunity.restoreEpoch !== this.standards.restoreEpoch()) return false;
    if (opportunity.reviewKind === 'TEMPORAL') {
      const standard = opportunity.target.kind === 'JUDGMENT_REVISION' ? this.standards.activeReviewTarget(opportunity.target.judgmentRevisionId) : null;
      return standard?.projection.reviewDue === true && standard.projection.eligibility === 'ELIGIBLE';
    }
    const trigger = this.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [opportunity.triggerRef] }).spans[0];
    return (
      trigger?.role === 'USER' &&
      trigger.eligibleForCognition &&
      (opportunity.target.kind === 'OUTCOME_REF' || this.standards.activeReviewTarget(opportunity.target.judgmentRevisionId) !== null)
    );
  }

  prepare(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly presentationRef: string;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    if (!this.targetReadable(input.opportunityId)) throw new Error('JUDGMENT_REVIEW_TARGET_INVALID');
    return this.store.prepare(input);
  }

  defer(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly reason: 'WAITING_SAFE_BOUNDARY' | 'INTERACTION_BUSY' | 'DELIVERY_BUDGET_EXHAUSTED';
    readonly nextEligibleAtMs: number;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    if (!this.targetReadable(input.opportunityId)) throw new Error('JUDGMENT_REVIEW_TARGET_INVALID');
    return this.store.defer(input);
  }

  confirmRender(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly presentationRef: string;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    if (!this.targetReadable(input.opportunityId)) throw new Error('JUDGMENT_REVIEW_TARGET_INVALID');
    return this.store.confirmRender(input);
  }

  snooze(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly nextEligibleAtMs: number;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    return this.store.snooze(input);
  }

  dismiss(input: { readonly opportunityId: string; readonly expectedGeneration: number; readonly nowMs: number }): JudgmentReviewOpportunity {
    return this.store.dismiss(input);
  }

  dismissUnanswered(nowMs: number): number {
    return this.store.dismissUnanswered(nowMs);
  }
  dismissKind(kind: 'MATERIAL_CHALLENGE' | 'TASK_OUTCOME' | 'TEMPORAL', nowMs: number): number {
    return this.store.dismissKind(kind, nowMs);
  }

  answer(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly evidenceSpanId: string;
    readonly nowMs: number;
  }): JudgmentReviewOpportunity {
    if (!this.targetReadable(input.opportunityId)) throw new Error('JUDGMENT_REVIEW_TARGET_INVALID');
    return this.store.answer(input);
  }
}
