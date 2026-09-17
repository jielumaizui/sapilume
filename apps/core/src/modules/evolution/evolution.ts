import { createHash, randomUUID } from 'node:crypto';
import type { OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { TaskOutcomeFeedbackV1 } from '../source-evidence/task-outcome-feedback.js';
import type { PairedComparisonJudgmentV1 } from '../source-evidence/paired-comparison-judgment.js';
import type { AcceptabilityJudgmentV1 } from '../source-evidence/acceptability-judgment.js';
import { BASELINE_BEHAVIOR_BUNDLE, BehaviorPolicyBundleSchema, behaviorPolicyDigest, type BehaviorPolicyBundle } from './behavior-policy.js';
import type { EvolutionRepository } from './evolution-persistence-contract.js';
import { assessContextJudgments } from './context-evaluation-gate.js';
import { assessContextAcceptability } from './context-acceptability-gate.js';
import { EvolutionCommandConflict } from './evolution-comparison.js';
import { EvolutionWork } from './evolution-work.js';
import { EvolutionModelWork } from './evolution-model-work.js';

export { EvolutionCommandConflict } from './evolution-comparison.js';

export class Evolution extends EvolutionWork implements OwnerWorkParticipant {
  modelWork(): EvolutionModelWork {
    return new EvolutionModelWork(
      this.repository,
      this.sourceEvidence,
      this.agentRuntime,
      this.context,
      this.dataLifecycle,
      this.userId,
      this.approvals,
      this.configurationCatalog,
    );
  }

  activeContextPolicy(nowMs: number) {
    return this.eligibleContextPolicy(nowMs, false);
  }

  snapshotContextPolicyForRun(nowMs: number) {
    return this.repository.transact(() => this.eligibleContextPolicy(nowMs, true));
  }

  frozenContextPolicy(candidateId: string, evaluationId: string, validityGeneration: number, payloadDigest: string, nowMs: number) {
    const policy = this.repository.frozenContextPolicy(this.userId, candidateId, evaluationId, validityGeneration, payloadDigest, nowMs);
    return policy !== null && this.contextPolicyQaReady(evaluationId, payloadDigest) ? policy : null;
  }

  async qualifySuspendedContextQa(input: {
    readonly evaluationId: string;
    readonly expectedPolicyRevision: number;
    readonly signal: AbortSignal;
  }): Promise<{ readonly qualified: true }> {
    const policy = this.repository.findProgramme(this.userId);
    const state = policy === null ? null : this.repository.policyState(policy.programmeId);
    if (
      policy === null ||
      !policy.enabled ||
      state?.state !== 'SUSPENDED' ||
      state.reasonCode !== 'QA_QUALIFICATION_EXPIRED' ||
      state.revision !== input.expectedPolicyRevision ||
      state.activeEvaluationId !== input.evaluationId
    )
      throw new EvolutionCommandConflict();
    const candidate = this.repository.contextActivationCandidate(this.userId, input.evaluationId);
    if (
      candidate === null ||
      candidate.candidateId !== state.activeCandidateId ||
      candidate.programmeId !== policy.programmeId ||
      candidate.restoreEpoch !== this.repository.currentRestoreEpoch() ||
      candidate.validUntilMs <= Date.now() ||
      !this.validEvaluationDependencies(input.evaluationId) ||
      this.candidateQaStatus(input.evaluationId, candidate.payloadDigest) !== 'EXPIRED'
    )
      throw new EvolutionCommandConflict();
    await this.context.qualifyEvidenceAnswer({
      modelIdentityKind: 'MUTABLE_ALIAS',
      policyPayloadDigest: candidate.payloadDigest,
      signal: input.signal,
    });
    const current = this.repository.policyState(policy.programmeId);
    if (
      current.state !== 'SUSPENDED' ||
      current.revision !== input.expectedPolicyRevision ||
      current.activeEvaluationId !== input.evaluationId ||
      !this.validEvaluationDependencies(input.evaluationId) ||
      this.candidateQaStatus(input.evaluationId, candidate.payloadDigest) !== 'QUALIFIED'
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
      if (programme === null || !programme.enabled) throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(programme.programmeId);
      if (
        policy.state !== 'SUSPENDED' ||
        policy.reasonCode !== 'QA_QUALIFICATION_EXPIRED' ||
        policy.revision !== input.expectedPolicyRevision ||
        policy.activeEvaluationId !== input.evaluationId ||
        policy.activeCandidateId === null
      )
        throw new EvolutionCommandConflict();
      const candidate = this.repository.contextActivationCandidate(this.userId, input.evaluationId);
      if (
        candidate === null ||
        candidate.candidateId !== policy.activeCandidateId ||
        candidate.programmeId !== programme.programmeId ||
        candidate.restoreEpoch !== this.repository.currentRestoreEpoch() ||
        candidate.validUntilMs <= nowMs ||
        behaviorPolicyDigest(BehaviorPolicyBundleSchema.parse(JSON.parse(candidate.bundleJson))) !== candidate.payloadDigest ||
        !this.validEvaluationDependencies(input.evaluationId) ||
        this.candidateQaStatus(input.evaluationId, candidate.payloadDigest) !== 'QUALIFIED'
      )
        throw new EvolutionCommandConflict();
      const approvalId = randomUUID();
      this.approvals.record({
        approvalId,
        commandId: input.commandId,
        userId: this.userId,
        candidateId: candidate.candidateId,
        evaluationId: input.evaluationId,
        payloadDigest: candidate.payloadDigest,
        expectedRevisionsJson: JSON.stringify({ policy: policy.revision, evaluation: candidate.evaluationRevision, restoreEpoch: candidate.restoreEpoch }),
        previousRefJson: JSON.stringify({ candidateId: policy.previousCandidateId, evaluationId: policy.previousEvaluationId }),
        approvedAtMs: nowMs,
      });
      if (
        !this.repository.resumeContextPolicy({
          programmeId: programme.programmeId,
          evaluationId: input.evaluationId,
          candidateId: candidate.candidateId,
          expectedPolicyRevision: policy.revision,
          approvalId,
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
      if (programme === null || !programme.enabled) return;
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

  private rollbackAfterRegression(programmeId: string, evaluationId: string, reasonCode: string): void {
    const policy = this.repository.policyState(programmeId);
    if (policy.activeEvaluationId !== evaluationId || policy.state !== 'ACTIVE') return;
    const previous = this.validPreviousContextPolicy(policy);
    this.repository.rollbackContextPolicy({
      programmeId,
      expectedEvaluationId: evaluationId,
      previous,
      reasonCode: policy.previousEvaluationId !== null && previous === null ? `${reasonCode}:PREVIOUS_POLICY_UNAVAILABLE` : reasonCode,
      nowMs: Date.now(),
    });
  }

  private validPreviousContextPolicy(policy: ReturnType<EvolutionRepository['policyState']>): {
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly approvalId: string;
  } | null {
    const prior = policy.previousEvaluationId === null ? null : this.repository.contextActivationCandidate(this.userId, policy.previousEvaluationId);
    return prior !== null &&
      policy.previousEvaluationId !== policy.activeEvaluationId &&
      policy.previousCandidateId === prior.candidateId &&
      policy.previousApprovalId !== null &&
      prior.restoreEpoch === this.repository.currentRestoreEpoch() &&
      prior.validUntilMs > Date.now() &&
      this.validEvaluationDependencies(policy.previousEvaluationId!)
      ? { candidateId: prior.candidateId, evaluationId: policy.previousEvaluationId!, approvalId: policy.previousApprovalId }
      : null;
  }

  rollbackContext(input: { readonly commandId: string; readonly expectedPolicyRevision: number }): {
    readonly state: 'PREVIOUS' | 'BASELINE';
    readonly policyRevision: number;
    readonly reasonCode: string;
  } {
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId);
      if (programme === null) throw new EvolutionCommandConflict();
      const safetyReplay = this.repository.rollbackSafetyReceipt(programme.programmeId, input.commandId);
      if (safetyReplay !== null) {
        if (safetyReplay.fingerprint !== fingerprint) throw new EvolutionCommandConflict();
        return JSON.parse(safetyReplay.resultJson) as { state: 'PREVIOUS' | 'BASELINE'; policyRevision: number; reasonCode: string };
      }
      if (!programme.enabled || this.repository.commandReceipt(input.commandId) !== null) throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(programme.programmeId);
      if (policy.state !== 'ACTIVE' || policy.activeEvaluationId === null || policy.revision !== input.expectedPolicyRevision)
        throw new EvolutionCommandConflict();
      const previous = this.validPreviousContextPolicy(policy);
      const reasonCode = policy.previousEvaluationId !== null && previous === null ? 'USER_ROLLBACK:PREVIOUS_POLICY_UNAVAILABLE' : 'USER_ROLLBACK';
      const nowMs = Date.now();
      this.repository.invalidateContextEvaluation(policy.activeEvaluationId, 'USER_ROLLBACK', nowMs);
      const shadow = this.repository.currentShadow(programme.programmeId);
      if (shadow !== null)
        this.repository.cancelContextShadow({
          programmeId: programme.programmeId,
          shadowId: shadow.shadowId,
          reasonCode: 'BASELINE_CHANGED',
          nowMs,
        });
      const state = this.repository.rollbackContextPolicy({
        programmeId: programme.programmeId,
        expectedEvaluationId: policy.activeEvaluationId,
        previous,
        reasonCode,
        nowMs,
      });
      if (state === 'STALE') throw new EvolutionCommandConflict();
      const result = { state, policyRevision: policy.revision + 1, reasonCode };
      this.repository.recordRollbackSafetyReceipt({
        programmeId: programme.programmeId,
        policyRevision: result.policyRevision,
        commandId: input.commandId,
        fingerprint,
        resultJson: JSON.stringify(result),
      });
      return result;
    });
  }

  activateContext(input: {
    readonly commandId: string;
    readonly evaluationId: string;
    readonly expectedProgrammeRevision: number;
    readonly expectedEvaluationRevision: number;
    readonly expectedPolicyRevision: number;
  }): { readonly candidateId: string; readonly approvalId: string; readonly policyRevision: number } {
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.repository.transact(() => {
      const receipt = this.repository.commandReceipt(input.commandId);
      if (receipt !== null) {
        if (receipt.kind !== 'ACTIVATE' || receipt.fingerprint !== fingerprint || receipt.resultRef === null) {
          throw new EvolutionCommandConflict();
        }
        return JSON.parse(receipt.resultRef) as { candidateId: string; approvalId: string; policyRevision: number };
      }
      const nowMs = Date.now();
      const candidate = this.repository.contextActivationCandidate(this.userId, input.evaluationId);
      if (
        candidate === null ||
        candidate.programmeRevision !== input.expectedProgrammeRevision ||
        candidate.evaluationRevision !== input.expectedEvaluationRevision ||
        candidate.restoreEpoch !== this.repository.currentRestoreEpoch() ||
        candidate.validUntilMs <= nowMs
      ) {
        throw new EvolutionCommandConflict();
      }
      const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(candidate.bundleJson));
      const expectedBundle: BehaviorPolicyBundle = {
        ...BASELINE_BEHAVIOR_BUNDLE,
        context: bundle.context,
      };
      if (JSON.stringify(bundle) !== JSON.stringify(expectedBundle) || behaviorPolicyDigest(bundle) !== candidate.payloadDigest)
        throw new EvolutionCommandConflict();
      const policy = this.repository.policyState(candidate.programmeId);
      if (
        policy.revision !== input.expectedPolicyRevision ||
        policy.revision !== candidate.baselinePolicyRevision ||
        policy.activeEvaluationId === input.evaluationId
      )
        throw new EvolutionCommandConflict();
      if (candidate.intent === 'REQUALIFY_SUSPENDED') {
        if (
          policy.state !== 'SUSPENDED' ||
          policy.activeCandidateId !== candidate.candidateId ||
          policy.activeEvaluationId !== candidate.suspendedEvaluationId ||
          candidate.baselineCandidateId !== null
        )
          throw new EvolutionCommandConflict();
      } else if (policy.activeCandidateId !== candidate.baselineCandidateId) throw new EvolutionCommandConflict();
      if (
        candidate.intent === 'RENEW_ACTIVE' &&
        (policy.state !== 'ACTIVE' || policy.activeEvaluationId !== candidate.baselineEvaluationId || policy.activeCandidateId !== candidate.candidateId)
      )
        throw new EvolutionCommandConflict();
      if (!this.candidateQaReady(input.evaluationId, candidate.payloadDigest)) throw new EvolutionCommandConflict();
      if (!this.validEvaluationDependencies(input.evaluationId)) throw new EvolutionCommandConflict();
      const approvalId = randomUUID();
      this.approvals.record({
        approvalId,
        commandId: input.commandId,
        userId: this.userId,
        candidateId: candidate.candidateId,
        evaluationId: input.evaluationId,
        payloadDigest: candidate.payloadDigest,
        expectedRevisionsJson: JSON.stringify({
          programme: input.expectedProgrammeRevision,
          evaluation: input.expectedEvaluationRevision,
          policy: input.expectedPolicyRevision,
          restoreEpoch: candidate.restoreEpoch,
        }),
        previousRefJson: JSON.stringify({
          candidateId: policy.state === 'ACTIVE' ? policy.activeCandidateId : null,
          evaluationId: policy.state === 'ACTIVE' ? policy.activeEvaluationId : null,
        }),
        approvedAtMs: nowMs,
      });
      const shadow = this.repository.currentShadow(candidate.programmeId);
      if (shadow !== null)
        this.repository.cancelContextShadow({
          programmeId: candidate.programmeId,
          shadowId: shadow.shadowId,
          reasonCode: 'BASELINE_CHANGED',
          nowMs,
        });
      const policyRevision =
        candidate.intent === 'RENEW_ACTIVE'
          ? this.repository.renewContextPolicy({
              programmeId: candidate.programmeId,
              expectedPolicyRevision: input.expectedPolicyRevision,
              candidateId: candidate.candidateId,
              baselineEvaluationId: candidate.baselineEvaluationId!,
              evaluationId: input.evaluationId,
              approvalId,
              nowMs,
            })
          : this.repository.activateContextPolicy({
              programmeId: candidate.programmeId,
              expectedPolicyRevision: input.expectedPolicyRevision,
              candidateId: candidate.candidateId,
              evaluationId: input.evaluationId,
              approvalId,
              nowMs,
            });
      const result = { candidateId: candidate.candidateId, approvalId, policyRevision };
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: candidate.programmeId,
        kind: 'ACTIVATE',
        fingerprint,
        resultRef: JSON.stringify(result),
        nowMs,
      });
      return result;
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
        !target.enabled ||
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
      if (this.repository.evaluationSummary(this.userId, input.judgment.evaluationId)?.mode === 'SHADOW') {
        return { sourceRevisionId: source.record.sourceRevisionId, evaluationState: 'AWAITING_JUDGMENT' };
      }
      const gate = assessContextJudgments(
        this.repository.contextJudgmentRows(input.judgment.evaluationId).map((row) => {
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
          const baseline = row.baselineResultJson === null ? null : (JSON.parse(row.baselineResultJson) as { ordinaryChars: number });
          const candidate = row.candidateResultJson === null ? null : (JSON.parse(row.candidateResultJson) as { ordinaryChars: number });
          return {
            split: row.split,
            choice: judgment?.choice ?? null,
            leftArm: row.leftArm,
            baselineChars: baseline?.ordinaryChars ?? null,
            candidateChars: candidate?.ordinaryChars ?? null,
          };
        }),
        this.repository.contextJudgmentObjective(input.judgment.evaluationId),
      );
      if (gate.state !== 'PENDING') {
        this.repository.settleContextJudgments(input.judgment.evaluationId, gate.state, JSON.stringify(gate), Date.now());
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
        !target.enabled ||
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
        this.repository.contextJudgmentRows(input.judgment.evaluationId).map((row) => {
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
          return { groupId: row.groupId, choice: judgment?.choice ?? null, ready: row.candidateResultJson !== null };
        }),
      );
      if (gate.state !== 'PENDING') {
        this.repository.settleContextJudgments(input.judgment.evaluationId, gate.state, JSON.stringify(gate), Date.now());
      }
      return { sourceRevisionId: source.record.sourceRevisionId, evaluationState: gate.state === 'PENDING' ? 'AWAITING_JUDGMENT' : gate.state };
    });
  }
}
