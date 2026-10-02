import { BEHAVIOR_POLICY_SLOT } from './evolution-slot.js';
import { randomUUID } from 'node:crypto';
import type { CognitionFailureTrace } from '../cognition/cognition-failure-trace.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { exactEligibleDataUseGrant } from '../data-lifecycle/data-lifecycle.js';
import { BASELINE_BEHAVIOR_BUNDLE, behaviorPolicyDigest, contextQaDigest, type BehaviorPolicyBundle } from './behavior-policy.js';
import { freezeCognitionGuidanceCut, type CognitionCorrectionSignal } from './cognition-guidance-cut.js';
import { freezeCognitionGroupedCut } from './cognition-grouped-cut.js';
import { cognitionRetryProfileDigest, compareCognitionRetryTrace, cognitionRetryContinuationFact } from './cognition-retry-comparison.js';
import { assessCognitionRetryBudget, assessCognitionRetryContinuation } from './cognition-retry-gate.js';
import type { EvolutionProgramme, EvolutionDependency, EvolutionRepository } from './evolution-persistence-contract.js';
import type { CognitionRenewalEvidence, CognitionRequalificationEvidence } from './evolution-renewal-contract.js';
import { SIGNAL_RETENTION_MS } from './evolution-comparison.js';
import { EvolutionPolicyRollback } from './evolution-policy-rollback.js';

export class EvolutionCognitionDiscovery extends EvolutionPolicyRollback {
  protected cognitionRequalificationEvidence(
    programme: EvolutionProgramme,
    candidateId: string,
    bundle: BehaviorPolicyBundle,
    suspendedAtMs: number,
    nowMs: number,
  ): CognitionRequalificationEvidence | null {
    if (this.cognition === undefined) return null;
    const guidance = bundle.cognition.guidanceText !== '';
    const retry = bundle.cognition.maxRetryRounds !== null;
    if (!guidance && !retry) return null;
    const profile = this.currentCognitionModelIdentity?.();
    if (profile === null || profile === undefined) return null;
    const userMaxRounds = this.cognition.configuredInterpretationMaxRounds();
    const candidateCap = Math.min(userMaxRounds, bundle.cognition.maxRetryRounds ?? userMaxRounds);
    const asset = guidance ? this.guidanceAssetSupport(programme.programmeId, candidateId, nowMs) : null;
    if (guidance && asset === null) return null;
    const eligible = this.cognition.readEvolutionFailureTraces(100).flatMap((trace) => {
      if (
        trace.terminalAtMs < suspendedAtMs ||
        trace.terminalAtMs + SIGNAL_RETENTION_MS <= nowMs ||
        trace.policyCandidateId !== null ||
        trace.policyEvaluationId !== null ||
        trace.guidanceAssetId !== null ||
        trace.effectiveMaxRounds !== userMaxRounds ||
        trace.preparation === null ||
        cognitionRetryProfileDigest(trace.preparation) !== cognitionRetryProfileDigest(profile)
      )
        return [];
      const evidence = this.retryTraceEvidence(trace, programme.programmeId);
      return evidence === null ? [] : [{ trace, observedAtMs: trace.terminalAtMs, stableId: trace.operationId, ...evidence }];
    });
    const cut = freezeCognitionGroupedCut(eligible, retry ? 5 : 4);
    if (cut === null) return null;
    const compared = retry ? cut.map((unit) => ({ ...unit, comparison: compareCognitionRetryTrace(unit.trace, userMaxRounds, candidateCap) })) : [];
    const retryGate = retry ? assessCognitionRetryBudget(compared, userMaxRounds, candidateCap) : null;
    if (retryGate !== null && retryGate.state !== 'PASS') return null;
    const dependencies = new Map<string, EvolutionDependency>();
    for (const dependency of [...cut.flatMap((unit) => unit.dependencies), ...(asset?.dependencies ?? [])])
      dependencies.set(JSON.stringify(dependency), dependency);
    if (dependencies.size > 1_000) return null;
    const validUntilMs = Math.min(
      nowMs + SIGNAL_RETENTION_MS,
      asset?.expiresAtMs ?? Number.MAX_SAFE_INTEGER,
      ...cut.map((unit) => unit.trace.terminalAtMs + SIGNAL_RETENTION_MS),
    );
    if (validUntilMs <= nowMs) return null;
    return {
      guidance,
      retry,
      profileBindingDigest: cognitionRetryProfileDigest(profile),
      userMaxRounds,
      validUntilMs,
      retryGate,
      units: cut.map((unit, index) => ({
        operationId: unit.trace.operationId,
        groupId: unit.groupId,
        split: unit.split,
        terminalAtMs: unit.trace.terminalAtMs,
        comparison: retry ? compared[index]!.comparison : null,
      })),
      dependencies: [...dependencies.values()],
    };
  }

