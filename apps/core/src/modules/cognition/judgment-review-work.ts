import { generateReviewQuestion } from './judgment-review-question.js';
import type { ReviewFindingItem, JudgmentReviewOpportunity, JudgmentReviewModelDependencies } from './judgment-review-contract.js';
import { createHash, randomUUID } from 'node:crypto';
import type { SqliteCognitionJudgmentReviewStore } from '../../adapters/sqlite/cognition-judgment-review-store.js';
import type { SqliteCognitionEvidenceGapStore } from '../../adapters/sqlite/cognition-evidence-gap-store.js';
import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { P5Settings } from '../user-control/p5-settings.js';
import type { JudgmentStandards } from './judgment-standards.js';
import type { CognitionReviewRequest } from './cognition-model-port.js';
import { cognitionModelPermissionScope } from './cognition-model-permission.js';
import { exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { reviewSettingKind } from './judgment-review-setting.js';

/** Question wording and answered-review analysis share the opportunity row and MODEL participant. */
export class JudgmentReviewWork implements OwnerWorkParticipant {
  readonly participantId = 'cognition-judgment-review';
  readonly lane = 'MODEL' as const;

  constructor(
    private readonly store: SqliteCognitionJudgmentReviewStore,
    private readonly gaps: SqliteCognitionEvidenceGapStore,
    private readonly standards: JudgmentStandards,
    private readonly sourceEvidence: SourceEvidence,
    private readonly settings: P5Settings,
    private readonly model: JudgmentReviewModelDependencies,
    private readonly targetCurrent: (opportunityId: string) => boolean,
  ) {}

  recoverExpiredClaims(nowMs: number): number {
    return this.store.recoverExpiredClaims(nowMs);
  }
  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.store.claimDue(nowMs, limit);
  }
  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.store.renewClaim(claim, leaseUntilMs);
  }
  failClaim(claim: OwnerWorkClaim, _failure: OwnerWorkFailure): void {
    this.store.failClaim(claim, Date.now());
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new Error('JUDGMENT_REVIEW_ABORTED');
    const opportunity = this.store.require(claim.workId);
    if (opportunity.state === 'QUESTION_PENDING') {
      await generateReviewQuestion({
        store: this.store,
        opportunity,
        claim,
        sources: this.sourceEvidence,
        settings: this.settings,
        model: this.model,
        current: () => this.targetCurrent(opportunity.opportunityId),
        signal,
      });
      return;
    }
    const answerRef = opportunity.answerEvidenceSpanId;
    if (answerRef === null) throw new Error('JUDGMENT_REVIEW_ANSWER_MISSING');
    const answer = this.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [answerRef] }).spans[0];
    const standard = opportunity.target.kind === 'JUDGMENT_REVISION' ? this.standards.activeReviewTarget(opportunity.target.judgmentRevisionId) : null;
    if (
      !this.targetCurrent(opportunity.opportunityId) ||
      answer?.role !== 'USER' ||
      !answer.eligibleForCognition ||
      opportunity.restoreEpoch !== this.standards.restoreEpoch() ||
      (opportunity.target.kind === 'JUDGMENT_REVISION' && standard === null)
    ) {
      this.store.invalidateClaim(claim, Date.now());
      return;
    }
    const missingOrdinal =
      standard?.payload.evidenceRequirements.findIndex(
        (requirement) => answer.quote.trim().toLocaleLowerCase() === `missing: ${requirement.description}`.toLocaleLowerCase(),
      ) ?? -1;
    let items: readonly ReviewFindingItem[] =
      missingOrdinal >= 0
        ? [{ target: opportunity.target, kind: 'MISSING', requirementOrdinal: missingOrdinal }]
        : [{ target: opportunity.target, kind: opportunity.target.kind !== 'JUDGMENT_REVISION' ? 'OUTCOME_ONLY' : 'INSUFFICIENT' }];
    const reviewAllowed = this.settings.reviewAllowed(reviewSettingKind(opportunity.reviewKind));
    let reason =
      missingOrdinal >= 0 || opportunity.target.kind !== 'JUDGMENT_REVISION'
        ? null
        : reviewAllowed
          ? 'LOCAL_ANALYSIS_INSUFFICIENT'
          : 'ANALYSIS_DISABLED_NO_ACCEPTED_CUT';
    if (opportunity.modelAttemptState !== null && reason !== null) reason = 'MODEL_REVIEW_UNAVAILABLE';
    if (missingOrdinal < 0 && opportunity.target.kind === 'JUDGMENT_REVISION' && standard !== null && reviewAllowed && opportunity.modelAttemptState === null) {
      const reviewed = await this.reviewWithModel(
        claim,
        opportunity,
        answer.quote,
        standard.normativeText,
        standard.payload.evidenceRequirements.map((requirement) => requirement.description),
        signal,
      );
      if (reviewed !== null) {
        items = reviewed;
        reason = null;
      } else if (this.store.require(claim.workId).modelAttemptState !== null) reason = 'MODEL_REVIEW_UNAVAILABLE';
    }
    const provenance = items.some((item) => item.kind === 'MISSING') ? this.sourceEvidence.evidenceProvenance([answerRef]) : null;
    if (signal.aborted) throw new Error('JUDGMENT_REVIEW_ABORTED');
    const current = this.store.require(claim.workId);
    if (
      !this.targetCurrent(current.opportunityId) ||
      current.restoreEpoch !== this.standards.restoreEpoch() ||
      (current.target.kind === 'JUDGMENT_REVISION' && this.standards.activeReviewTarget(current.target.judgmentRevisionId) === null) ||
      this.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [answerRef] }).spans[0]?.eligibleForCognition !== true
    ) {
      this.store.invalidateClaim(claim, Date.now());
      return;
    }
    this.store.settleFinding({
      claim,
      items,
      reason,
      nowMs: Date.now(),
      addGaps: (findingId) => {
        if (provenance === null) return;
        if (standard === null) throw new Error('JUDGMENT_REVIEW_STANDARD_MISSING');
        items.forEach((item, index) => {
          if (item.kind !== 'MISSING' || item.requirementOrdinal === undefined) return;
          const requirement = standard.payload.evidenceRequirements[item.requirementOrdinal];
          if (requirement === undefined) throw new Error('JUDGMENT_REVIEW_REQUIREMENT_MISSING');
          this.gaps.ensureReviewFindingItem({
            judgmentRevisionId: standard.revisionId,
            reviewFindingId: findingId,
            findingItemOrdinal: index,
            requirementOrdinal: item.requirementOrdinal,
            requirement,
            applicability: standard.payload.applicability,
            sourceCutDigest: provenance.sourceCutDigest,
            causalRootRef: `judgment:${standard.revisionId}`,
            createdAtMs: Date.now(),
          });
        });
      },
    });
  }

  private async reviewWithModel(
    claim: OwnerWorkClaim,
    opportunity: JudgmentReviewOpportunity,
    answerText: string,
    normativeText: string,
    evidenceRequirements: readonly string[],
    signal: AbortSignal,
  ): Promise<readonly ReviewFindingItem[] | null> {
    const resolved = await this.model.modelResolver().catch(() => null);
    if (resolved?.adapter.review === undefined) return null;
    const scope = cognitionModelPermissionScope(resolved, 'JUDGMENT_REVIEW');
    const grant = exactEligibleDataUseGrant(
      this.model.dataLifecycle.checkEligibility({
        useKind: 'MODEL_PROCESSING',
        userId: this.model.userId(),
        scope,
      }),
    );
    if (grant === null) return null;
    const request: CognitionReviewRequest = {
      requestId: randomUUID(),
      answerEvidenceSpanId: opportunity.answerEvidenceSpanId!,
      answerText,
      target:
        opportunity.target.kind === 'JUDGMENT_REVISION'
          ? opportunity.target
          : (() => {
              throw new Error('JUDGMENT_REVIEW_TARGET_INVALID');
            })(),
      normativeText,
      evidenceRequirements,
    };
    const inputDigest = createHash('sha256').update(canonicalJsonScj1(request)).digest('hex');
    const answerSource = this.sourceEvidence.evidenceProvenance([request.answerEvidenceSpanId]).items[0];
    if (answerSource === undefined) return null;
    let sent = false;
    try {
      const result = await resolved.adapter.review(request, {
        deadlineMs: Date.now() + Math.min(resolved.timeoutMs, 25_000),
        signal,
        attemptLimit: 1,
        repairLimit: 0,
        attempt: {
          beforeSend: () => {
            this.store.beginModelAttempt({
              claim,
              nowMs: Date.now(),
              snapshot: {
                attemptId: request.requestId,
                answerEvidenceSpanId: request.answerEvidenceSpanId,
                inputDigest,
                permissionId: grant.permissionId,
                permissionGeneration: grant.generation,
                retentionPolicy: grant.retentionPolicy,
                profileId: resolved.profileId,
                profileGeneration: resolved.profileGeneration,
                destinationFingerprint: resolved.destinationFingerprint,
                restoreEpoch: opportunity.restoreEpoch,
                answerSourceId: answerSource.sourceId,
                answerSourceGeneration: answerSource.sourceGeneration,
              },
              check: () => {
                const current = this.store.require(claim.workId);
                const reviewAllowed = this.settings.reviewAllowed(reviewSettingKind(current.reviewKind));
                const eligible = exactEligibleDataUseGrant(
                  this.model.dataLifecycle.checkEligibility({
                    useKind: 'MODEL_PROCESSING',
                    userId: this.model.userId(),
                    scope,
                  }),
                );
                if (
                  !reviewAllowed ||
                  !this.model.modelProfileCurrent(resolved.profileId, resolved.profileGeneration) ||
                  current.restoreEpoch !== this.standards.restoreEpoch() ||
                  current.answerEvidenceSpanId !== request.answerEvidenceSpanId ||
                  current.target.kind !== 'JUDGMENT_REVISION' ||
                  this.standards.activeReviewTarget(current.target.judgmentRevisionId) === null ||
                  this.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [request.answerEvidenceSpanId] }).spans[0]
                    ?.eligibleForCognition !== true ||
                  this.sourceEvidence.evidenceProvenance([request.answerEvidenceSpanId]).items[0]?.sourceGeneration !== answerSource.sourceGeneration ||
                  this.model.dataLifecycle.deletionBarrierFor('source', answerSource.sourceId) !== null ||
                  eligible?.permissionId !== grant.permissionId ||
                  eligible.generation !== grant.generation
                )
                  throw new Error('JUDGMENT_REVIEW_MODEL_ADMISSION_STALE');
              },
            });
            sent = true;
          },
          settle: (outcome) =>
            this.store.settleModelAttempt(
              claim,
              {
                state: outcome.state === 'COMPLETED' ? 'SENT' : 'SENT_UNKNOWN',
                inputTokens: outcome.inputTokens,
                outputTokens: outcome.outputTokens,
                latencyMs: outcome.latencyMs === null ? null : Math.trunc(outcome.latencyMs),
                errorCode: outcome.errorCode,
                responseModelId: outcome.responseModelId ?? null,
              },
              Date.now(),
            ),
        },
      });
      if (!sent || this.store.require(claim.workId).modelAttemptState !== 'SENT') return null;
      return result.items.map((item) =>
        item.requirementOrdinal === null
          ? { target: opportunity.target, kind: item.kind }
          : { target: opportunity.target, kind: item.kind, requirementOrdinal: item.requirementOrdinal },
      );
    } catch {
      if (sent && this.store.require(claim.workId).modelAttemptState === 'SEND_INTENT_DURABLE')
        this.store.settleModelAttempt(
          claim,
          { state: 'SENT_UNKNOWN', inputTokens: null, outputTokens: null, latencyMs: null, errorCode: null, responseModelId: null },
          Date.now(),
        );
      return null;
    }
  }
}
