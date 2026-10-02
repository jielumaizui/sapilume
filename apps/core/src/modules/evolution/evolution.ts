import { BEHAVIOR_POLICY_SLOT } from './evolution-slot.js';
import { createHash, randomUUID } from 'node:crypto';
import type { OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { TaskOutcomeFeedbackV1 } from '../source-evidence/task-outcome-feedback.js';
import type { PairedComparisonJudgmentV1 } from '../source-evidence/paired-comparison-judgment.js';
import type { AcceptabilityJudgmentV1 } from '../source-evidence/acceptability-judgment.js';
import { BehaviorPolicyBundleSchema, behaviorPolicyDigest, contextQaDigest } from './behavior-policy.js';
import { assessContextJudgments } from './context-evaluation-gate.js';
import { assessGuidanceJudgments } from './cognition-guidance-gate.js';
import { assessContextAcceptability } from './context-acceptability-gate.js';
import { pairedCalibration } from './evolution-calibration.js';
import { EvolutionCommandConflict } from './evolution-comparison.js';
import { EvolutionLearningMethod } from './evolution-learning-method.js';
import type { CognitionPolicySnapshot } from '../cognition/cognition-policy-port.js';
import type { EvolutionRepository } from './evolution-persistence-contract.js';

export { EvolutionCommandConflict, ModelRouteBusy } from './evolution-comparison.js';

export class Evolution extends EvolutionLearningMethod implements OwnerWorkParticipant {
  attentionFacts() {
    const programme = this.repository.findProgramme(this.userId);
    if (programme === null) return { policy: null, input: null };
    const policy = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
    const latest = this.repository.latestEvaluationState(programme.programmeId);
    const nonInputReasons = new Set([
      'HISTORY_CAPACITY_CLEANUP',
      'HARMFUL_FEEDBACK',
      'NEGATIVE_FEEDBACK_THRESHOLD',
      'RETRY_RECOVERY_LOSS',
      'NUDGE_MISSED_NEEDED_PROMPT',
    ]);
    return {
      policy:
        policy.state === 'SUSPENDED' && policy.activeEvaluationId !== null
          ? `${policy.activeEvaluationId}:${policy.revision}:${policy.reasonCode ?? 'UNKNOWN'}`
          : null,
      input:
        programme.canLearn && latest?.state === 'INVALIDATED' && !nonInputReasons.has(latest.reasonCode ?? '')
          ? `${latest.evaluationId}:${latest.revision}:${latest.reasonCode ?? 'INPUT_INVALIDATED'}`
          : null,
    };
  }
  cleanupUnusedHistory(): 'SPACE' | 'PROGRESS' | 'BLOCKED' {
    return this.repository.reclaimEvaluationHistoryQuantum(100, true);
  }
  override overview() {
    const overview = super.overview();
    const nowMs = Date.now();
    const suspended =
      overview.policy?.state === 'SUSPENDED' &&
      overview.policy.activeCandidateId !== null &&
      (overview.policy.activeAuthorizationId ?? overview.policy.activeApprovalId) !== null
        ? this.repository.modelRouteAsset(overview.policy.activeCandidateId)
        : null;
    const retiredRoute =
      suspended === null
        ? null
        : this.modelRouteUserControl
            ?.listCognitionModelProfiles()
            .find(
              (profile) =>
                profile.profileId === suspended.profile.profileId &&
                profile.generation === suspended.profile.generation &&
                profile.credentialFingerprint === suspended.profile.credentialFingerprint &&
                profile.capabilityFingerprint === suspended.profile.capabilityFingerprint &&
                ['retired', 'verified'].includes(profile.state),
            );
    const userMaxRounds = this.cognition?.configuredInterpretationMaxRounds() ?? null;
    const active = this.repository.activeBehaviorPolicy(this.userId, nowMs);
    const approved = active === null ? null : this.frozenCognitionPolicy(active, nowMs);
    const policyCap = approved?.maxRetryRounds ?? null;
    return {
      ...overview,
      routeRequalification:
        retiredRoute === null || retiredRoute === undefined
          ? null
          : {
              profileId: retiredRoute.profileId,
              generation: retiredRoute.generation,
              modelId: retiredRoute.modelId,
              needsReverify: retiredRoute.state === 'retired',
            },
      activeTarget: active === null ? null : (this.repository.activationCandidate(this.userId, active.evaluationId)?.target ?? null),
      cognitionRetry:
        userMaxRounds === null
          ? null
          : {
              userMaxRounds,
              effectiveMaxRounds: Math.min(userMaxRounds, policyCap ?? userMaxRounds),
              source: policyCap === null || policyCap >= userMaxRounds ? ('USER' as const) : ('APPROVED_POLICY' as const),
            },
    };
  }

  currentProgrammeForCorrection(): string | null {
    const programme = this.repository.findProgramme(this.userId);
    return programme?.canLearn ? programme.programmeId : null;
  }

  activeContextPolicy(nowMs: number) {
    try {
      return this.eligibleContextPolicy(nowMs, false);
    } catch {
      return null;
    }
  }

  snapshotCognitionPolicyForOperation(nowMs: number): CognitionPolicySnapshot | null {
    const programme = this.repository.findProgramme(this.userId);
    if (programme !== null) this.suspendChangedCognitionPolicy(programme.programmeId, nowMs);
    let active: ReturnType<EvolutionRepository['activeBehaviorPolicy']>;
    try {
      active = this.repository.activeBehaviorPolicy(this.userId, nowMs);
    } catch {
      return null;
    }
    if (active === null) return null;
    const cognition = active.bundle.cognition;
    if (cognition.guidanceText === '' && cognition.maxRetryRounds === null) return null;
    const guidanceAssetId = cognition.guidanceText === '' ? null : this.repository.guidanceAssetId(active.candidateId);
    if (cognition.guidanceText !== '' && guidanceAssetId === null) return null;
    return {
      candidateId: active.candidateId,
      evaluationId: active.evaluationId,
      validityGeneration: active.validityGeneration,
      payloadDigest: active.payloadDigest,
      guidanceAssetId,
      ...cognition,
    };
  }

  frozenCognitionPolicy(
    snapshot: Pick<CognitionPolicySnapshot, 'candidateId' | 'evaluationId' | 'validityGeneration' | 'payloadDigest'>,
    nowMs: number,
  ): CognitionPolicySnapshot | null {
    const bundle = this.repository.frozenBehaviorPolicy(
      this.userId,
      snapshot.candidateId,
      snapshot.evaluationId,
      snapshot.validityGeneration,
      snapshot.payloadDigest,
      nowMs,
    );
    if (bundle === null || !this.validEvaluationDependencies(snapshot.evaluationId) || !this.cognitionBindingCurrent(snapshot.evaluationId)) return null;
    if (this.contextPolicyQaStatus(snapshot.evaluationId, bundle) !== 'QUALIFIED') return null;
    const guidanceAssetId = bundle.cognition.guidanceText === '' ? null : this.repository.guidanceAssetId(snapshot.candidateId);
    if (bundle.cognition.guidanceText !== '' && guidanceAssetId === null) return null;
    return { ...snapshot, guidanceAssetId, ...bundle.cognition };
  }

  snapshotContextPolicyForRun(nowMs: number) {
    try {
      return this.repository.transact(() => this.eligibleContextPolicy(nowMs, true));
    } catch {
      return null;
    }
  }

  frozenContextPolicy(candidateId: string, evaluationId: string, validityGeneration: number, payloadDigest: string, nowMs: number) {
    try {
      const policy = this.repository.frozenContextPolicy(this.userId, candidateId, evaluationId, validityGeneration, payloadDigest, nowMs);
      const bundle = this.repository.frozenBehaviorPolicy(this.userId, candidateId, evaluationId, validityGeneration, payloadDigest, nowMs);
      return policy !== null && bundle !== null && this.contextPolicyQaStatus(evaluationId, bundle) === 'QUALIFIED'
        ? { ...policy, qaPayloadDigest: contextQaDigest(bundle) }
        : null;
    } catch {
      return null;
    }
  }

  async qualifySuspendedContextQa(input: {
    readonly evaluationId: string;
    readonly expectedPolicyRevision: number;
    readonly signal: AbortSignal;
  }): Promise<{ readonly qualified: true }> {
    const policy = this.repository.findProgramme(this.userId);
    const state = policy === null ? null : this.repository.policyState(policy.programmeId, BEHAVIOR_POLICY_SLOT);
    if (
      policy === null ||
      !policy.canLearn ||
      state?.state !== 'SUSPENDED' ||
      state.reasonCode !== 'QA_QUALIFICATION_EXPIRED' ||
      state.revision !== input.expectedPolicyRevision ||
      state.activeEvaluationId !== input.evaluationId
    )
      throw new EvolutionCommandConflict();
    const candidate = this.repository.activationCandidate(this.userId, input.evaluationId);
    if (
      candidate === null ||
      candidate.candidateId !== state.activeCandidateId ||
      candidate.programmeId !== policy.programmeId ||
      candidate.restoreEpoch !== this.repository.currentRestoreEpoch() ||
      candidate.validUntilMs <= Date.now() ||
      !this.validEvaluationDependencies(input.evaluationId) ||
      this.contextPolicyQaStatus(input.evaluationId, BehaviorPolicyBundleSchema.parse(JSON.parse(candidate.bundleJson))) !== 'EXPIRED'
    )
      throw new EvolutionCommandConflict();
    await this.context.qualifyEvidenceAnswer({
      modelIdentityKind: 'MUTABLE_ALIAS',
      policyPayloadDigest: contextQaDigest(BehaviorPolicyBundleSchema.parse(JSON.parse(candidate.bundleJson))),
      signal: input.signal,
    });
    const current = this.repository.policyState(policy.programmeId, BEHAVIOR_POLICY_SLOT);
    if (
      current.state !== 'SUSPENDED' ||
      current.revision !== input.expectedPolicyRevision ||
      current.activeEvaluationId !== input.evaluationId ||
      !this.validEvaluationDependencies(input.evaluationId) ||
      this.contextPolicyQaStatus(input.evaluationId, BehaviorPolicyBundleSchema.parse(JSON.parse(candidate.bundleJson))) !== 'QUALIFIED'
    )
      throw new EvolutionCommandConflict();
    return { qualified: true };
  }

  resumeContext(input: { readonly commandId: string; readonly evaluationId: string; readonly expectedPolicyRevision: number }): {
    readonly candidateId: string;
    readonly approvalId: string;
    readonly policyRevision: number;
  } {
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.repository.transact(() => {
      const receipt = this.repository.commandReceipt(input.commandId);
      if (receipt !== null) {
        if (receipt.kind !== 'POLICY_RESUME' || receipt.fingerprint !== fingerprint || receipt.resultRef === null) throw new EvolutionCommandConflict();
        return JSON.parse(receipt.resultRef) as { candidateId: string; approvalId: string; policyRevision: number };
      }
      const nowMs = Date.now();
      const programme = this.repository.findProgramme(this.userId);
      if (programme === null || !programme.canLearn) throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(programme.programmeId, BEHAVIOR_POLICY_SLOT);
      if (
        policy.state !== 'SUSPENDED' ||
        policy.reasonCode !== 'QA_QUALIFICATION_EXPIRED' ||
        policy.revision !== input.expectedPolicyRevision ||
        policy.activeEvaluationId !== input.evaluationId ||
        policy.activeCandidateId === null
      )
        throw new EvolutionCommandConflict();
      const candidate = this.repository.activationCandidate(this.userId, input.evaluationId);
      if (
        candidate === null ||
        candidate.target === 'DECISION_SUPPORT_DELIVERY_V1' ||
        candidate.candidateId !== policy.activeCandidateId ||
        candidate.programmeId !== programme.programmeId ||
        candidate.restoreEpoch !== this.repository.currentRestoreEpoch() ||
        candidate.validUntilMs <= nowMs ||
        behaviorPolicyDigest(BehaviorPolicyBundleSchema.parse(JSON.parse(candidate.bundleJson))) !== candidate.payloadDigest ||
        !this.validEvaluationDependencies(input.evaluationId) ||
        this.contextPolicyQaStatus(input.evaluationId, BehaviorPolicyBundleSchema.parse(JSON.parse(candidate.bundleJson))) !== 'QUALIFIED'
      )
        throw new EvolutionCommandConflict();
      const approvalId = randomUUID();
      const approval = {
        approvalId,
        commandId: input.commandId,
        userId: this.userId,
        candidateId: candidate.candidateId,
        evaluationId: input.evaluationId,
        payloadDigest: candidate.payloadDigest,
        expectedRevisionsJson: JSON.stringify({ policy: policy.revision, evaluation: candidate.evaluationRevision, restoreEpoch: candidate.restoreEpoch }),
        previousRefJson: JSON.stringify({ candidateId: policy.previousCandidateId, evaluationId: policy.previousEvaluationId }),
        approvedAtMs: nowMs,
      };
      this.approvals.record(approval);
      this.approvals.authorizeManual(approval, approvalId);
      if (
        !this.repository.resumeContextPolicy({
          programmeId: programme.programmeId,
          evaluationId: input.evaluationId,
          candidateId: candidate.candidateId,
          expectedPolicyRevision: policy.revision,
          approvalId,
          authorizationId: approvalId,
          nowMs,
        })
      )
        throw new EvolutionCommandConflict();
      const result = { candidateId: candidate.candidateId, approvalId, policyRevision: policy.revision + 1 };
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'POLICY_RESUME',
        fingerprint,
        resultRef: JSON.stringify(result),
        nowMs,
      });
      return result;
    });
  }

  cancelEvaluation(input: { readonly commandId: string; readonly evaluationId: string; readonly expectedRevision: number }): { readonly cancelled: true } {
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.repository.transact(() => {
      const receipt = this.repository.commandReceipt(input.commandId);
      if (receipt !== null) {
        if (receipt.kind !== 'EVALUATION_CANCEL' || receipt.fingerprint !== fingerprint) throw new EvolutionCommandConflict();
        return { cancelled: true };
      }
      const programme = this.repository.findProgramme(this.userId);
      if (
        programme === null ||
        !this.repository.cancelOfflineEvaluation({
          userId: this.userId,
          evaluationId: input.evaluationId,
          expectedRevision: input.expectedRevision,
          nowMs: Date.now(),
        })
      )
        throw new EvolutionCommandConflict();
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'EVALUATION_CANCEL',
        fingerprint,
        resultRef: input.evaluationId,
        nowMs: Date.now(),
      });
      return { cancelled: true };
    });
  }

  contextPolicyTokenValid(evaluationId: string, validityGeneration: number, payloadDigest: string, nowMs: number): boolean {
    return this.repository.contextPolicyTokenValid(this.userId, evaluationId, validityGeneration, payloadDigest, nowMs);
  }

  observeFeedback(input: { readonly sourceId: string; readonly sourceRevisionId: string; readonly feedback: TaskOutcomeFeedbackV1 }): void {
    this.repository.transact(() => {
      const runs = input.feedback.runIds.map((runId) => this.agentRuntime.findRun(runId));
      if (runs.some((run) => run === null)) return;
      const first = runs[0]!;
      if (first === null) return;
      if (
        first.policyCandidateId === null ||
        first.policyEvaluationId === null ||
        first.policyPayloadDigest === null ||
        first.policyValidityGeneration === null ||
        runs.some(
          (run) =>
            run === null ||
            run.policyCandidateId !== first.policyCandidateId ||
            run.policyEvaluationId !== first.policyEvaluationId ||
            run.policyPayloadDigest !== first.policyPayloadDigest,
        )
      )
        return;
      const exposure = input.feedback.primaryExposureId === null ? null : this.agentRuntime.findExposure(input.feedback.primaryExposureId);
      if (exposure === null || !input.feedback.runIds.includes(exposure.runId) || (exposure.outcome !== 'PREPARED' && exposure.outcome !== 'EMPTY')) return;
      const programme = this.repository.findProgramme(this.userId);
      if (programme === null || !programme.canLearn) return;
      if (
        !runs.every(
          (run) =>
            run !== null &&
            this.dataLifecycle.checkEligibility({
              useKind: 'EVOLUTION_ANALYSIS',
              userId: this.userId,
              scope: exactDataUseScope({ operation: programme.programmeId, source: input.sourceId, agent: run.agentRegistrationId }),
            }).eligible,
        )
      )
        return;
      const result =
        input.feedback.contextHelpfulness === 'HARMFUL'
          ? 'HARMFUL'
          : input.feedback.contextHelpfulness === 'NOT_HELPFUL' || input.feedback.taskOutcome === 'NOT_ACHIEVED'
            ? 'NEGATIVE'
            : input.feedback.contextHelpfulness === 'HELPFUL'
              ? 'POSITIVE'
              : 'UNKNOWN';
      const budget = this.repository.frozenContextPolicy(
        this.userId,
        first.policyCandidateId,
        first.policyEvaluationId,
        first.policyValidityGeneration,
        first.policyPayloadDigest,
        Date.now(),
      );
      const resources =
        budget === null || budget.optionalBudgetPercent === 100 || exposure.contextPackIdentity === null
          ? null
          : this.context.observedSelectionResources(exposure.contextPackIdentity, exposure.runId, budget.optionalBudgetPercent);
      const reasonCode = this.repository.observeContextFeedback({
        programmeId: programme.programmeId,
        evaluationId: first.policyEvaluationId,
        candidateId: first.policyCandidateId,
        unitId: createHash('sha256')
          .update(JSON.stringify([...input.feedback.runIds].sort()))
          .digest('hex'),
        feedbackRef: input.sourceRevisionId,
        result,
        resources,
        nowMs: Date.now(),
      });
      if (reasonCode !== null) this.rollbackAfterRegression(programme.programmeId, first.policyEvaluationId, reasonCode);
    });
  }

  recordPairedJudgment(input: {
    readonly userId: string;
    readonly commandId: string;
    readonly expectedEvaluationRevision: number;
    readonly expectedJudgmentRevision: number;
    readonly judgment: PairedComparisonJudgmentV1;
  }): { readonly sourceRevisionId: string; readonly evaluationState: string } {
    if (input.userId !== this.userId) throw new EvolutionCommandConflict();
    const text = this.sourceEvidence.runFeedback.pairedJudgmentText(input.judgment);
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([input.expectedEvaluationRevision, input.expectedJudgmentRevision, text]))
      .digest('hex');
    return this.repository.transact(() => {
      const target = this.repository.pairedJudgmentTarget(this.userId, input.judgment.evaluationId, input.judgment.unitId);
      const replay = this.sourceEvidence.runFeedback.findCommand(this.userId, input.commandId);
      if (replay !== null) {
        if (replay.typedKind !== 'PAIRED_COMPARISON_V1' || replay.fingerprint !== fingerprint) {
          throw new EvolutionCommandConflict();
        }
        const state = this.repository.evaluationState(this.userId, input.judgment.evaluationId);
        if (state === null) throw new EvolutionCommandConflict();
        return { sourceRevisionId: replay.record.sourceRevisionId, evaluationState: state };
      }
      if (
        target === null ||
        !target.canLearn ||
        target.evaluationRevision !== input.expectedEvaluationRevision ||
        target.validityGeneration !== input.judgment.validityGeneration ||
        target.restoreEpoch !== this.repository.currentRestoreEpoch() ||
        target.validUntilMs <= Date.now()
      ) {
        throw new EvolutionCommandConflict();
      }
      const previous = target.judgmentRef === null ? null : this.sourceEvidence.readPairedJudgment(target.judgmentRef);
      if (target.judgmentRef !== null && (previous === null || previous.judgmentId !== input.judgment.judgmentId)) {
        throw new EvolutionCommandConflict();
      }
      const existing = this.sourceEvidence.runFeedback.findPairedJudgment(this.userId, input.judgment.judgmentId);
      if ((existing?.revisionSeq ?? 0) !== input.expectedJudgmentRevision || (existing?.record.sourceRevisionId ?? null) !== target.judgmentRef) {
        throw new EvolutionCommandConflict();
      }
      const sourceId = existing?.record.sourceId ?? this.sourceEvidence.runFeedback.allocateSourceId();
      const captureGrant = this.dataLifecycle.grantUse({
        useKind: 'USER_COMMAND_CAPTURE',
        userId: this.userId,
        scope: exactDataUseScope({ source: sourceId, operation: input.commandId }),
      });
      const source = this.sourceEvidence.runFeedback.record({
        sourceId,
        userId: this.userId,
        commandId: input.commandId,
        text,
        permissionGeneration: captureGrant.generation,
        judgmentId: input.judgment.judgmentId,
        expectedFeedbackRevision: input.expectedJudgmentRevision,
        fingerprint,
      });
      const analysisGrant = this.dataLifecycle.grantUse({
        useKind: 'EVOLUTION_ANALYSIS',
        userId: this.userId,
        scope: exactDataUseScope({ operation: target.programmeId, source: sourceId }),
      });
      this.repository.attachPairedJudgment({
        evaluationId: input.judgment.evaluationId,
        ordinal: target.ordinal,
        expectedEvaluationRevision: input.expectedEvaluationRevision,
        sourceId,
        sourceRevisionId: source.record.sourceRevisionId,
        grantId: analysisGrant.permissionId,
        grantGeneration: analysisGrant.generation,
        nowMs: Date.now(),
      });
      const summary = this.repository.evaluationSummary(this.userId, input.judgment.evaluationId);
      if (summary?.mode === 'SHADOW') {
        return { sourceRevisionId: source.record.sourceRevisionId, evaluationState: 'AWAITING_JUDGMENT' };
      }
      if (summary?.target !== 'CONTEXT_SELECTION_V1' && summary?.target !== 'COGNITION_GUIDANCE_V1' && summary?.target !== 'SAPILUME_LLM_ROUTE_V1')
        throw new EvolutionCommandConflict();
      const judged = this.repository.evaluationJudgmentRows(input.judgment.evaluationId).map((row) => {
        const judgment = row.judgmentRef === null ? null : this.sourceEvidence.readPairedJudgment(row.judgmentRef);
        if (
          row.judgmentRef !== null &&
          (judgment === null ||
            judgment.evaluationId !== input.judgment.evaluationId ||
            judgment.unitId !== row.unitId ||
            judgment.validityGeneration !== target.validityGeneration)
        ) {
          throw new EvolutionCommandConflict();
        }
        return { row, choice: judgment?.choice ?? null };
      });
      const calibration = pairedCalibration(
        this.repository.candidatePrediction(input.judgment.evaluationId),
        judged.map(({ row, choice }) => ({ split: row.split, choice, leftArm: row.leftArm })),
      );
      const purposes = this.repository.modelRouteReadiness(input.judgment.evaluationId);
      const routeGates =
        purposes.length === 0
          ? null
          : (() => {
              if (purposes.length === 0 || purposes.some((purpose) => purpose.trainingReady < 8 || purpose.verificationReady < 4 || purpose.failureCount > 0))
                throw new EvolutionCommandConflict();
              return purposes.map((purpose) => {
                const consumer =
                  purpose.purpose === 'COGNITION_INTERPRETATION'
                    ? 'MODEL_ROUTE_INTERPRETATION'
                    : purpose.purpose === 'COGNITION_CONSOLIDATION'
                      ? 'MODEL_ROUTE_CONSOLIDATION'
                      : 'MODEL_ROUTE_QA';
                return {
                  purpose: purpose.purpose,
                  ...assessGuidanceJudgments(
                    judged
                      .filter(({ row }) => row.consumer === consumer)
                      .map(({ row, choice }) => {
                        if (row.leftArm === null || row.baselineResultJson === null || row.candidateResultJson === null) throw new EvolutionCommandConflict();
                        return { split: row.split, choice, leftArm: row.leftArm };
                      }),
                  ),
                };
              });
            })();
      const routeState =
        routeGates === null
          ? null
          : routeGates.some((gate) => gate.state === 'PENDING')
            ? 'PENDING'
            : routeGates.some((gate) => gate.state === 'FAIL')
              ? 'FAIL'
              : routeGates.some((gate) => gate.state === 'INSUFFICIENT')
                ? 'INSUFFICIENT'
                : 'PASS';
      if (summary.target === 'SAPILUME_LLM_ROUTE_V1') {
        if (routeState === null) throw new EvolutionCommandConflict();
        const state = routeState;
        if (state !== 'PENDING')
          this.repository.settleEvaluationJudgments(input.judgment.evaluationId, state, JSON.stringify({ purposes: routeGates, calibration }), Date.now());
        return { sourceRevisionId: source.record.sourceRevisionId, evaluationState: state === 'PENDING' ? 'AWAITING_JUDGMENT' : state };
      }
      const contextRows = judged.filter(({ row }) => row.consumer === 'CONTEXT');
      const guidanceRows = judged.filter(({ row }) => row.consumer === 'CG_GUIDANCE');
      const contextGate =
        contextRows.length === 0
          ? null
          : assessContextJudgments(
              contextRows.map(({ row, choice }) => {
                const baseline = row.baselineResultJson === null ? null : (JSON.parse(row.baselineResultJson) as { ordinaryChars: number });
                const candidate = row.candidateResultJson === null ? null : (JSON.parse(row.candidateResultJson) as { ordinaryChars: number });
                return {
                  split: row.split,
                  choice,
                  leftArm: row.leftArm,
                  baselineChars: baseline?.ordinaryChars ?? null,
                  candidateChars: candidate?.ordinaryChars ?? null,
                };
              }),
              this.repository.contextJudgmentObjective(input.judgment.evaluationId),
            );
      const guidanceGate =
        guidanceRows.length === 0
          ? null
          : assessGuidanceJudgments(
              guidanceRows.map(({ row, choice }) => {
                if (row.leftArm === null || row.baselineResultJson === null || row.candidateResultJson === null) throw new EvolutionCommandConflict();
                return { split: row.split, choice, leftArm: row.leftArm };
              }),
            );
      if (contextGate === null && guidanceGate === null && routeState === null) throw new EvolutionCommandConflict();
      const baseGate =
        contextGate === null
          ? guidanceGate
          : guidanceGate === null
            ? contextGate
            : {
                state:
                  contextGate.state === 'PENDING' || guidanceGate.state === 'PENDING'
                    ? ('PENDING' as const)
                    : contextGate.state === 'FAIL' || guidanceGate.state === 'FAIL'
                      ? ('FAIL' as const)
                      : contextGate.state === 'INSUFFICIENT' || guidanceGate.state === 'INSUFFICIENT'
                        ? ('INSUFFICIENT' as const)
                        : ('PASS' as const),
                reasonCode: 'BUNDLE_REQUALIFICATION',
                context: contextGate,
                guidance: guidanceGate,
              };
      const gate =
        routeState === null
          ? baseGate!
          : {
              state: [baseGate?.state, routeState].includes('PENDING')
                ? ('PENDING' as const)
                : [baseGate?.state, routeState].includes('FAIL')
                  ? ('FAIL' as const)
                  : [baseGate?.state, routeState].includes('INSUFFICIENT')
                    ? ('INSUFFICIENT' as const)
                    : ('PASS' as const),
              reasonCode: 'BUNDLE_REQUALIFICATION',
              context: contextGate,
              guidance: guidanceGate,
              purposes: routeGates,
            };
      if (gate.state !== 'PENDING') {
        this.repository.settleEvaluationJudgments(input.judgment.evaluationId, gate.state, JSON.stringify({ ...gate, calibration }), Date.now());
      }
      return { sourceRevisionId: source.record.sourceRevisionId, evaluationState: gate.state === 'PENDING' ? 'AWAITING_JUDGMENT' : gate.state };
    });
  }

  recordAcceptabilityJudgment(input: {
    readonly userId: string;
    readonly commandId: string;
    readonly expectedEvaluationRevision: number;
    readonly expectedJudgmentRevision: number;
    readonly judgment: AcceptabilityJudgmentV1;
  }): { readonly sourceRevisionId: string; readonly evaluationState: string } {
    if (input.userId !== this.userId) throw new EvolutionCommandConflict();
    const text = this.sourceEvidence.runFeedback.acceptabilityJudgmentText(input.judgment);
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([input.expectedEvaluationRevision, input.expectedJudgmentRevision, text]))
      .digest('hex');
    return this.repository.transact(() => {
      const replay = this.sourceEvidence.runFeedback.findCommand(this.userId, input.commandId);
      if (replay !== null) {
        if (replay.typedKind !== 'ACCEPTABILITY_V1' || replay.fingerprint !== fingerprint) throw new EvolutionCommandConflict();
        const state = this.repository.evaluationState(this.userId, input.judgment.evaluationId);
        if (state === null) throw new EvolutionCommandConflict();
        return { sourceRevisionId: replay.record.sourceRevisionId, evaluationState: state };
      }
      const target = this.repository.acceptabilityJudgmentTarget(this.userId, input.judgment.evaluationId, input.judgment.unitId);
      if (
        target === null ||
        !target.canLearn ||
        target.evaluationRevision !== input.expectedEvaluationRevision ||
        target.validityGeneration !== input.judgment.validityGeneration ||
        target.restoreEpoch !== this.repository.currentRestoreEpoch() ||
        target.validUntilMs <= Date.now()
      ) {
        throw new EvolutionCommandConflict();
      }
      const previous = target.judgmentRef === null ? null : this.sourceEvidence.readAcceptabilityJudgment(target.judgmentRef);
      if (target.judgmentRef !== null && (previous === null || previous.judgmentId !== input.judgment.judgmentId)) {
        throw new EvolutionCommandConflict();
      }
      const existing = this.sourceEvidence.runFeedback.findAcceptabilityJudgment(this.userId, input.judgment.judgmentId);
      if ((existing?.revisionSeq ?? 0) !== input.expectedJudgmentRevision || (existing?.record.sourceRevisionId ?? null) !== target.judgmentRef)
        throw new EvolutionCommandConflict();
      const sourceId = existing?.record.sourceId ?? this.sourceEvidence.runFeedback.allocateSourceId();
      const captureGrant = this.dataLifecycle.grantUse({
        useKind: 'USER_COMMAND_CAPTURE',
        userId: this.userId,
        scope: exactDataUseScope({ source: sourceId, operation: input.commandId }),
      });
      const source = this.sourceEvidence.runFeedback.record({
        sourceId,
        userId: this.userId,
        commandId: input.commandId,
        text,
        permissionGeneration: captureGrant.generation,
        acceptabilityJudgmentId: input.judgment.judgmentId,
        expectedFeedbackRevision: input.expectedJudgmentRevision,
        fingerprint,
      });
      const analysisGrant = this.dataLifecycle.grantUse({
        useKind: 'EVOLUTION_ANALYSIS',
        userId: this.userId,
        scope: exactDataUseScope({ operation: target.programmeId, source: sourceId }),
      });
      this.repository.attachAcceptabilityJudgment({
        evaluationId: input.judgment.evaluationId,
        ordinal: target.ordinal,
        expectedEvaluationRevision: input.expectedEvaluationRevision,
        sourceId,
        sourceRevisionId: source.record.sourceRevisionId,
        grantId: analysisGrant.permissionId,
        grantGeneration: analysisGrant.generation,
        nowMs: Date.now(),
      });
      const gate = assessContextAcceptability(
        this.repository.evaluationJudgmentRows(input.judgment.evaluationId).flatMap((row) => {
          if (row.consumer === 'NUDGE') return [];
          const judgment = row.judgmentRef === null ? null : this.sourceEvidence.readAcceptabilityJudgment(row.judgmentRef);
          if (
            row.judgmentRef !== null &&
            (judgment === null ||
              judgment.evaluationId !== input.judgment.evaluationId ||
              judgment.unitId !== row.unitId ||
              judgment.validityGeneration !== target.validityGeneration)
          ) {
            throw new EvolutionCommandConflict();
          }
          return [{ groupId: row.groupId, consumer: row.consumer, choice: judgment?.choice ?? null, ready: row.candidateResultJson !== null }];
        }),
      );
      if (gate.state !== 'PENDING') {
        this.repository.settleEvaluationJudgments(input.judgment.evaluationId, gate.state, JSON.stringify(gate), Date.now());
      }
      return { sourceRevisionId: source.record.sourceRevisionId, evaluationState: gate.state === 'PENDING' ? 'AWAITING_JUDGMENT' : gate.state };
    });
  }
}
