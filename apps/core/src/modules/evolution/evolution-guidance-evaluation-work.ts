import { randomUUID } from 'node:crypto';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import {
  CognitionModelCallAborted,
  CognitionModelPermanentFailure,
  CognitionModelTransientFailure,
  type ModelAttemptObserver,
  type ModelAttemptProfileIdentity,
} from '../cognition/cognition-model-port.js';
import { exactDataUseScope, exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle-contract.js';
import { modelInputPermissionsCurrent } from '../data-lifecycle/model-input-permission.js';
import { EvolutionGuidanceProposalWork } from './evolution-guidance-proposal-work.js';
import type { EvolutionRepository } from './evolution-persistence-contract.js';

export class EvolutionGuidanceEvaluationWork extends EvolutionGuidanceProposalWork {
  protected async executeCognitionPreview(
    claim: OwnerWorkClaim,
    step: NonNullable<ReturnType<EvolutionRepository['cognitionEvaluationStep']>>,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.validEvaluationDependencies(step.evaluationId)) throw new Error('EVOLUTION_COGNITION_INPUT_INVALIDATED');
    if (step.nextStep === 'CG_SETTLE') {
      if (!this.repository.settleCognitionPreviews(claim.workId, claim.claimToken, step.evaluationId, Date.now()))
        throw new Error('EVOLUTION_COGNITION_CLAIM_STALE');
      return;
    }
    if (step.originalOperationId === null || step.unitId === null || this.cognition === undefined) throw new Error('EVOLUTION_COGNITION_INPUT_MISSING');
    const budget = this.repository.modelCallBudget(claim.workId, claim.claimToken, 3, Date.now());
    if (budget === 'WAIT_NEXT_DAY' || budget === 'BUDGET_CONFIGURATION_REQUIRED') {
      if (!this.repository.deferModelStep(claim.workId, claim.claimToken, budget, Date.now())) throw new Error('EVOLUTION_COGNITION_CLAIM_STALE');
      return;
    }
    if (budget !== 'READY') throw new Error('EVOLUTION_COGNITION_CLAIM_STALE');
    const arm = step.nextStep === 'CG_BASELINE' ? 'BASELINE' : 'CANDIDATE';
    const routeConsumer = step.consumer === 'MODEL_ROUTE_INTERPRETATION' || step.consumer === 'MODEL_ROUTE_CONSOLIDATION';
    const routeProfile = step.candidateProfileRef !== null ? (arm === 'BASELINE' ? step.baselineProfileRef : step.candidateProfileRef) : null;
    if (routeConsumer && routeProfile === null) throw new Error('EVOLUTION_MODEL_ROUTE_BINDING_INVALID');
    const guidanceText = arm === 'BASELINE' ? step.baselineGuidance : step.candidateGuidance;
    const maxRetryRounds = arm === 'BASELINE' ? step.baselineMaxRetryRounds : step.candidateMaxRetryRounds;
    const budgetRevision = this.repository.currentModelBudgetRevision();
    let profile: ModelAttemptProfileIdentity | null = null;
    let boundGrant: { readonly permissionId: string; readonly generation: number } | null = null;
    let ordinal = 0;
    let pendingAttemptId: string | null = null;
    const modelGrant = () =>
      profile === null
        ? null
        : exactEligibleDataUseGrant(
            this.dataLifecycle.checkEligibility({
              useKind: 'MODEL_PROCESSING',
              userId: this.userId,
              scope:
                profile.inputPermissions?.[0]?.permissionScope ??
                exactDataUseScope({
                  processingLocation: 'REMOTE',
                  provider: profile.profileId,
                  profileGeneration: profile.profileGeneration,
                  modelRole: 'LLM',
                  modelPurpose: 'EVOLUTION_EVALUATION',
                  destinationFingerprint: profile.destinationFingerprint,
                }),
            }),
          );
    const authorized = () => {
      const grant = modelGrant();
      return (
        this.validEvaluationDependencies(step.evaluationId) &&
        (step.mode !== 'SHADOW' || (step.sourceEvaluationId !== null && this.cognitionBindingCurrent(step.sourceEvaluationId))) &&
        this.repository.cognitionEvaluationStep(claim.workId, claim.claimToken, Date.now())?.roundNo === step.roundNo &&
        grant !== null &&
        (profile?.inputPermissions === undefined || modelInputPermissionsCurrent(this.dataLifecycle, this.userId, profile.inputPermissions)) &&
        (boundGrant === null || (grant.permissionId === boundGrant.permissionId && grant.generation === boundGrant.generation))
      );
    };
    const attempt: ModelAttemptObserver = {
      bindProfile: (identity) => {
        if (
          identity.role !== 'LLM' ||
          profile !== null ||
          (routeProfile !== null && (identity.profileId !== routeProfile.profileId || identity.profileGeneration !== routeProfile.generation))
        )
          throw new Error('EVOLUTION_COGNITION_PROFILE_INVALID');
        profile = identity;
      },
      beforeSend: (reservation) => {
        const selected = profile;
        const grant = modelGrant();
        if (selected === null || grant === null || pendingAttemptId !== null || ordinal >= 3 || !authorized())
          throw new Error('EVOLUTION_COGNITION_ATTEMPT_INVALID');
        boundGrant ??= { permissionId: grant.permissionId, generation: grant.generation };
        const attemptId = randomUUID();
        this.repository.reserveModelAttempt(
          {
            attemptId,
            workId: claim.workId,
            claimToken: claim.claimToken,
            unitKey: step.unitId!,
            arm,
            ownerKind: 'EV_WORK' as const,
            callKind: step.consumer === 'MODEL_ROUTE_CONSOLIDATION' ? 'CG_CONSOLIDATION' : 'CG_INTERPRETATION',
            roundNo: step.roundNo,
            ordinal: ordinal + 1,
            profileId: selected.profileId,
            profileGeneration: selected.profileGeneration,
            permissionId: grant.permissionId,
            permissionGeneration: grant.generation,
            ...(selected.inputPermissions === undefined ? {} : { inputPermissions: selected.inputPermissions }),
            destinationFingerprint: selected.destinationFingerprint,
            budgetRevision,
            ...(reservation === undefined ? {} : { reservedTokens: reservation.estimatedInputTokens + reservation.maxOutputTokens }),
          },
          Date.now(),
          authorized,
        );
        this.repository.sendModelAttempt(attemptId, claim.claimToken, Date.now(), authorized);
        ordinal += 1;
        pendingAttemptId = attemptId;
      },
      settle: (result) => {
        if (pendingAttemptId === null) throw new Error('EVOLUTION_COGNITION_ATTEMPT_NOT_SENT');
        this.repository.settleModelAttempt({ attemptId: pendingAttemptId, ...result, nowMs: Date.now() });
        pendingAttemptId = null;
      },
    };
    let resultJson: string | null = null;
    let reasonCode: string | null = null;
    let modelFailureCode: string | null = null;
    try {
      const preview = await this.cognition.previewInterpretation({
        operationId: step.originalOperationId,
        ...(routeProfile === null ? {} : { profileRef: routeProfile }),
        roundNo: step.roundNo,
        maxRetryRounds,
        guidanceText,
        signal,
        deadlineMs: step.validUntilMs,
        canSend: authorized,
        attempt,
      });
      if (preview.state === 'RETRYABLE') {
        if (
          !this.repository.continueCognitionPreviewRound({
            workId: claim.workId,
            claimToken: claim.claimToken,
            evaluationId: step.evaluationId,
            ordinal: step.ordinal,
            arm,
            roundNo: step.roundNo,
            nextDueAtMs: preview.nextDueAtMs,
            nowMs: Date.now(),
          })
        )
          throw new Error('EVOLUTION_COGNITION_CLAIM_STALE');
        return;
      }
      if (preview.state === 'INPUT_UNAVAILABLE' && preview.reason === 'MODEL_PERMISSION_UNAVAILABLE') {
        if (!this.repository.deferModelStep(claim.workId, claim.claimToken, 'PERMISSION_REQUIRED', Date.now()))
          throw new Error('EVOLUTION_COGNITION_CLAIM_STALE');
        return;
      }
      if (preview.state === 'INPUT_UNAVAILABLE') reasonCode = preview.reason;
      else {
        const body = JSON.stringify({
          content: JSON.stringify(preview.result.batch),
          successfulRound: step.roundNo,
          roundHttpAttempts: preview.result.httpAttempts,
          roundRepairsUsed: preview.result.repairsUsed,
        });
        if (Buffer.byteLength(body, 'utf8') > 32_768) modelFailureCode = 'MODEL_RESULT_TOO_LARGE';
        else resultJson = body;
      }
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof CognitionModelPermanentFailure && error.code === 'POLICY_INVALIDATED' && ordinal === 0 && modelGrant() === null) {
        if (!this.repository.deferModelStep(claim.workId, claim.claimToken, 'PERMISSION_REQUIRED', Date.now()))
          throw new Error('EVOLUTION_COGNITION_CLAIM_STALE');
        return;
      }
      if (error instanceof CognitionModelPermanentFailure || error instanceof CognitionModelTransientFailure || error instanceof CognitionModelCallAborted) {
        if (error.code === 'POLICY_INVALIDATED') reasonCode = error.code;
        else modelFailureCode = error.code;
      } else throw error;
    }
    if (signal.aborted || !this.validEvaluationDependencies(step.evaluationId)) throw new Error('EVOLUTION_COGNITION_INPUT_INVALIDATED');
    if (modelFailureCode !== null) {
      resultJson = JSON.stringify({ content: JSON.stringify({ failureCode: modelFailureCode }), failureCode: modelFailureCode });
    }
    if (
      !this.repository.saveCognitionPreview({
        workId: claim.workId,
        claimToken: claim.claimToken,
        evaluationId: step.evaluationId,
        ordinal: step.ordinal,
        arm,
        resultJson,
        reasonCode,
        nowMs: Date.now(),
      })
    )
      throw new Error('EVOLUTION_COGNITION_CLAIM_STALE');
  }
}