  protected maybeFreezeCognitionRenewal(
    programme: EvolutionProgramme,
    policy: ReturnType<EvolutionRepository['policyState']>,
    active: NonNullable<ReturnType<EvolutionRepository['activeBehaviorPolicy']>>,
    nowMs: number,
  ): string | null {
    if (contextQaDigest(active.bundle) !== behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE)) return null;
    const evidence = this.cognitionRenewalEvidence(programme, active, nowMs);
    if (evidence === null) return null;
    const evaluationId = randomUUID();
    this.repository.freezeCognitionRenewal({
      evaluationId,
      programmeId: programme.programmeId,
      candidateId: active.candidateId,
      previousEvaluationId: active.evaluationId,
      previousPolicyRevision: policy.revision,
      baselineBundle: active.bundle,
      contextQaEvaluationId: this.repository.contextQaEvaluationId(active.evaluationId),
      nowMs,
      restoreEpoch: this.repository.currentRestoreEpoch(),
      ...evidence,
    });
    return evaluationId;
  }

  protected cognitionRenewalEvidence(
    programme: EvolutionProgramme,
    active: NonNullable<ReturnType<EvolutionRepository['activeBehaviorPolicy']>>,
    nowMs: number,
  ): CognitionRenewalEvidence | null {
    if (this.cognition === undefined) return null;
    const guidance = active.bundle.cognition.guidanceText !== '';
    const retry = active.bundle.cognition.maxRetryRounds !== null;
    if (!guidance && !retry) return null;
    if (this.repository.hasContextRenewal(active.evaluationId) || !this.validEvaluationDependencies(active.evaluationId)) return null;
    const startedAtMs = this.repository.activeContextObservationStartedAt(active.evaluationId);
    const profile = this.currentCognitionModelIdentity?.();
    if (startedAtMs === null || profile === null || profile === undefined || !this.cognitionBindingCurrent(active.evaluationId)) return null;
    const userMaxRounds = this.cognition.configuredInterpretationMaxRounds();
    const effectiveCap = Math.min(userMaxRounds, active.bundle.cognition.maxRetryRounds ?? userMaxRounds);
    const guidanceAssetId = guidance ? this.repository.guidanceAssetId(active.candidateId) : null;
    if (guidance && guidanceAssetId === null) return null;
    const asset = guidance ? this.guidanceAssetSupport(programme.programmeId, active.candidateId, nowMs) : null;
    if (guidance && asset === null) return null;
    const eligible = this.cognition.readEvolutionFailureTraces(100).flatMap((trace) => {
      if (
        trace.terminalAtMs < startedAtMs ||
        trace.terminalAtMs + SIGNAL_RETENTION_MS <= nowMs ||
        trace.policyCandidateId !== active.candidateId ||
        trace.policyEvaluationId !== active.evaluationId ||
        trace.guidanceAssetId !== guidanceAssetId ||
        trace.effectiveMaxRounds !== effectiveCap ||
        trace.preparation === null ||
        cognitionRetryProfileDigest(trace.preparation) !== cognitionRetryProfileDigest(profile)
      )
        return [];
      const evidence = this.retryTraceEvidence(trace, programme.programmeId);
      return evidence === null ? [] : [{ trace, observedAtMs: trace.terminalAtMs, stableId: trace.operationId, ...evidence }];
    });
    const cut = freezeCognitionGroupedCut(eligible, retry ? 5 : 4);
    if (cut === null) return null;
    const facts = retry ? cut.map((unit) => cognitionRetryContinuationFact(unit.trace, effectiveCap)) : [];
    if (retry && assessCognitionRetryContinuation(facts).state !== 'PASS') return null;
    const dependencies = new Map<string, EvolutionDependency>();
    for (const dependency of [...cut.flatMap((unit) => unit.dependencies), ...(asset?.dependencies ?? [])])
      dependencies.set(JSON.stringify(dependency), dependency);
    if (dependencies.size > 1_000) return null;
    const validUntilMs = Math.min(
      nowMs + SIGNAL_RETENTION_MS,
      asset?.expiresAtMs ?? Number.MAX_SAFE_INTEGER,
      ...cut.map((unit) => unit.trace.terminalAtMs + SIGNAL_RETENTION_MS),
    );
    if (validUntilMs <= nowMs) return null;
    return {
      profileBindingDigest: cognitionRetryProfileDigest(profile),
      userMaxRounds,
      validUntilMs,
      guidance,
      retry,
      units: cut.map((unit, index) => ({
        operationId: unit.trace.operationId,
        groupId: unit.groupId,
        terminalAtMs: unit.trace.terminalAtMs,
        retryFact: retry ? facts[index]! : null,
      })),
      dependencies: [...dependencies.values()],
    };
  }

  private guidanceAssetSupport(programmeId: string, candidateId: string, nowMs: number) {
    const supportId = this.repository.cognitionSupportEvaluations(candidateId).guidance;
    if (supportId === null) return null;
    const units = this.repository.trainingGuidanceUnits(supportId);
    if (units.length < 8) return null;
    const dependencies: EvolutionDependency[] = [];
    let expiresAtMs = Number.MAX_SAFE_INTEGER;
    for (const unit of units) {
      const correction = this.cognition?.readEvolutionCorrectionIdentity(unit.commandId);
      if (
        correction === null ||
        correction === undefined ||
        correction.successorRevisionId !== unit.successorRevisionId ||
        !this.sourceEvidence.isSourceRevisionAvailable(unit.sourceId, unit.sourceRevisionId) ||
        unit.expiresAtMs <= nowMs
      )
        return null;
      const grant = exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'EVOLUTION_ANALYSIS',
          userId: this.userId,
          scope: exactDataUseScope({ operation: programmeId, source: unit.sourceId }),
        }),
      );
      if (grant === null) return null;
      expiresAtMs = Math.min(expiresAtMs, unit.expiresAtMs);
      dependencies.push({ owner: 'SE', refKind: 'SOURCE', refId: unit.sourceId, refGeneration: unit.sourceRevisionId });
      dependencies.push({ owner: 'CG', refKind: 'COMMAND', refId: unit.commandId, refGeneration: unit.successorRevisionId });
      dependencies.push({ owner: 'DL', refKind: 'GRANT', refId: grant.permissionId, refGeneration: String(grant.generation) });
    }
    return { dependencies, expiresAtMs };
  }

  protected retryTraceEvidence(
    trace: CognitionFailureTrace,
    programmeId: string,
  ): {
    readonly dependencies: readonly EvolutionDependency[];
    readonly groupKeys: readonly string[];
  } | null {
    if (trace.sourceRefs.length === 0) return null;
    const dependencies: EvolutionDependency[] = [];
    const groupKeys = new Set<string>();
    for (const source of trace.sourceRefs) {
      if (!this.sourceEvidence.isSourceRevisionAvailable(source.sourceId, source.sourceRevisionId)) return null;
      const sessionKeys = this.agentRuntime.sourceNativeSessionKeys(source.sourceId);
      if (sessionKeys === null) return null;
      const grant = exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'EVOLUTION_ANALYSIS',
          userId: this.userId,
          scope: exactDataUseScope({ operation: programmeId, source: source.sourceId }),
        }),
      );
      if (grant === null) return null;
      groupKeys.add(`source:${source.sourceId}`);
      for (const sessionKey of sessionKeys) groupKeys.add(`session:${sessionKey}`);
      dependencies.push({ owner: 'SE', refKind: 'SOURCE', refId: source.sourceId, refGeneration: source.sourceRevisionId });
      dependencies.push({ owner: 'DL', refKind: 'GRANT', refId: grant.permissionId, refGeneration: String(grant.generation) });
    }
    return { dependencies, groupKeys: [...groupKeys] };
  }

  protected observeCognitionRetryShadow(programmeId: string): void {
    const shadow = this.repository.retryShadowState(programmeId);
    if (shadow === null || this.cognition === undefined) return;
    let cursor = shadow.cursor;
    const pending = new Set(shadow.pendingOperationIds);
    for (const trace of this.cognition.readEvolutionFailureTracesAfter(cursor, 100)) {
      const sameBaseline =
        pending.has(trace.operationId) && trace.policyCandidateId === shadow.baselineCandidateId && trace.policyEvaluationId === shadow.baselineEvaluationId;
      const evidence = sameBaseline ? this.retryTraceEvidence(trace, programmeId) : null;
      const validInput =
        evidence !== null &&
        trace.preparation !== null &&
        trace.guidanceAssetId === shadow.guidanceAssetId &&
        cognitionRetryProfileDigest(trace.preparation) === shadow.profileBindingDigest &&
        trace.effectiveMaxRounds === shadow.baselineCap;
      const comparison = !sameBaseline
        ? null
        : validInput
          ? compareCognitionRetryTrace(trace, shadow.baselineCap, shadow.candidateCap)
          : { kind: 'INPUT_UNAVAILABLE' as const, baselineAttempts: null, candidateAttempts: null, baselineLatencyMs: null, candidateLatencyMs: null };
      if (
        !this.repository.recordRetryShadowTrace({
          shadowId: shadow.shadowId,
          previousCursor: cursor,
          terminalSeq: trace.terminalSeq,
          operationId: trace.operationId,
          terminalAtMs: trace.terminalAtMs,
          comparison,
          dependencies: evidence?.dependencies ?? [],
        })
      )
        break;
      cursor = trace.terminalSeq;
    }
    this.repository.settleDueShadows(programmeId, Date.now());
  }

  protected observeCognitionGuidanceShadow(programmeId: string): void {
    const shadow = this.repository.guidanceShadowState(programmeId);
    if (shadow === null || this.cognition === undefined) return;
    let cursor = shadow.cursor;
    const pending = new Set(shadow.pendingOperationIds);
    for (const trace of this.cognition.readEvolutionFailureTracesAfter(cursor, 100)) {
      const captured = pending.has(trace.operationId);
      const evidence = captured ? this.retryTraceEvidence(trace, programmeId) : null;
      const ready =
        evidence !== null &&
        trace.preparation !== null &&
        trace.policyCandidateId === shadow.baselineCandidateId &&
        trace.policyEvaluationId === shadow.baselineEvaluationId &&
        cognitionRetryProfileDigest(trace.preparation) === shadow.profileBindingDigest;
      if (
        !this.repository.recordGuidanceShadowTrace({
          shadowId: shadow.shadowId,
          previousCursor: cursor,
          terminalSeq: trace.terminalSeq,
          operationId: trace.operationId,
          terminalAtMs: trace.terminalAtMs,
          ready,
          dependencies: evidence?.dependencies ?? [],
        })
      )
        break;
      cursor = trace.terminalSeq;
    }
    this.repository.settleDueShadows(programmeId, Date.now());
  }

  protected observeCognitionRetryLoss(programmeId: string, nowMs: number): void {
    const observation = this.repository.activeCognitionRetryObservation(programmeId);
    if (observation === null || this.cognition === undefined) return;
    const traces = this.cognition.readEvolutionFailureTracesAfter(observation.cursor, 100);
    for (const trace of traces) {
      if (
        trace.preparation === null ||
        trace.guidanceAssetId !== observation.guidanceAssetId ||
        cognitionRetryProfileDigest(trace.preparation) !== observation.profileBindingDigest ||
        trace.effectiveMaxRounds !== observation.baselineCap
      )
        continue;
      const comparison = compareCognitionRetryTrace(trace, observation.baselineCap, observation.candidateCap);
      if (comparison.kind !== 'RECOVERY_LOSS') continue;
      const evaluationId = this.repository.regressCognitionRetryObservation(observation.observationId, trace.operationId, nowMs);
      if (evaluationId !== null) this.rollbackAfterRegression(programmeId, evaluationId, 'RETRY_RECOVERY_LOSS');
      return;
    }
    const last = traces.at(-1);
    if (last !== undefined) this.repository.advanceCognitionRetryObservation(observation.observationId, observation.cursor, last.terminalSeq);
  }

  protected maybeFreezeCognitionRetryEvaluation(programme: EvolutionProgramme, nowMs: number): string | null {
    if (this.cognition === undefined || this.repository.openOfflineEvaluation(programme.programmeId) !== null) return null;
    const currentProfile = this.currentCognitionModelIdentity?.();
    if (currentProfile === null || currentProfile === undefined) return null;
    const profileBindingDigest = cognitionRetryProfileDigest(currentProfile);
    const policy = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
    if (policy.state === 'SUSPENDED') return null;
    const active = policy.state === 'ACTIVE' ? this.repository.activeBehaviorPolicy(this.userId, nowMs) : null;
    if (policy.state === 'ACTIVE' && active === null) return null;
    const baselineBundle = active?.bundle ?? BASELINE_BEHAVIOR_BUNDLE;
    const contextQaEvaluationId = active === null ? null : this.repository.contextQaEvaluationId(active.evaluationId);
    const contextQaSupport = contextQaEvaluationId === null ? null : this.repository.evaluationSummary(this.userId, contextQaEvaluationId);
    if (
      active !== null &&
      contextQaDigest(baselineBundle) !== behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE) &&
      (contextQaSupport === null || this.contextPolicyQaStatus(active.evaluationId, baselineBundle) !== 'QUALIFIED')
    )
      return null;
    const userCap = this.cognition.configuredInterpretationMaxRounds();
    const baselineCap = Math.min(userCap, baselineBundle.cognition.maxRetryRounds ?? userCap);
    const guidanceAssetId = baselineBundle.cognition.guidanceText && active !== null ? this.repository.guidanceAssetId(active.candidateId) : null;
    if (baselineBundle.cognition.guidanceText && guidanceAssetId === null) return null;
    const history = this.repository.cognitionRetryHistory(programme.programmeId);
    const heldOut = new Set(history.verificationOperationIds);
    const previous = new Set(history.latestOperationIds);
    const eligible = [] as {
      readonly trace: CognitionFailureTrace;
      readonly observedAtMs: number;
      readonly stableId: string;
      readonly groupKeys: readonly string[];
      readonly dependencies: readonly EvolutionDependency[];
    }[];
    for (const trace of this.cognition.readEvolutionFailureTraces(100)) {
      if (
        trace.terminalAtMs + SIGNAL_RETENTION_MS <= nowMs ||
        heldOut.has(trace.operationId) ||
        trace.guidanceAssetId !== guidanceAssetId ||
        trace.preparation === null
      )
        continue;
      if (cognitionRetryProfileDigest(trace.preparation) !== profileBindingDigest) continue;
      const evidence = this.retryTraceEvidence(trace, programme.programmeId);
      if (evidence === null) continue;
      eligible.push({ trace, observedAtMs: trace.terminalAtMs, stableId: trace.operationId, ...evidence });
    }
    const cut = freezeCognitionGroupedCut(eligible, 5);
    if (cut === null || (previous.size > 0 && cut.filter((unit) => !previous.has(unit.trace.operationId)).length < 3)) return null;
    for (const candidateCap of [baselineCap - 1, baselineCap + 1]) {
      if (candidateCap < 1 || candidateCap > userCap || candidateCap > 3) continue;
      const units = cut.map((unit) => ({ ...unit, comparison: compareCognitionRetryTrace(unit.trace, baselineCap, candidateCap) }));
      const gate = assessCognitionRetryBudget(units, baselineCap, candidateCap);
      if (gate.state !== 'PASS') continue;
      const validUntilMs = Math.min(
        nowMs + SIGNAL_RETENTION_MS,
        active?.validUntilMs ?? Number.POSITIVE_INFINITY,
        contextQaSupport?.validUntilMs ?? Number.POSITIVE_INFINITY,
        ...units.map((unit) => unit.trace.terminalAtMs + SIGNAL_RETENTION_MS),
      );
      if (validUntilMs <= nowMs) return null;
      const evaluationId = randomUUID();
      this.repository.freezeCognitionRetryEvaluation({
        evaluationId,
        candidateId: randomUUID(),
        programmeId: programme.programmeId,
        nowMs,
        validUntilMs,
        restoreEpoch: this.repository.currentRestoreEpoch(),
        baselineCandidateId: active?.candidateId ?? null,
        baselineEvaluationId: active?.evaluationId ?? null,
        baselinePolicyRevision: policy.revision,
        baselineBundle,
        contextQaEvaluationId,
        candidateCap: candidateCap as 1 | 2 | 3,
        baselineCap,
        userMaxRounds: userCap,
        profileBindingDigest,
        gate,
        units: units.map((unit) => ({
          operationId: unit.trace.operationId,
          groupId: unit.groupId,
          split: unit.split,
          comparison: unit.comparison,
          terminalAtMs: unit.trace.terminalAtMs,
        })),
        dependencies: [...new Map(units.flatMap((unit) => unit.dependencies).map((dependency) => [JSON.stringify(dependency), dependency])).values()],
      });
      return evaluationId;
    }
    return null;
  }

  protected maybeFreezeCognitionGuidanceEvaluation(programme: EvolutionProgramme, nowMs: number): string | null {
    if (this.repository.openOfflineEvaluation(programme.programmeId) !== null) return null;
    const currentProfile = this.currentCognitionModelIdentity?.();
    if (currentProfile === null || currentProfile === undefined || this.cognition === undefined) return null;
    const policy = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
    if (policy.state === 'SUSPENDED') return null;
    const active = policy.state === 'ACTIVE' ? this.repository.activeBehaviorPolicy(this.userId, nowMs) : null;
    if (policy.state === 'ACTIVE' && active === null) return null;
    const contextQaEvaluationId = active === null ? null : this.repository.contextQaEvaluationId(active.evaluationId);
    const contextQaSupport = contextQaEvaluationId === null ? null : this.repository.evaluationSummary(this.userId, contextQaEvaluationId);
    if (active !== null && contextQaDigest(active.bundle) !== behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE)) {
      if (contextQaSupport === null || this.contextPolicyQaStatus(active.evaluationId, active.bundle) !== 'QUALIFIED') return null;
    }
    const history = this.repository.cognitionGuidanceHistory(programme.programmeId);
    const heldOut = new Set(history.verificationCommandIds);
    const previous = new Set(history.latestCommandIds);
    const candidates: CognitionCorrectionSignal[] = [];
    const originalOperations = new Set<string>();
    const dependencies = new Map<string, readonly EvolutionDependency[]>();
    for (const signal of this.repository.listCognitionCorrectionSignals(programme.programmeId, nowMs)) {
      if (heldOut.has(signal.commandId)) continue;
      const correction = this.cognition?.readEvolutionCorrectionIdentity(signal.commandId);
      if (
        correction === null ||
        correction === undefined ||
        !correction.previewEligible ||
        !this.sourceEvidence.isSourceRevisionAvailable(signal.sourceId, signal.sourceRevisionId)
      )
        continue;
      if (correction.originalSourceIds.length === 0 || originalOperations.has(correction.originalOperationId)) continue;
      const sessionKeys = correction.originalSourceIds.map((sourceId) => this.agentRuntime.sourceNativeSessionKeys(sourceId));
      if (sessionKeys.some((keys) => keys === null)) continue;
      const grant = exactEligibleDataUseGrant(
        this.dataLifecycle.checkEligibility({
          useKind: 'EVOLUTION_ANALYSIS',
          userId: this.userId,
          scope: exactDataUseScope({ operation: programme.programmeId, source: signal.sourceId }),
        }),
      );
      if (grant === null) continue;
      candidates.push({
        ...signal,
        ...correction,
        groupKeys: [
          `cognition:${correction.cognitionId}`,
          ...correction.originalSourceIds.map((sourceId) => `source:${sourceId}`),
          ...sessionKeys.flatMap((keys) => keys!.map((key) => `session:${key}`)),
        ],
      });
      originalOperations.add(correction.originalOperationId);
      dependencies.set(signal.commandId, [
        { owner: 'SE', refKind: 'SOURCE', refId: signal.sourceId, refGeneration: signal.sourceRevisionId },
        { owner: 'CG', refKind: 'COMMAND', refId: signal.commandId, refGeneration: correction.successorRevisionId },
        { owner: 'DL', refKind: 'GRANT', refId: grant.permissionId, refGeneration: String(grant.generation) },
      ]);
    }
    const cut = freezeCognitionGuidanceCut(candidates);
    if (cut === null || (previous.size > 0 && cut.filter((unit) => !previous.has(unit.commandId)).length < 3)) return null;
    const selectedDependencies = [
      ...new Map(cut.flatMap((unit) => dependencies.get(unit.commandId) ?? []).map((dependency) => [JSON.stringify(dependency), dependency])).values(),
    ];
    const evaluationId = randomUUID();
    this.repository.freezeCognitionGuidanceEvaluation({
      evaluationId,
      programmeId: programme.programmeId,
      nowMs,
      analysisDay: new Date(nowMs).toISOString().slice(0, 10),
      validUntilMs: Math.min(
        nowMs + SIGNAL_RETENTION_MS,
        active?.validUntilMs ?? Number.POSITIVE_INFINITY,
        contextQaSupport?.validUntilMs ?? Number.POSITIVE_INFINITY,
        ...cut.map((unit) => unit.expiresAtMs),
      ),
      restoreEpoch: this.repository.currentRestoreEpoch(),
      baselineCandidateId: active?.candidateId ?? null,
      baselineEvaluationId: active?.evaluationId ?? null,
      baselinePolicyRevision: policy.revision,
      baselineBundle: active?.bundle ?? BASELINE_BEHAVIOR_BUNDLE,
      contextQaEvaluationId,
      profileBindingDigest: cognitionRetryProfileDigest(currentProfile),
      userMaxRounds: this.cognition.configuredInterpretationMaxRounds(),
      units: cut,
      dependencies: selectedDependencies,
    });
    return evaluationId;
  }
}
