import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import type { ModelAttemptObserver, ModelAttemptProfileIdentity } from '../cognition/cognition-model-port.js';
import type { ContextCandidateSelection, ContextEvaluationInputRef, PreRerankCandidateSelection } from '../context/context-contract.js';
import { evidenceAnswerRetrievalMode } from '../context/evidence-answer-contract.js';
import { exactDataUseScope, exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle-contract.js';
import { modelInputPermissionsCurrent } from '../data-lifecycle/model-input-permission.js';
import { BASELINE_BEHAVIOR_BUNDLE, BehaviorPolicyBundleSchema, contextQaDigest } from './behavior-policy.js';
import { assessContextExecution } from './context-evaluation-gate.js';
import { EvolutionGuidanceEvaluationWork } from './evolution-guidance-evaluation-work.js';
import type { EvolutionDependency, EvolutionRepository } from './evolution-persistence-contract.js';

const QualificationProgressSchema = z.object({
  attemptOrdinalOffset: z.number().int().nonnegative().default(0),
  bindingDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  modelIdentityKind: z.enum(['IMMUTABLE_REVISION', 'MUTABLE_ALIAS']),
  mode: z.custom<ReturnType<typeof evidenceAnswerRetrievalMode>>((value) => typeof value === 'string' && /^L[01]V[01]N[01]R[01]$/u.test(value)),
  policyPayloadDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  nextCaseIndex: z.number().int().nonnegative(),
  providerFingerprint: z.string().nullable(),
  remainingExecutionBudgetMs: z.number().int().nonnegative(),
});

export class EvolutionModelWork extends EvolutionGuidanceEvaluationWork implements OwnerWorkParticipant {
  readonly participantId = 'evolution-context-model';
  readonly participantName = 'EVOLUTION_MODEL';
  readonly lane = 'MODEL' as const;

  recoverExpiredClaims(nowMs: number): number {
    return this.repository.recoverExpiredEvaluationClaims(nowMs);
  }

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    if (limit < 1) return [];
    const claimToken = randomUUID();
    const leaseUntilMs = nowMs + 30_000;
    const workId = this.repository.claimDueModelEvaluation(nowMs, claimToken, leaseUntilMs);
    return workId === null ? [] : [{ ownerId: this.participantId, workId, claimToken, leaseUntilMs, deadlineMs: leaseUntilMs }];
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return claim.ownerId === this.participantId && this.repository.renewEvaluationClaim(claim.workId, claim.claimToken, leaseUntilMs);
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    if (claim.ownerId !== this.participantId || signal.aborted) throw new Error('EVOLUTION_MODEL_CLAIM_INVALID');
    if (claim.workId.startsWith('proposal:')) {
      await this.executeGuidanceProposal(claim, signal);
      return;
    }
    const cognitionStep = this.repository.cognitionEvaluationStep(claim.workId, claim.claimToken, Date.now());
    if (cognitionStep !== null) {
      await this.executeCognitionPreview(claim, cognitionStep, signal);
      return;
    }
    const step = this.repository.modelEvaluationStep(claim.workId, claim.claimToken, Date.now());
    if (step === null) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
    if (step.nextStep === 'RERANK_BASELINE' || step.nextStep === 'RERANK_CANDIDATE') {
      await this.executeRerank(claim, step, signal);
      return;
    }
    if (step.nextStep === 'QA_BASELINE' || step.nextStep === 'QA_CANDIDATE') {
      await this.executePreview(claim, step, signal);
      return;
    }
    if (step.nextStep === 'QUALIFY_CANDIDATE') {
      await this.executeQualification(claim, step, signal);
      return;
    }
    if (step.nextStep === 'SETTLE') {
      if (step.mode === 'SHADOW') {
        if (!this.repository.finishShadowBatch(claim.workId, claim.claimToken, Date.now())) throw new Error('EVOLUTION_SHADOW_CLAIM_STALE');
        this.repository.settleDueShadows(step.programmeId, Date.now());
      } else this.settleEvaluation(claim, step);
      return;
    }
    if (step.nextStep !== 'SELECT') throw new Error('EVOLUTION_MODEL_STEP_INVALID');
    const unit = this.repository.contextEvaluationUnits(step.evaluationId).find((candidate) => candidate.ordinal === step.ordinal);
    if (unit === undefined) throw new Error('EVOLUTION_MODEL_UNIT_MISSING');
    const input = this.contextUnitInput(unit, step.programmeId);
    if (input.state !== 'READY') {
      if (
        !this.repository.skipModelUnit({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          reasonCode: input.reason,
          nowMs: Date.now(),
        })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const source = this.context.evaluationInputRef(input.inputRef);
    if (source === null) {
      if (
        !this.repository.skipModelUnit({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          reasonCode: 'EXACT_SOURCE_UNAVAILABLE',
          nowMs: Date.now(),
        })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const baselineFact = JSON.parse(step.baselineJson) as {
      budgetPercent: 100 | 75 | 50;
      contextPolicy?: typeof BASELINE_BEHAVIOR_BUNDLE.context;
    };
    const baseline = baselineFact.contextPolicy ?? { ...BASELINE_BEHAVIOR_BUNDLE.context, optionalBudgetPercent: baselineFact.budgetPercent };
    const candidate = BehaviorPolicyBundleSchema.parse(JSON.parse(step.candidateBundleJson)).context;
    const needsVector = baseline.route !== 'LEXICAL_ONLY' || candidate.route !== 'LEXICAL_ONLY';
    const budget = needsVector ? this.repository.modelCallBudget(claim.workId, claim.claimToken, 1, Date.now()) : 'READY';
    if (budget === 'WAIT_NEXT_DAY' || budget === 'BUDGET_CONFIGURATION_REQUIRED') {
      if (!this.repository.deferModelStep(claim.workId, claim.claimToken, budget, Date.now())) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    if (budget !== 'READY') throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
    const attempt = this.attemptFor(claim, step, unit.unitId, input.inputRef, source, 'SHARED', 'QUERY_EMBEDDING');
    const executionBudgetMs = Math.min(1500, this.configurationCatalog.effectiveContextHardTimeoutMs());
    const startedAt = performance.now();
    const cut = await this.context.prepareEvaluationCut({
      inputRef: input.inputRef,
      baseline,
      candidate,
      deadlineMs: startedAt + executionBudgetMs,
      signal,
      embeddingAttempt: attempt.observer,
    });
    const elapsedMs = Math.max(0, performance.now() - startedAt);
    if (signal.aborted) throw new Error('EVOLUTION_MODEL_CLAIM_ABORTED');
    if (cut.state !== 'READY') {
      if (
        !this.repository.skipModelUnit({ workId: claim.workId, claimToken: claim.claimToken, ordinal: step.ordinal, reasonCode: cut.reason, nowMs: Date.now() })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const dependencies: EvolutionDependency[] =
      input.inputRef.kind === 'EXACT_SOURCE' ? [{ owner: 'CT', refKind: 'PACK', refId: input.inputRef.packId, refGeneration: String(input.expiresAtMs) }] : [];
    const sourceRefs = new Map([{ sourceId: cut.sourceId, sourceRevisionId: cut.sourceRevisionId }, ...cut.evidenceSources].map((ref) => [ref.sourceId, ref]));
    for (const ref of sourceRefs.values()) {
      const grant = exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'EVOLUTION_ANALYSIS',
          userId: this.userId,
          scope: exactDataUseScope({ operation: step.programmeId, source: ref.sourceId, agent: source.agentRegistrationId }),
        }),
      );
      if (grant === null) {
        if (
          !this.repository.skipModelUnit({
            workId: claim.workId,
            claimToken: claim.claimToken,
            ordinal: step.ordinal,
            reasonCode: 'EVIDENCE_USE_UNAVAILABLE',
            nowMs: Date.now(),
          })
        )
          throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
        return;
      }
      dependencies.push({ owner: 'SE', refKind: 'SOURCE', refId: ref.sourceId, refGeneration: ref.sourceRevisionId });
      dependencies.push({ owner: 'DL', refKind: 'GRANT', refId: grant.permissionId, refGeneration: String(grant.generation) });
    }
    const localMs = Math.max(0, elapsedMs - attempt.remoteLatencyMs());
    const saved = this.repository.transact(
      () =>
        this.validEvaluationDependencies(step.evaluationId) &&
        this.context.evaluationInputRef(input.inputRef)?.sourceRevisionId === source.sourceRevisionId &&
        this.repository.saveModelSelectionCut({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          baselineSelectionJson: JSON.stringify(cut.arms[0]),
          candidateSelectionJson: JSON.stringify(cut.arms[1]),
          baselineRemainingMs: Math.max(0, executionBudgetMs - (baseline.route === 'LEXICAL_ONLY' ? localMs : elapsedMs)),
          candidateRemainingMs: Math.max(0, executionBudgetMs - (candidate.route === 'LEXICAL_ONLY' ? localMs : elapsedMs)),
          dependencies,
          nowMs: Date.now(),
        }),
    );
    if (!saved) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
  }

  private async executeRerank(
    claim: OwnerWorkClaim,
    step: NonNullable<ReturnType<EvolutionRepository['modelEvaluationStep']>>,
    signal: AbortSignal,
  ): Promise<void> {
    const arm = step.nextStep === 'RERANK_BASELINE' ? 'BASELINE' : 'CANDIDATE';
    const saved = this.repository.modelUnitSelections(step.evaluationId, step.ordinal);
    if (saved === null) throw new Error('EVOLUTION_MODEL_SELECTION_MISSING');
    const inputUnit = this.repository.contextEvaluationUnits(step.evaluationId).find((unit) => unit.ordinal === step.ordinal);
    if (inputUnit === undefined) throw new Error('EVOLUTION_MODEL_UNIT_MISSING');
    const input = this.contextUnitInput(inputUnit, step.programmeId);
    const source = input.state === 'READY' ? this.context.evaluationInputRef(input.inputRef) : null;
    if (input.state !== 'READY' || source === null) {
      const reasonCode = input.state === 'READY' ? 'EXACT_SOURCE_UNAVAILABLE' : input.reason;
      if (!this.repository.skipModelUnit({ workId: claim.workId, claimToken: claim.claimToken, ordinal: step.ordinal, reasonCode, nowMs: Date.now() }))
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const baselineFact = JSON.parse(step.baselineJson) as {
      budgetPercent: 100 | 75 | 50;
      contextPolicy?: typeof BASELINE_BEHAVIOR_BUNDLE.context;
    };
    const policy =
      arm === 'BASELINE'
        ? (baselineFact.contextPolicy ?? { ...BASELINE_BEHAVIOR_BUNDLE.context, optionalBudgetPercent: baselineFact.budgetPercent })
        : BehaviorPolicyBundleSchema.parse(JSON.parse(step.candidateBundleJson)).context;
    const selectionJson = arm === 'BASELINE' ? saved.baselineSelectionJson : saved.candidateSelectionJson;
    const selection = JSON.parse(selectionJson) as PreRerankCandidateSelection;
    if (!Array.isArray(selection.candidateRefs) || selection.candidateRefs.length > 80 || !Number.isInteger(selection.protectedCount))
      throw new Error('EVOLUTION_MODEL_SELECTION_INVALID');
    const remainingMs = arm === 'BASELINE' ? saved.baselineRemainingMs : saved.candidateRemainingMs;
    if (remainingMs <= 0) {
      if (
        !this.repository.skipModelUnit({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          reasonCode: 'CONTEXT_DEADLINE_EXCEEDED',
          nowMs: Date.now(),
        })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    if (policy.route === 'CURRENT') {
      const budget = this.repository.modelCallBudget(claim.workId, claim.claimToken, 1, Date.now());
      if (budget === 'WAIT_NEXT_DAY' || budget === 'BUDGET_CONFIGURATION_REQUIRED') {
        if (!this.repository.deferModelStep(claim.workId, claim.claimToken, budget, Date.now())) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
        return;
      }
      if (budget !== 'READY') throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
    }
    const attempt = this.attemptFor(claim, step, saved.unitId, input.inputRef, source, arm, 'RERANK');
    const startedAt = performance.now();
    const result = await this.context.rerankEvaluationArm({
      inputRef: input.inputRef,
      selection,
      route: policy.route,
      deadlineMs: startedAt + remainingMs,
      signal,
      attempt: attempt.observer,
    });
    const elapsedMs = Math.max(0, performance.now() - startedAt);
    if (signal.aborted) throw new Error('EVOLUTION_MODEL_CLAIM_ABORTED');
    if (result.state !== 'READY') {
      if (
        !this.repository.skipModelUnit({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          reasonCode: result.reason,
          nowMs: Date.now(),
        })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const committed = this.repository.transact(
      () =>
        this.validEvaluationDependencies(step.evaluationId) &&
        this.context.evaluationInputRef(input.inputRef)?.sourceRevisionId === source.sourceRevisionId &&
        this.repository.saveModelRerank({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          arm,
          selectionJson: JSON.stringify(result.selection),
          remainingMs: Math.max(0, remainingMs - elapsedMs),
          nowMs: Date.now(),
        }),
    );
    if (!committed) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
  }

  private async executePreview(
    claim: OwnerWorkClaim,
    step: NonNullable<ReturnType<EvolutionRepository['modelEvaluationStep']>>,
    signal: AbortSignal,
  ): Promise<void> {
    const arm = step.nextStep === 'QA_BASELINE' ? 'BASELINE' : 'CANDIDATE';
    const routeProfile = step.candidateProfileRef !== null ? (arm === 'BASELINE' ? step.baselineProfileRef : step.candidateProfileRef) : null;
    if (step.consumer === 'MODEL_ROUTE_QA' && routeProfile === null) throw new Error('EVOLUTION_MODEL_ROUTE_BINDING_INVALID');
    const saved = this.repository.modelUnitSelections(step.evaluationId, step.ordinal);
    const unit = this.repository.contextEvaluationUnits(step.evaluationId).find((candidate) => candidate.ordinal === step.ordinal);
    if (saved === null || unit === undefined) throw new Error('EVOLUTION_MODEL_SELECTION_MISSING');
    const input = this.contextUnitInput(unit, step.programmeId);
    if (input.state !== 'READY') {
      if (
        !this.repository.skipModelUnit({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          reasonCode: input.reason,
          nowMs: Date.now(),
        })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const baselineFact = JSON.parse(step.baselineJson) as {
      budgetPercent: 100 | 75 | 50;
      contextPolicy?: typeof BASELINE_BEHAVIOR_BUNDLE.context;
      bundle?: unknown;
    };
    const baselineBundle = baselineFact.bundle === undefined ? null : BehaviorPolicyBundleSchema.parse(baselineFact.bundle);
    const policy =
      arm === 'BASELINE'
        ? (baselineBundle?.context ?? baselineFact.contextPolicy ?? { ...BASELINE_BEHAVIOR_BUNDLE.context, optionalBudgetPercent: baselineFact.budgetPercent })
        : BehaviorPolicyBundleSchema.parse(JSON.parse(step.candidateBundleJson)).context;
    const policyPayloadDigest =
      arm === 'BASELINE'
        ? contextQaDigest(baselineBundle ?? { ...BASELINE_BEHAVIOR_BUNDLE, context: policy })
        : contextQaDigest(BehaviorPolicyBundleSchema.parse(JSON.parse(step.candidateBundleJson)));
    const selectionJson = arm === 'BASELINE' ? saved.baselineSelectionJson : saved.candidateSelectionJson;
    const selection = JSON.parse(selectionJson) as ContextCandidateSelection;
    if (!Array.isArray(selection.candidateRefs) || selection.candidateRefs.length > 80 || selection.retrievalTrace?.rerankState === undefined)
      throw new Error('EVOLUTION_MODEL_SELECTION_INVALID');
    const remainingMs = arm === 'BASELINE' ? saved.baselineRemainingMs : saved.candidateRemainingMs;
    if (remainingMs <= 0) {
      if (
        !this.repository.skipModelUnit({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          reasonCode: 'CONTEXT_DEADLINE_EXCEEDED',
          nowMs: Date.now(),
        })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const qaPlan = this.context.evaluationQaPlan({
      inputRef: input.inputRef,
      selection,
      policyPayloadDigest,
      ...(routeProfile === null ? {} : { profileRef: routeProfile }),
      ...(routeProfile !== null && arm === 'CANDIDATE' ? { modelIdentityKind: 'MUTABLE_ALIAS' as const } : {}),
    });
    if (arm === 'CANDIDATE' && qaPlan.state === 'READY') {
      const progress = JSON.stringify({
        attemptOrdinalOffset: this.repository.modelQualificationAttemptOffset(claim.workId, saved.unitId),
        bindingDigest: qaPlan.bindingDigest,
        modelIdentityKind: qaPlan.modelIdentityKind,
        mode: evidenceAnswerRetrievalMode(selection.retrievalTrace),
        policyPayloadDigest,
        nextCaseIndex: 0,
        providerFingerprint: null,
        remainingExecutionBudgetMs: qaPlan.timeoutMs,
      });
      if (!this.repository.beginModelQualification(claim.workId, claim.claimToken, progress, Date.now())) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    if (qaPlan.state !== 'QUALIFIED' && qaPlan.state !== 'NOT_REQUIRED') {
      if (
        !this.repository.skipModelUnit({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          reasonCode: qaPlan.state,
          nowMs: Date.now(),
        })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const source = this.context.evaluationInputRef(input.inputRef);
    if (source === null) throw new Error('EVOLUTION_MODEL_INPUT_STALE');
    const budget = qaPlan.state === 'NOT_REQUIRED' ? 'READY' : this.repository.modelCallBudget(claim.workId, claim.claimToken, 1, Date.now());
    if (budget === 'WAIT_NEXT_DAY' || budget === 'BUDGET_CONFIGURATION_REQUIRED') {
      if (!this.repository.deferModelStep(claim.workId, claim.claimToken, budget, Date.now())) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    if (budget !== 'READY') throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
    const attempt = this.attemptFor(claim, step, saved.unitId, input.inputRef, source, arm, 'EVIDENCE_QA', 1, routeProfile);
    const startedAt = performance.now();
    const preview = await this.context.previewEvaluationArm({
      inputRef: input.inputRef,
      selection,
      policy,
      policyPayloadDigest,
      requiredRevisionIds: arm === 'CANDIDATE' ? input.neededRevisionIds : [],
      deadlineMs: startedAt + remainingMs,
      signal,
      attempt: attempt.observer,
      ...(routeProfile === null ? {} : { profileRef: routeProfile }),
    });
    const elapsedMs = Math.max(0, performance.now() - startedAt);
    if (signal.aborted) throw new Error('EVOLUTION_MODEL_CLAIM_ABORTED');
    if (preview.state === 'READY' && elapsedMs >= remainingMs) {
      if (
        !this.repository.skipModelUnit({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          reasonCode: 'CONTEXT_DEADLINE_EXCEEDED',
          nowMs: Date.now(),
        })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    if (preview.state !== 'READY') {
      if (
        !this.repository.skipModelUnit({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          reasonCode: preview.reason,
          nowMs: Date.now(),
        })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const leftArm =
      step.intent === 'RENEW_ACTIVE'
        ? null
        : createHash('sha256')
              .update(JSON.stringify([step.evaluationId, unit.unitId]))
              .digest()[0]! %
              2 ===
            0
          ? 'BASELINE'
          : 'CANDIDATE';
    const committed = this.repository.transact(
      () =>
        this.validEvaluationDependencies(step.evaluationId) &&
        this.context.evaluationInputRef(input.inputRef) !== null &&
        this.repository.saveModelListResult({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          arm,
          resultJson: JSON.stringify({
            kind: preview.answerKind === 'EVIDENCE_LIST_ONLY' ? 'LIST_ONLY' : preview.answerKind,
            content: preview.content,
            revisionIds: preview.revisionIds,
            ordinaryChars: preview.ordinaryChars,
            ...(qaPlan.state === 'QUALIFIED'
              ? {
                  qaMode: evidenceAnswerRetrievalMode(selection.retrievalTrace),
                  qaBindingDigest: qaPlan.bindingDigest,
                  qaProviderFingerprint: qaPlan.providerFingerprint ?? null,
                }
              : {}),
          }),
          remainingMs: Math.max(0, remainingMs - elapsedMs),
          blindLeftArm: leftArm,
          nowMs: Date.now(),
        }),
    );
    if (!committed) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
  }

  private async executeQualification(
    claim: OwnerWorkClaim,
    step: NonNullable<ReturnType<EvolutionRepository['modelEvaluationStep']>>,
    signal: AbortSignal,
  ): Promise<void> {
    const progress = QualificationProgressSchema.parse(JSON.parse(step.qualificationProgressJson ?? 'null'));
    const saved = this.repository.modelUnitSelections(step.evaluationId, step.ordinal);
    const unit = this.repository.contextEvaluationUnits(step.evaluationId).find((entry) => entry.ordinal === step.ordinal);
    if (saved === null || unit === undefined) throw new Error('EVOLUTION_MODEL_SELECTION_MISSING');
    const input = this.contextUnitInput(unit, step.programmeId);
    const source = input.state === 'READY' ? this.context.evaluationInputRef(input.inputRef) : null;
    if (input.state !== 'READY' || source === null) {
      const reason = input.state === 'READY' ? 'EXACT_SOURCE_UNAVAILABLE' : input.reason;
      if (!this.repository.skipModelUnit({ workId: claim.workId, claimToken: claim.claimToken, ordinal: step.ordinal, reasonCode: reason, nowMs: Date.now() }))
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const selection = JSON.parse(saved.candidateSelectionJson) as ContextCandidateSelection;
    const routeProfile = step.candidateProfileRef;
    if (step.consumer === 'MODEL_ROUTE_QA' && routeProfile === null) throw new Error('EVOLUTION_MODEL_ROUTE_BINDING_INVALID');
    const plan = this.context.evaluationQaPlan({
      inputRef: input.inputRef,
      selection,
      policyPayloadDigest: progress.policyPayloadDigest,
      ...(routeProfile === null ? {} : { profileRef: routeProfile, modelIdentityKind: 'MUTABLE_ALIAS' as const }),
    });
    if (plan.state === 'QUALIFIED' && plan.bindingDigest === progress.bindingDigest) {
      if (!this.repository.advanceModelQualification(claim.workId, claim.claimToken, null, Date.now())) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    if (
      plan.state !== 'READY' ||
      plan.bindingDigest !== progress.bindingDigest ||
      plan.modelIdentityKind !== progress.modelIdentityKind ||
      evidenceAnswerRetrievalMode(selection.retrievalTrace) !== progress.mode ||
      progress.nextCaseIndex >= plan.caseCount
    ) {
      if (
        !this.repository.skipModelUnit({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          reasonCode: 'QA_BINDING_CHANGED',
          nowMs: Date.now(),
        })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    if (progress.remainingExecutionBudgetMs === 0) {
      if (
        !this.repository.skipModelUnit({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          reasonCode: 'QA_QUALIFICATION_DEADLINE',
          nowMs: Date.now(),
        })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const budget = this.repository.modelCallBudget(claim.workId, claim.claimToken, 1, Date.now());
    if (budget === 'WAIT_NEXT_DAY' || budget === 'BUDGET_CONFIGURATION_REQUIRED') {
      if (!this.repository.deferModelStep(claim.workId, claim.claimToken, budget, Date.now())) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    if (budget !== 'READY') throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
    const attempt = this.attemptFor(
      claim,
      step,
      saved.unitId,
      input.inputRef,
      source,
      'QUALIFICATION',
      'QA_QUALIFICATION',
      progress.attemptOrdinalOffset + progress.nextCaseIndex + 1,
      routeProfile,
    );
    const startedAt = performance.now();
    const fingerprint = await this.context.runEvaluationQualificationCase({
      plan,
      mode: progress.mode,
      policyPayloadDigest: progress.policyPayloadDigest,
      caseIndex: progress.nextCaseIndex,
      expectedFingerprint: progress.nextCaseIndex === 0 ? undefined : progress.providerFingerprint,
      deadlineMs: Date.now() + progress.remainingExecutionBudgetMs,
      signal,
      attempt: attempt.observer,
    });
    if (signal.aborted) throw new Error('EVOLUTION_MODEL_CLAIM_ABORTED');
    const remainingExecutionBudgetMs = Math.max(0, Math.floor(progress.remainingExecutionBudgetMs - (performance.now() - startedAt)));
    const nowMs = Date.now();
    if (remainingExecutionBudgetMs === 0) {
      if (
        !this.repository.skipModelUnit({
          workId: claim.workId,
          claimToken: claim.claimToken,
          ordinal: step.ordinal,
          reasonCode: 'QA_QUALIFICATION_DEADLINE',
          nowMs,
        })
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const completed = progress.nextCaseIndex + 1 === plan.caseCount;
    const committed = this.repository.transact(() => {
      if (!this.validEvaluationDependencies(step.evaluationId) || this.context.evaluationInputRef(input.inputRef)?.sourceRevisionId !== source.sourceRevisionId)
        return false;
      if (completed) {
        this.context.saveEvaluationQualification({
          plan,
          mode: progress.mode,
          policyPayloadDigest: progress.policyPayloadDigest,
          providerFingerprint: fingerprint,
          qualifiedAtMs: nowMs,
        });
      }
      const advanced = this.repository.advanceModelQualification(
        claim.workId,
        claim.claimToken,
        completed
          ? null
          : JSON.stringify({ ...progress, nextCaseIndex: progress.nextCaseIndex + 1, providerFingerprint: fingerprint, remainingExecutionBudgetMs }),
        nowMs,
      );
      if (!advanced) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return true;
    });
    if (!committed) throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
  }

  private settleEvaluation(claim: OwnerWorkClaim, step: NonNullable<ReturnType<EvolutionRepository['modelEvaluationStep']>>): void {
    const purposes = this.repository.modelRouteReadiness(step.evaluationId);
    if (step.target === 'SAPILUME_LLM_ROUTE_V1') {
      const state = !this.validEvaluationDependencies(step.evaluationId)
        ? 'INVALIDATED'
        : purposes.length === 0 ||
            purposes.some(
              (purpose) => (step.intent !== 'RENEW_ACTIVE' && purpose.trainingReady < 8) || purpose.verificationReady < 4 || purpose.failureCount > 0,
            )
          ? 'INSUFFICIENT'
          : 'AWAITING_JUDGMENT';
      if (
        !this.repository.transact(() =>
          this.repository.finishContextEvaluation(claim.workId, claim.claimToken, state, JSON.stringify({ purposes }), Date.now()),
        )
      )
        throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
      return;
    }
    const rows = this.repository.modelEvaluationRows(step.evaluationId);
    const counts = {
      total: rows.length,
      trainingReady: rows.filter((row) => row.split === 'TRAINING' && row.candidateReady && (step.intent === 'RENEW_ACTIVE' || row.baselineReady)).length,
      verificationReady: rows.filter((row) => row.split === 'VERIFICATION' && row.candidateReady && (step.intent === 'RENEW_ACTIVE' || row.baselineReady))
        .length,
      inputUnavailable: rows.filter(
        (row) =>
          row.reason !== null &&
          !['CONTEXT_DEADLINE_EXCEEDED', 'VECTOR_ROUTE_UNAVAILABLE', 'QA_MODEL_FAILURE', 'QA_OUTPUT_BUDGET', 'NEEDED_CONTEXT_MISSING'].includes(row.reason),
      ).length,
      hardFailures: rows.filter((row) =>
        ['CONTEXT_DEADLINE_EXCEEDED', 'VECTOR_ROUTE_UNAVAILABLE', 'QA_MODEL_FAILURE', 'QA_OUTPUT_BUDGET', 'NEEDED_CONTEXT_MISSING'].includes(row.reason ?? ''),
      ).length,
      invalidated: this.validEvaluationDependencies(step.evaluationId) ? 0 : 1,
    };
    const guidance = this.repository.evaluationJudgmentRows(step.evaluationId).filter((row) => row.consumer === 'CG_GUIDANCE');
    const routeIncomplete = purposes.some(
      (purpose) => (step.intent !== 'RENEW_ACTIVE' && purpose.trainingReady < 8) || purpose.verificationReady < 4 || purpose.failureCount > 0,
    );
    const guidanceIncomplete =
      guidance.length > 0 &&
      (guidance.length < 4 ||
        guidance.some(
          (row) => row.candidateResultJson === null || typeof (JSON.parse(row.candidateResultJson) as { failureCode?: unknown }).failureCode === 'string',
        ));
    const nowMs = Date.now();
    const contextState = rows.length === 0 ? 'AWAITING_JUDGMENT' : assessContextExecution(counts, step.intent, step.validUntilMs, nowMs);
    const state =
      counts.invalidated > 0
        ? 'INVALIDATED'
        : routeIncomplete || guidanceIncomplete || (purposes.length === 0 && rows.length === 0 && guidance.length === 0)
          ? 'INSUFFICIENT'
          : contextState;
    if (!this.repository.transact(() => this.repository.finishContextEvaluation(claim.workId, claim.claimToken, state, JSON.stringify(counts), nowMs)))
      throw new Error('EVOLUTION_MODEL_CLAIM_STALE');
  }

  private attemptFor(
    claim: OwnerWorkClaim,
    step: NonNullable<ReturnType<EvolutionRepository['modelEvaluationStep']>>,
    unitKey: string,
    inputRef: ContextEvaluationInputRef,
    source: { readonly sourceId: string; readonly sourceRevisionId: string; readonly agentRegistrationId: string },
    arm: 'SHARED' | 'BASELINE' | 'CANDIDATE' | 'QUALIFICATION',
    callKind: 'QUERY_EMBEDDING' | 'RERANK' | 'EVIDENCE_QA' | 'QA_QUALIFICATION',
    ordinal = 1,
    expectedProfile: { readonly profileId: string; readonly generation: number } | null = null,
  ): { readonly observer: ModelAttemptObserver; readonly remoteLatencyMs: () => number } {
    const budgetRevision = this.repository.currentModelBudgetRevision();
    let selectedProfile: ModelAttemptProfileIdentity | null = null;
    let sentAttemptId: string | null = null;
    let remoteLatencyMs = 0;
    const authorized = (): boolean => {
      const current = this.context.evaluationInputRef(inputRef);
      if (
        current === null ||
        current.sourceId !== source.sourceId ||
        current.sourceRevisionId !== source.sourceRevisionId ||
        current.agentRegistrationId !== source.agentRegistrationId ||
        !this.validEvaluationDependencies(step.evaluationId)
      )
        return false;
      const analysis = exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'EVOLUTION_ANALYSIS',
          userId: this.userId,
          scope: exactDataUseScope({ operation: step.programmeId, source: source.sourceId, agent: source.agentRegistrationId }),
        }),
      );
      if (
        analysis === null ||
        selectedProfile === null ||
        selectedProfile.permissionId === null ||
        selectedProfile.permissionGeneration === null ||
        (expectedProfile !== null &&
          (selectedProfile.profileId !== expectedProfile.profileId || selectedProfile.profileGeneration !== expectedProfile.generation))
      )
        return false;
      const model = exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'MODEL_PROCESSING',
          userId: this.userId,
          scope:
            selectedProfile.inputPermissions?.[0]?.permissionScope ??
            exactDataUseScope({
              processingLocation: 'REMOTE',
              provider: selectedProfile.profileId,
              profileGeneration: selectedProfile.profileGeneration,
              modelRole: selectedProfile.role,
              modelPurpose: 'EVOLUTION_EVALUATION',
              destinationFingerprint: selectedProfile.destinationFingerprint,
            }),
        }),
      );
      return (
        model?.permissionId === selectedProfile.permissionId &&
        model.generation === selectedProfile.permissionGeneration &&
        (selectedProfile.inputPermissions === undefined || modelInputPermissionsCurrent(this.dataLifecycle, this.userId, selectedProfile.inputPermissions))
      );
    };
    const observer: ModelAttemptObserver = {
      bindProfile: (profile) => {
        selectedProfile = profile;
      },
      beforeSend: (reservation) => {
        const profile = selectedProfile;
        if (profile === null || profile.permissionId === null || profile.permissionGeneration === null || sentAttemptId !== null)
          throw new Error('EVOLUTION_MODEL_ATTEMPT_INVALID');
        const attemptId = randomUUID();
        this.repository.reserveModelAttempt(
          {
            attemptId,
            workId: claim.workId,
            claimToken: claim.claimToken,
            unitKey,
            arm,
            ownerKind: 'EV_WORK',
            callKind,
            roundNo: 1,
            ordinal,
            profileId: profile.profileId,
            profileGeneration: profile.profileGeneration,
            permissionId: profile.permissionId,
            permissionGeneration: profile.permissionGeneration,
            ...(profile.inputPermissions === undefined ? {} : { inputPermissions: profile.inputPermissions }),
            destinationFingerprint: profile.destinationFingerprint,
            budgetRevision,
            ...(reservation === undefined ? {} : { reservedTokens: reservation.estimatedInputTokens + reservation.maxOutputTokens }),
          },
          Date.now(),
          authorized,
        );
        this.repository.sendModelAttempt(attemptId, claim.claimToken, Date.now(), authorized);
        sentAttemptId = attemptId;
      },
      settle: (result) => {
        if (sentAttemptId === null) throw new Error('EVOLUTION_MODEL_ATTEMPT_NOT_SENT');
        remoteLatencyMs = result.latencyMs;
        this.repository.settleModelAttempt({ attemptId: sentAttemptId, ...result, nowMs: Date.now() });
      },
    };
    return { observer, remoteLatencyMs: () => remoteLatencyMs };
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    if (claim.ownerId === this.participantId) this.repository.failEvaluationClaim(claim.workId, claim.claimToken, Date.now(), failure.errorCode);
  }
}
