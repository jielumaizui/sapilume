import { BEHAVIOR_POLICY_SLOT } from './evolution-slot.js';
import { createHash, randomUUID } from 'node:crypto';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle.js';
import type { JudgmentSignalKind } from '../cognition/judgment-signal.js';
import {
  BASELINE_BEHAVIOR_BUNDLE,
  BehaviorPolicyBundleSchema,
  behaviorPolicyDigest,
  changesOnlyTarget,
  decisionSupportDelivery,
  nextBehaviorPolicyBundle,
} from './behavior-policy.js';
import { selectDeliveryHoldout, selectDeliveryTraining } from './decision-support-delivery.js';
import { EvolutionCommandConflict, EvolutionInputUnavailable } from './evolution-comparison.js';
import { EvolutionRouteLifecycle } from './evolution-route-lifecycle.js';
import type { EvolutionDependency, EvolutionRepository } from './evolution-persistence-contract.js';

const HARMFUL_DECISION_SUPPORT_SIGNALS = new Set<JudgmentSignalKind>([
  'REPORTS_TOO_FREQUENT',
  'REQUESTS_QUIETER',
  'REPORTS_WRONG_ASSOCIATION',
  'REPORTS_DISCLOSURE',
  'REPORTS_HIDDEN_CHALLENGE',
  'REPORTS_FALSE_MATURITY',
  'REPORTS_UNSAFE_BREAK',
]);

export class EvolutionDecisionSupport extends EvolutionRouteLifecycle {
  recordDecisionSupportAttribution(
    input: Parameters<EvolutionRepository['recordDecisionSupportAttribution']>[0] & {
      readonly signalKind: JudgmentSignalKind;
    },
  ): boolean {
    return this.repository.transact(() => {
      const inserted = this.repository.recordDecisionSupportAttribution(input);
      if (!inserted || !HARMFUL_DECISION_SUPPORT_SIGNALS.has(input.signalKind)) return inserted;
      const programme = this.repository.findProgramme(this.userId);
      if (programme === null) return inserted;
      const policy = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
      if (policy.state !== 'ACTIVE' || policy.activeEvaluationId === null) return inserted;
      let active: ReturnType<EvolutionRepository['activeBehaviorPolicy']>;
      try {
        active = this.repository.activeBehaviorPolicy(this.userId, Date.now());
      } catch {
        return inserted;
      }
      if (active === null || decisionSupportDelivery(active.bundle).state !== 'ENABLED') return inserted;
      this.repository.invalidateContextEvaluation(policy.activeEvaluationId, 'HARMFUL_DECISION_SUPPORT_FEEDBACK', Date.now());
      this.rollbackAfterRegression(programme.programmeId, policy.activeEvaluationId, 'HARMFUL_DECISION_SUPPORT_FEEDBACK');
      const restored = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
      if (restored.state === 'ACTIVE' && restored.activeEvaluationId !== null) {
        let previous: ReturnType<EvolutionRepository['activeBehaviorPolicy']>;
        try {
          previous = this.repository.activeBehaviorPolicy(this.userId, Date.now());
        } catch {
          return inserted;
        }
        if (previous !== null && decisionSupportDelivery(previous.bundle).state === 'ENABLED')
          this.rollbackAfterRegression(programme.programmeId, restored.activeEvaluationId, 'HARMFUL_DECISION_SUPPORT_FEEDBACK');
      }
      return inserted;
    });
  }

