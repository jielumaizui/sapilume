import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { createHash, randomUUID } from 'node:crypto';
import type { SqliteContextReviewRenderStore } from '../adapters/sqlite/context-review-render-store.js';
import type { SqliteP5InterventionBudget } from '../adapters/sqlite/p5-intervention-budget.js';
import type { JudgmentReviews } from '../modules/cognition/judgment-reviews.js';
import type { JudgmentReviewOpportunity } from '../modules/cognition/judgment-review-contract.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { dataUseGrantCovers, exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { P5Settings } from '../modules/user-control/p5-settings.js';
import { reviewSettingKind } from '../modules/cognition/judgment-review-setting.js';

/** Cross-owner transaction only: all review, render, budget and body facts stay with their original owners. */
export class JudgmentReviewCommands {
  constructor(
    private readonly dependencies: {
      readonly transact: <T>(work: () => T) => T;
      readonly reviews: JudgmentReviews;
      readonly renderer: SqliteContextReviewRenderStore;
      readonly budget: SqliteP5InterventionBudget;
      readonly sourceEvidence: SourceEvidence;
      readonly dataLifecycle: DataLifecycle;
      readonly settings: P5Settings;
      readonly userId: () => string;
    },
  ) {}

  private reviewAllowed(opportunity: JudgmentReviewOpportunity): boolean {
    return this.dependencies.settings.reviewAllowed(reviewSettingKind(opportunity.reviewKind));
  }

