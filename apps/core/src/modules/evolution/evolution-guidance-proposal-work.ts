import { randomUUID } from 'node:crypto';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { ModelAttemptObserver } from '../cognition/cognition-model-port.js';
import { CognitionModelPermanentFailure, CognitionModelTransientFailure } from '../cognition/cognition-model-port.js';
import { exactDataUseScope, exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle-contract.js';
import { modelInputPermissionsCurrent } from '../data-lifecycle/model-input-permission.js';
import { EvolutionPolicyRollback } from './evolution-policy-rollback.js';

export class EvolutionGuidanceProposalWork extends EvolutionPolicyRollback {
  protected async executeGuidanceProposal(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const step = this.repository.guidanceProposalStep(claim.workId, claim.claimToken, Date.now());
    if (step === null) throw new Error('EVOLUTION_PROPOSAL_CLAIM_STALE');
    if (!this.validEvaluationDependencies(step.evaluationId)) throw new Error('EVOLUTION_PROPOSAL_INPUT_INVALIDATED');
    const frozen = this.repository.trainingGuidanceUnits(step.evaluationId);
    if (frozen.length < 3 || frozen.length > 8 || new Set(frozen.map((unit) => unit.groupId)).size < 2) throw new Error('EVOLUTION_PROPOSAL_TRAINING_INVALID');
    const model = await this.guidanceModelResolver?.([...new Set(frozen.map((unit) => unit.sourceId))]);
    if (model === undefined || model === null) {
      if (!this.repository.deferModelStep(claim.workId, claim.claimToken, 'PERMISSION_REQUIRED', Date.now())) throw new Error('EVOLUTION_PROPOSAL_CLAIM_STALE');
      return;
    }
    const budget = this.repository.modelCallBudget(claim.workId, claim.claimToken, 3, Date.now());
    if (budget === 'WAIT_NEXT_DAY' || budget === 'BUDGET_CONFIGURATION_REQUIRED') {
      if (!this.repository.deferModelStep(claim.workId, claim.claimToken, budget, Date.now())) throw new Error('EVOLUTION_PROPOSAL_CLAIM_STALE');
      return;
    }
    if (budget !== 'READY') throw new Error('EVOLUTION_PROPOSAL_CLAIM_STALE');
    const units = frozen.map((unit) => ({
      signalId: unit.signalId,
      groupId: unit.groupId,
      correctionText: this.sourceEvidence.readEvolutionCorrection(unit.commandId),
    }));
    if (units.some((unit) => unit.correctionText === null)) throw new Error('EVOLUTION_PROPOSAL_SOURCE_UNAVAILABLE');
    const training = units.map((unit) => ({ ...unit, correctionText: unit.correctionText! }));
    const budgetRevision = this.repository.currentModelBudgetRevision();
    const authorized = (): boolean => {
      if (!model.stillCurrent() || !this.validEvaluationDependencies(step.evaluationId)) return false;
      if (this.repository.guidanceProposalStep(claim.workId, claim.claimToken, Date.now()) === null) return false;
      const grant = exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'MODEL_PROCESSING',
          userId: this.userId,
          scope:
            model.inputPermissions?.[0]?.permissionScope ??
            exactDataUseScope({
              processingLocation: 'REMOTE',
              provider: model.profileId,
              profileGeneration: model.profileGeneration,
              modelRole: 'LLM',
              modelPurpose: 'EVOLUTION_PROPOSAL',
              destinationFingerprint: model.destinationFingerprint,
            }),
        }),
      );
      return (
        grant?.permissionId === model.permissionId &&
        grant.generation === model.permissionGeneration &&
        (model.inputPermissions === undefined || modelInputPermissionsCurrent(this.dataLifecycle, this.userId, model.inputPermissions))
      );
    };
    let ordinal = 0;
    let pendingAttemptId: string | null = null;
    const attempt: ModelAttemptObserver = {
      beforeSend: (reservation) => {
        if (pendingAttemptId !== null || ordinal >= 3) throw new Error('EVOLUTION_PROPOSAL_ATTEMPT_INVALID');
        const attemptId = randomUUID();
        this.repository.reserveModelAttempt(
          {
            attemptId,
            workId: claim.workId,
            claimToken: claim.claimToken,
            unitKey: 'proposal',
            arm: 'PROPOSAL',
            ownerKind: 'EV_WORK' as const,
            callKind: 'GUIDANCE_PROPOSAL',
            roundNo: 1,
            ordinal: ordinal + 1,
            profileId: model.profileId,
            profileGeneration: model.profileGeneration,
            permissionId: model.permissionId,
            permissionGeneration: model.permissionGeneration,
            ...(model.inputPermissions === undefined ? {} : { inputPermissions: model.inputPermissions }),
            destinationFingerprint: model.destinationFingerprint,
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
        if (pendingAttemptId === null) throw new Error('EVOLUTION_PROPOSAL_ATTEMPT_NOT_SENT');
        this.repository.settleModelAttempt({ attemptId: pendingAttemptId, ...result, nowMs: Date.now() });
        pendingAttemptId = null;
      },
    };
    let output: Awaited<ReturnType<typeof model.adapter.propose>>;
    try {
      output = await model.adapter.propose(training, {
        signal,
        deadlineMs: Math.min(Date.now() + model.timeoutMs, step.validUntilMs),
        attempt,
      });
    } catch (error) {
      if (!signal.aborted && (error instanceof CognitionModelPermanentFailure || error instanceof CognitionModelTransientFailure)) {
        if (
          this.repository.finishGuidanceProposal({
            workId: claim.workId,
            claimToken: claim.claimToken,
            evaluationId: step.evaluationId,
            state: 'INSUFFICIENT',
            reasonCode: error.code,
            nowMs: Date.now(),
          })
        )
          return;
      }
      throw error;
    }
    if (signal.aborted || !authorized()) throw new Error('EVOLUTION_PROPOSAL_INVALIDATED');
    const bundle = {
      ...step.baselineBundle,
      cognition: { ...step.baselineBundle.cognition, guidanceText: output.proposal.guidanceText },
    };
    if (bundle.cognition.guidanceText === step.baselineBundle.cognition.guidanceText) {
      if (
        !this.repository.finishGuidanceProposal({
          workId: claim.workId,
          claimToken: claim.claimToken,
          evaluationId: step.evaluationId,
          state: 'NO_CANDIDATE',
          reasonCode: 'GUIDANCE_UNCHANGED',
          nowMs: Date.now(),
        })
      )
        throw new Error('EVOLUTION_PROPOSAL_CLAIM_STALE');
      return;
    }
    if (
      !this.repository.settleGuidanceProposal({
        workId: claim.workId,
        claimToken: claim.claimToken,
        evaluationId: step.evaluationId,
        programmeId: step.programmeId,
        candidateId: randomUUID(),
        parentCandidateId: step.baselineCandidateId,
        bundle,
        prediction: output.proposal.prediction,
        risk: output.proposal.risk,
        rationale: output.proposal.rationale,
        issueFamily: output.proposal.issueFamily,
        signalIds: output.proposal.signalIds,
        profileId: model.profileId,
        profileGeneration: model.profileGeneration,
        destinationFingerprint: model.destinationFingerprint,
        nowMs: Date.now(),
      })
    )
      throw new Error('EVOLUTION_PROPOSAL_CLAIM_STALE');
  }
}