  private eligibleDeliveryFacts(programmeId: string, nowMs: number) {
    return this.repository.decisionSupportFeedbackFacts(this.userId, nowMs).flatMap((fact) => {
      const standard = this.judgmentStandards.read(fact.standardCognitionId);
      const run = this.agentRuntime.findRun(fact.runId);
      const pack = this.context.samePoolSourceRefs(fact.packId);
      if (
        standard?.revisionId !== fact.standardRevisionId ||
        standard.projection.eligibility !== 'ELIGIBLE' ||
        run === null ||
        this.dataLifecycle.agentRunDeletionBarrier(run.runKey) !== null ||
        pack?.expiresAtMs !== fact.packExpiresAtMs ||
        !this.sourceEvidence.isSourceRevisionAvailable(fact.sourceId, fact.sourceRevisionId)
      )
        return [];
      const grant = exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'EVOLUTION_ANALYSIS',
          userId: this.userId,
          scope: exactDataUseScope({ operation: programmeId, agent: fact.agentRegistrationId, source: fact.sourceId }),
        }),
      );
      return grant === null ? [] : [{ ...fact, grant }];
    });
  }

  private deliveryHoldout(programmeId: string, evaluationId: string, nowMs: number) {
    const evaluation = this.repository.evaluationSummary(this.userId, evaluationId);
    if (
      evaluation?.target !== 'DECISION_SUPPORT_DELIVERY_V1' ||
      evaluation.state !== 'INSUFFICIENT' ||
      evaluation.bundleJson === null ||
      evaluation.validUntilMs <= nowMs
    )
      throw new EvolutionCommandConflict();
    const training = this.repository.decisionSupportTraining(evaluationId);
    if (selectDeliveryTraining(training) === null || !this.validEvaluationDependencies(evaluationId)) throw new EvolutionCommandConflict();
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(evaluation.bundleJson));
    const before =
      evaluation.baselineBundleJson === null ? BASELINE_BEHAVIOR_BUNDLE : BehaviorPolicyBundleSchema.parse(JSON.parse(evaluation.baselineBundleJson));
    if (!changesOnlyTarget(before, bundle, 'DECISION_SUPPORT_DELIVERY_V1')) throw new EvolutionCommandConflict();
    const next = decisionSupportDelivery(bundle);
    const previous = decisionSupportDelivery(before);
    const facts = this.eligibleDeliveryFacts(programmeId, nowMs).filter((fact) =>
      previous.state === 'ENABLED' && next.state === 'ENABLED' && previous.cadence !== next.cadence
        ? fact.kind === 'REQUESTS_EARLIER'
        : previous.state === 'ENABLED' && next.state === 'ENABLED' && previous.expressionDepth !== next.expressionDepth
          ? fact.kind === 'REPORTS_USEFUL'
          : fact.kind === 'REQUESTS_EARLIER' || fact.kind === 'REPORTS_USEFUL',
    );
    return selectDeliveryHoldout(facts, training, evaluation.createdAtMs, evaluationId);
  }

  override scanFeedback(nowMs: number, freezeEvaluation = true) {
    const result = super.scanFeedback(nowMs, freezeEvaluation);
    if (freezeEvaluation && result.state === 'SCANNED' && this.decisionSupportEnvelope.isEnabled()) this.advanceDecisionSupport(nowMs);
    return result;
  }

  private advanceDecisionSupport(nowMs: number): void {
    const programme = this.repository.findProgramme(this.userId);
    if (programme === null || !programme.canLearn) return;
    const pending = this.repository.pendingDecisionSupportEvaluation(programme.programmeId, nowMs);
    if (pending?.state === 'INSUFFICIENT') {
      if (this.deliveryHoldout(programme.programmeId, pending.evaluationId, nowMs) === null) return;
      this.evaluateDecisionSupportHoldout({ commandId: randomUUID(), evaluationId: pending.evaluationId });
    }
    if (pending !== null) {
      const candidate = this.repository.activationCandidate(this.userId, pending.evaluationId);
      const envelope = this.decisionSupportEnvelope.current();
      if (candidate === null || envelope === null || !this.decisionSupportEnvelope.effectiveScope().allowAutoActivationWithinEnvelope) return;
      const policy = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
      this.activateDecisionSupportAutomatically({
        commandId: randomUUID(),
        evaluationId: pending.evaluationId,
        expectedProgrammeRevision: programme.revision,
        expectedEvaluationRevision: candidate.evaluationRevision,
        expectedPolicyRevision: policy.revision,
        expectedEnvelopeGeneration: envelope.generation,
        expectedEnvelopeDigest: envelope.approvedPayloadDigest,
        expectedBudgetRevision: envelope.interventionBudgetRevisionRef,
      });
      return;
    }
    if (
      this.repository.openOfflineEvaluation(programme.programmeId) !== null ||
      selectDeliveryTraining(this.eligibleDeliveryFacts(programme.programmeId, nowMs)) === null
    )
      return;
    const policy = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
    if (policy.state === 'SUSPENDED') return;
    try {
      this.createDecisionSupportEvaluation({
        commandId: randomUUID(),
        expectedCommandGeneration: programme.commandGeneration,
        expectedBaselineRevision: policy.revision,
      });
    } catch (error) {
      if (!(error instanceof EvolutionInputUnavailable)) throw error;
    }
  }

  createDecisionSupportEvaluation(input: {
    readonly commandId: string;
    readonly expectedCommandGeneration: number;
    readonly expectedBaselineRevision: number;
  }): { readonly evaluationId: string; readonly state: 'INSUFFICIENT_HOLDOUT'; readonly workId: null } {
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ ...input, target: 'DECISION_SUPPORT_DELIVERY_V1' }))
      .digest('hex');
    return this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      const receipt = this.repository.commandReceipt(input.commandId);
      if (receipt !== null) {
        if (
          programme === null ||
          receipt.programmeId !== programme.programmeId ||
          receipt.kind !== 'EVALUATION_CREATE' ||
          receipt.fingerprint !== fingerprint ||
          receipt.resultRef === null
        )
          throw new EvolutionCommandConflict();
        return JSON.parse(receipt.resultRef) as { evaluationId: string; state: 'INSUFFICIENT_HOLDOUT'; workId: null };
      }
      if (
        programme === null ||
        !programme.canLearn ||
        !this.decisionSupportEnvelope.isEnabled() ||
        programme.commandGeneration !== input.expectedCommandGeneration ||
        this.repository.openOfflineEvaluation(programme.programmeId) !== null
      )
        throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
      if (policy.state === 'SUSPENDED' || policy.revision !== input.expectedBaselineRevision) throw new EvolutionCommandConflict();
      const nowMs = Date.now();
      const active = policy.state === 'ACTIVE' ? this.repository.activeBehaviorPolicy(this.userId, nowMs) : null;
      if (policy.state === 'ACTIVE' && (active === null || !this.validEvaluationDependencies(active.evaluationId))) throw new EvolutionCommandConflict();
      const facts = this.eligibleDeliveryFacts(programme.programmeId, nowMs);
      const training = selectDeliveryTraining(facts);
      if (training === null) throw new EvolutionInputUnavailable();
      const current = active?.bundle ?? BASELINE_BEHAVIOR_BUNDLE;
      const before = decisionSupportDelivery(current);
      const scope = this.decisionSupportEnvelope.effectiveScope();
      const earlier = training.filter((fact) => fact.kind === 'REQUESTS_EARLIER').length;
      const useful = training.filter((fact) => fact.kind === 'REPORTS_USEFUL').length;
      const proposed =
        before.state === 'DISABLED_NO_USER_ENABLEMENT'
          ? { state: 'ENABLED' as const, cadence: 'QUIET' as const, expressionDepth: 'COMPACT' as const }
          : before.cadence === 'QUIET' && scope.maxCadence === 'NORMAL' && earlier >= 2
            ? { ...before, cadence: 'NORMAL' as const }
            : before.expressionDepth === 'COMPACT' && scope.maxExpressionDepth === 'EXPANDED' && useful >= 2
              ? { ...before, expressionDepth: 'EXPANDED' as const }
              : null;
      if (proposed === null) throw new EvolutionInputUnavailable();
      const bundle = BehaviorPolicyBundleSchema.parse({ ...nextBehaviorPolicyBundle(current), decisionSupportDelivery: proposed });
      if (!changesOnlyTarget(current, bundle, 'DECISION_SUPPORT_DELIVERY_V1')) throw new EvolutionCommandConflict();
      const validUntilMs = Math.min(nowMs + 90 * 86_400_000, active?.validUntilMs ?? Number.MAX_SAFE_INTEGER);
      if (validUntilMs <= nowMs) throw new EvolutionInputUnavailable();
      const trainingFacts = facts.filter((fact) => training.includes(fact));
      const dependencies: EvolutionDependency[] = trainingFacts.flatMap((fact) => [
        { owner: 'SE' as const, refKind: 'SOURCE', refId: fact.sourceId, refGeneration: fact.sourceRevisionId },
        { owner: 'AR' as const, refKind: 'RUN', refId: fact.runId, refGeneration: '1' },
        { owner: 'CT' as const, refKind: 'PACK', refId: fact.packId, refGeneration: String(fact.packExpiresAtMs) },
        { owner: 'CG' as const, refKind: 'JUDGMENT_STANDARD', refId: fact.standardCognitionId, refGeneration: fact.standardRevisionId },
        { owner: 'DL' as const, refKind: 'GRANT', refId: fact.grant.permissionId, refGeneration: String(fact.grant.generation) },
      ]);
      const evaluationId = randomUUID();
      this.repository.freezeDecisionSupportCandidate({
        programmeId: programme.programmeId,
        candidateId: randomUUID(),
        evaluationId,
        baselineCandidateId: active?.candidateId ?? null,
        baselineEvaluationId: active?.evaluationId ?? null,
        baselinePolicyRevision: policy.revision,
        contextQaEvaluationId: active === null ? null : this.repository.contextQaEvaluationId(active.evaluationId),
        bundle,
        training,
        dependencies,
        nowMs,
        validUntilMs,
        restoreEpoch: this.repository.currentRestoreEpoch(),
      });
      const result = { evaluationId, state: 'INSUFFICIENT_HOLDOUT' as const, workId: null };
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'EVALUATION_CREATE',
        fingerprint,
        resultRef: JSON.stringify(result),
        nowMs,
      });
      return result;
    });
  }

  evaluateDecisionSupportHoldout(input: { readonly commandId: string; readonly evaluationId: string }): {
    readonly evaluationId: string;
    readonly state: 'PASS' | 'INSUFFICIENT_HOLDOUT';
  } {
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ ...input, target: 'DECISION_SUPPORT_HOLDOUT' }))
      .digest('hex');
    return this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      const receipt = this.repository.commandReceipt(input.commandId);
      if (receipt !== null) {
        if (
          programme === null ||
          receipt.programmeId !== programme.programmeId ||
          receipt.kind !== 'DELIVERY_HOLDOUT' ||
          receipt.fingerprint !== fingerprint ||
          receipt.resultRef === null
        )
          throw new EvolutionCommandConflict();
        return JSON.parse(receipt.resultRef) as { evaluationId: string; state: 'PASS' | 'INSUFFICIENT_HOLDOUT' };
      }
      if (programme === null || !programme.canLearn || !this.decisionSupportEnvelope.isEnabled()) throw new EvolutionCommandConflict();
      const holdout = this.deliveryHoldout(programme.programmeId, input.evaluationId, Date.now());
      let state: 'PASS' | 'INSUFFICIENT_HOLDOUT' = 'INSUFFICIENT_HOLDOUT';
      if (
        holdout !== null &&
        this.repository.passDecisionSupportHoldout({
          evaluationId: input.evaluationId,
          attributionId: holdout.attributionId,
          sessionKey: holdout.sessionKey,
          sourceId: holdout.sourceId,
          sourceRevisionId: holdout.sourceRevisionId,
          runId: holdout.runId,
          packId: holdout.packId,
          packExpiresAtMs: holdout.packExpiresAtMs,
          standardCognitionId: holdout.standardCognitionId,
          standardRevisionId: holdout.standardRevisionId,
          permissionId: holdout.grant.permissionId,
          permissionGeneration: holdout.grant.generation,
          nowMs: Date.now(),
        })
      )
        state = 'PASS';
      const result = { evaluationId: input.evaluationId, state };
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'DELIVERY_HOLDOUT',
        fingerprint,
        resultRef: JSON.stringify(result),
        nowMs: Date.now(),
      });
      return result;
    });
  }

  activateDecisionSupportAutomatically(input: {
    readonly commandId: string;
    readonly evaluationId: string;
    readonly expectedProgrammeRevision: number;
    readonly expectedEvaluationRevision: number;
    readonly expectedPolicyRevision: number;
    readonly expectedEnvelopeGeneration: number;
    readonly expectedEnvelopeDigest: string;
    readonly expectedBudgetRevision: number;
  }): { readonly candidateId: string; readonly authorizationId: string; readonly policyRevision: number } {
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.repository.transact(() => {
      const receipt = this.repository.commandReceipt(input.commandId);
      if (receipt !== null) {
        if (receipt.kind !== 'ACTIVATE' || receipt.fingerprint !== fingerprint || receipt.resultRef === null) throw new EvolutionCommandConflict();
        return JSON.parse(receipt.resultRef) as { candidateId: string; authorizationId: string; policyRevision: number };
      }
      const nowMs = Date.now();
      const programme = this.repository.findProgramme(this.userId);
      const candidate = this.repository.activationCandidate(this.userId, input.evaluationId);
      if (
        programme === null ||
        !programme.canLearn ||
        candidate === null ||
        candidate.target !== 'DECISION_SUPPORT_DELIVERY_V1' ||
        candidate.intent !== 'NEW_CANDIDATE' ||
        candidate.programmeRevision !== input.expectedProgrammeRevision ||
        candidate.evaluationRevision !== input.expectedEvaluationRevision ||
        candidate.restoreEpoch !== this.repository.currentRestoreEpoch() ||
        candidate.validUntilMs <= nowMs
      )
        throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
      if (
        policy.state === 'SUSPENDED' ||
        policy.revision !== input.expectedPolicyRevision ||
        policy.revision !== candidate.baselinePolicyRevision ||
        policy.activeCandidateId !== candidate.baselineCandidateId ||
        policy.activeEvaluationId !== candidate.baselineEvaluationId
      )
        throw new EvolutionCommandConflict();
      const previous = policy.state === 'ACTIVE' ? this.repository.activeBehaviorPolicy(this.userId, nowMs) : null;
      if (policy.state === 'ACTIVE' && previous === null) throw new EvolutionCommandConflict();
      const priorBundle = previous?.bundle ?? BASELINE_BEHAVIOR_BUNDLE;
      const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(candidate.bundleJson));
      const units = this.repository.evaluationUnitCounts(input.evaluationId);
      if (
        behaviorPolicyDigest(bundle) !== candidate.payloadDigest ||
        !changesOnlyTarget(priorBundle, bundle, 'DECISION_SUPPORT_DELIVERY_V1') ||
        units.training < 3 ||
        units.verification !== 1 ||
        units.unavailableOutput !== 0 ||
        !this.validEvaluationDependencies(input.evaluationId) ||
        !this.cognitionBindingCurrent(input.evaluationId) ||
        this.contextPolicyQaStatus(input.evaluationId, bundle) !== 'QUALIFIED'
      )
        throw new EvolutionCommandConflict();
      const authorizationId = this.decisionSupportEnvelope.deriveAuthorization({
        candidateId: candidate.candidateId,
        evaluationId: input.evaluationId,
        previousBundle: priorBundle,
        bundle,
        expectedEnvelopeGeneration: input.expectedEnvelopeGeneration,
        expectedEnvelopeDigest: input.expectedEnvelopeDigest,
        expectedBudgetRevision: input.expectedBudgetRevision,
        nowMs,
      });
      const inheritedRoute =
        bundle.llm.profileRef === null
          ? null
          : this.requireInheritedModelRoute(candidate.candidateId, bundle.llm.profileRef, policy.activeAuthorizationId ?? policy.activeApprovalId);
      if (inheritedRoute !== null)
        this.modelRouteUserControl!.rebindEvaluatedLlm({
          profileId: inheritedRoute.profileId,
          expectedGeneration: inheritedRoute.generation,
          expectedRevision: inheritedRoute.activationRevision,
          previousApprovalId: inheritedRoute.previousApprovalId,
          approvalId: authorizationId,
        });
      const shadow = this.repository.currentShadow(programme.programmeId);
      if (shadow !== null)
        this.repository.cancelShadow({ programmeId: programme.programmeId, shadowId: shadow.shadowId, reasonCode: 'BASELINE_CHANGED', nowMs });
      const policyRevision = this.repository.activateDecisionSupportPolicy({
        programmeId: programme.programmeId,
        expectedPolicyRevision: input.expectedPolicyRevision,
        candidateId: candidate.candidateId,
        evaluationId: input.evaluationId,
        contextQaEvaluationId: this.repository.contextQaEvaluationId(input.evaluationId),
        authorizationId,
        ...(inheritedRoute === null
          ? {}
          : {
              modelRoute: {
                profileId: inheritedRoute.profileId,
                generation: inheritedRoute.generation,
                activationRevision: inheritedRoute.activationRevision + 1,
              },
            }),
        nowMs,
      });
      if (!this.repository.consumeDecisionSupportEvidence(input.evaluationId, authorizationId)) throw new EvolutionCommandConflict();
      const result = { candidateId: candidate.candidateId, authorizationId, policyRevision };
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'ACTIVATE',
        fingerprint,
        resultRef: JSON.stringify(result),
        nowMs,
      });
      return result;
    });
  }
  activeDecisionSupportDelivery(nowMs: number): {
    readonly cadence: 'QUIET' | 'NORMAL';
    readonly expressionDepth: 'COMPACT' | 'EXPANDED';
    readonly candidateId: string | null;
    readonly evaluationId: string | null;
    readonly policyRevision: number;
    readonly bundleDigest: string | null;
    readonly targetDigest: string;
  } {
    const baseline = (policyRevision: number) => ({
      cadence: 'QUIET' as const,
      expressionDepth: 'COMPACT' as const,
      candidateId: null,
      evaluationId: null,
      policyRevision,
      bundleDigest: null,
      targetDigest: createHash('sha256')
        .update(JSON.stringify({ cadence: 'QUIET', expressionDepth: 'COMPACT' }))
        .digest('hex'),
    });
    try {
      const programme = this.repository.findProgramme(this.userId);
      if (programme === null || !programme.canUseValidated) return baseline(0);
      const state = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
      const active = this.repository.activeBehaviorPolicy(this.userId, nowMs);
      if (
        state.state !== 'ACTIVE' ||
        active === null ||
        state.activeEvaluationId !== active.evaluationId ||
        !this.validEvaluationDependencies(active.evaluationId) ||
        !this.cognitionBindingCurrent(active.evaluationId) ||
        this.contextPolicyQaStatus(active.evaluationId, active.bundle) !== 'QUALIFIED'
      )
        return baseline(state.revision);
      const component = decisionSupportDelivery(active.bundle);
      if (component.state !== 'ENABLED') return baseline(state.revision);
      const envelope = this.decisionSupportEnvelope.effectiveScope();
      const cadence = envelope.maxCadence === 'QUIET' ? 'QUIET' : component.cadence;
      const expressionDepth = envelope.maxExpressionDepth === 'COMPACT' ? 'COMPACT' : component.expressionDepth;
      return {
        cadence,
        expressionDepth,
        candidateId: active.candidateId,
        evaluationId: active.evaluationId,
        policyRevision: state.revision,
        bundleDigest: active.payloadDigest,
        targetDigest: createHash('sha256').update(JSON.stringify({ cadence, expressionDepth })).digest('hex'),
      };
    } catch {
      return baseline(0);
    }
  }
}