  prepareWorkshop(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly safeToInterrupt: boolean;
    readonly sessionId: string;
  }): JudgmentReviewOpportunity {
    return this.dependencies.transact(() => {
      const opportunity = this.dependencies.reviews.require(input.opportunityId);
      if (!this.reviewAllowed(opportunity)) throw new Error('DISABLED_BY_USER');
      if (opportunity.generation !== input.expectedGeneration) throw new Error('JUDGMENT_REVIEW_STALE');
      const nowMs = Date.now();
      if (!input.safeToInterrupt)
        return this.dependencies.reviews.defer({
          opportunityId: opportunity.opportunityId,
          expectedGeneration: opportunity.generation,
          reason: 'WAITING_SAFE_BOUNDARY',
          nextEligibleAtMs: nowMs + 5 * 60_000,
          nowMs,
        });
      const budget = this.dependencies.budget.reserveReview({
        userId: this.dependencies.userId(),
        sessionId: input.sessionId,
        opportunityId: input.opportunityId,
        generation: opportunity.generation,
        nowMs,
      });
      if (!budget.reserved)
        return this.dependencies.reviews.defer({
          opportunityId: opportunity.opportunityId,
          expectedGeneration: opportunity.generation,
          reason: 'DELIVERY_BUDGET_EXHAUSTED',
          nextEligibleAtMs: budget.nextEligibleAtMs,
          nowMs,
        });
      return this.dependencies.reviews.prepare({
        opportunityId: opportunity.opportunityId,
        expectedGeneration: input.expectedGeneration,
        presentationRef: randomUUID(),
        nowMs,
      });
    });
  }

  confirmWorkshopRender(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly presentationRef: string;
  }): JudgmentReviewOpportunity {
    return this.dependencies.transact(() => {
      const opportunity = this.dependencies.reviews.require(input.opportunityId);
      if (!this.reviewAllowed(opportunity)) throw new Error('DISABLED_BY_USER');
      if (
        opportunity.generation !== input.expectedGeneration ||
        opportunity.presentationRef !== input.presentationRef ||
        opportunity.state !== 'DELIVERY_UNCONFIRMED'
      )
        throw new Error('JUDGMENT_REVIEW_STALE');
      const nowMs = Date.now();
      this.dependencies.renderer.record({ opportunityId: opportunity.opportunityId, presentationRef: input.presentationRef, renderedAtMs: nowMs });
      return this.dependencies.reviews.confirmRender({ ...input, nowMs });
    });
  }

  snooze(input: { readonly opportunityId: string; readonly expectedGeneration: number }): JudgmentReviewOpportunity {
    return this.dependencies.transact(() => {
      const nowMs = Date.now();
      return this.dependencies.reviews.snooze({ ...input, nowMs, nextEligibleAtMs: nowMs + 7 * 86_400_000 });
    });
  }

  dismiss(input: { readonly opportunityId: string; readonly expectedGeneration: number }): JudgmentReviewOpportunity {
    return this.dependencies.transact(() => this.dependencies.reviews.dismiss({ ...input, nowMs: Date.now() }));
  }

  captureAnswer(input: {
    readonly opportunityId: string;
    readonly expectedGeneration: number;
    readonly commandId: string;
    readonly text: string;
  }): JudgmentReviewOpportunity {
    return this.dependencies.transact(() => {
      const current = this.dependencies.reviews.require(input.opportunityId);
      const fingerprint = createHash('sha256')
        .update(canonicalJsonScj1(['REVIEW_QUESTION_ANSWER_V1', input.opportunityId, current.target, current.questionIntent, current.question, input.text]))
        .digest('hex');
      const userId = this.dependencies.userId();
      const existing = this.dependencies.sourceEvidence.runFeedback.findCommand(userId, input.commandId);
      if (existing !== null) {
        if (
          existing.typedKind !== 'JUDGMENT_REVIEW_ANSWER_V1' ||
          existing.fingerprint !== fingerprint ||
          current.answerEvidenceSpanId !== existing.record.evidenceSpanId
        )
          throw new Error('JUDGMENT_REVIEW_ANSWER_CONFLICT');
        return current;
      }
      if (current.generation !== input.expectedGeneration || !['OFFERED', 'DELIVERY_UNCONFIRMED'].includes(current.state))
        throw new Error('JUDGMENT_REVIEW_STALE');
      if (!this.dependencies.reviews.targetReadable(input.opportunityId)) throw new Error('JUDGMENT_REVIEW_TARGET_INVALID');
      if (!this.reviewAllowed(current)) throw new Error('DISABLED_BY_USER');
      const sourceId = this.dependencies.sourceEvidence.runFeedback.allocateSourceId();
      const scope = exactDataUseScope({ source: sourceId, operation: input.commandId });
      const grant = this.dependencies.dataLifecycle.grantUse({ useKind: 'USER_COMMAND_CAPTURE', userId, scope });
      const eligibility = this.dependencies.dataLifecycle.checkEligibility({ useKind: 'USER_COMMAND_CAPTURE', userId, scope });
      const matched = this.dependencies.dataLifecycle.dataUseGrant(grant.permissionId);
      if (
        matched?.state !== 'granted' ||
        matched.generation !== grant.generation ||
        !dataUseGrantCovers('USER_COMMAND_CAPTURE', matched.scope, scope) ||
        eligibility.generation !== grant.generation ||
        !eligibility.matchedGrants.some((candidate) => candidate.permissionId === grant.permissionId) ||
        this.dependencies.dataLifecycle.deletionBarrierFor('source', sourceId) !== null
      )
        throw new Error('JUDGMENT_REVIEW_PERMISSION_STALE');
      const source = this.dependencies.sourceEvidence.runFeedback.record({
        sourceId,
        userId,
        commandId: input.commandId,
        judgmentReviewAnswerId: input.commandId,
        text: input.text,
        permissionGeneration: grant.generation,
        fingerprint,
      });
      const span = this.dependencies.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [source.record.evidenceSpanId] })
        .spans[0];
      if (span?.role !== 'USER' || !span.eligibleForCognition || span.quote !== input.text) throw new Error('JUDGMENT_REVIEW_ANSWER_STALE');
      this.dependencies.reviews.recordTaskAnswer(input.opportunityId, span.evidenceSpanId, input.commandId, Date.now());
      return this.dependencies.reviews.answer({
        opportunityId: input.opportunityId,
        expectedGeneration: input.expectedGeneration,
        evidenceSpanId: source.record.evidenceSpanId,
        nowMs: Date.now(),
      });
    });
  }
}
