import type { OwnerWorkClaim, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import {
  assessCapabilityProtocol,
  type CapabilityArm,
  type CapabilityCaseIdentity,
  type CapabilityProtocol,
  type CapabilityTrial,
} from './capability-evaluation-protocol.js';
import type { CapabilityTrialExecution } from './capability-trial-execution.js';
import type { LearningMethodEvaluation } from './learning-method-evaluation.js';

interface CapabilityEvaluationWorkRepository {
  transact<T>(operation: () => T): T;
  claimCapabilityEvaluation(nowMs: number): OwnerWorkClaim | null;
  recoverCapabilityEvaluationClaims(nowMs: number): number;
  renewEvaluationClaim(workId: string, claimToken: string, leaseUntilMs: number): boolean;
  capabilityEvaluationForClaim(claim: OwnerWorkClaim): string | null;
  releaseCapabilityEvaluation(claim: OwnerWorkClaim): void;
  capabilityProtocol(evaluationId: string): CapabilityProtocol | null;
  learningMethodProtocol(evaluationId: string): import('./learning-method-protocol.js').LearningMethodProtocol | null;
  isLearningMethodTrainingLeaf(evaluationId: string): boolean;
  capabilityCaseIdentities(evaluationId: string): readonly CapabilityCaseIdentity[];
  capabilityTrials(evaluationId: string): readonly CapabilityTrial[];
  capabilityProtocolUsage(evaluationId: string): { modelCalls: number; tokens: number | null; elapsedMs: number };
  settleCapabilityProtocol(claim: OwnerWorkClaim, state: 'PASS' | 'FAIL' | 'INSUFFICIENT' | 'INVALIDATED', result: unknown): void;
}

export function capabilityEvaluationSequence(protocol: CapabilityProtocol, cases: readonly CapabilityCaseIdentity[]) {
  const sequence: { caseId: string; arm: CapabilityArm; repeatIndex: number }[] = [];
  for (const item of cases.filter((row) => row.split === 'TRAINING')) sequence.push({ caseId: item.caseId, arm: 'C', repeatIndex: 0 });
  const orders: readonly (readonly CapabilityArm[])[] = [
    ['A', 'B', 'C'],
    ['B', 'C', 'A'],
    ['C', 'A', 'B'],
  ];
  for (const [group, item] of cases.filter((row) => row.split === 'VERIFICATION').entries()) {
    for (let repeatIndex = 0; repeatIndex < 3; repeatIndex += 1) {
      for (const arm of orders[group % 3]!) if (repeatIndex < protocol.repeats[arm]) sequence.push({ caseId: item.caseId, arm, repeatIndex });
      if (repeatIndex < protocol.repeats.ABLATION) sequence.push({ caseId: item.caseId, arm: 'ABLATION', repeatIndex });
    }
  }
  for (const item of cases.filter((row) => row.split === 'CONFIRMATION'))
    for (let repeatIndex = 0; repeatIndex < protocol.repeats.C; repeatIndex += 1) sequence.push({ caseId: item.caseId, arm: 'C', repeatIndex });
  return sequence;
}

/** Fixed comparisons are dispatched once, in rotating arm order, through the ordinary Action owner. */
export class CapabilityEvaluationWork implements OwnerWorkParticipant {
  readonly participantId = 'evolution-capability-evaluation';
  readonly lane = 'MAINTENANCE' as const;
  constructor(
    private readonly repository: CapabilityEvaluationWorkRepository,
    private readonly trials: CapabilityTrialExecution,
    private readonly learning: { revise(evaluationId: string, failureCode: string): void; holdEvaluation(evaluationId: string): void },
    private readonly onQualified: (evaluationId: string) => void,
    private readonly learningMethods: LearningMethodEvaluation,
  ) {}
  recoverExpiredClaims(nowMs: number) {
    return this.repository.recoverCapabilityEvaluationClaims(nowMs);
  }
  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    if (limit < 1) return [];
    const claim = this.repository.claimCapabilityEvaluation(nowMs);
    return claim === null ? [] : [claim];
  }
  renewClaim(claim: OwnerWorkClaim, untilMs: number) {
    return claim.ownerId === this.participantId && this.repository.renewEvaluationClaim(claim.workId, claim.claimToken, untilMs);
  }
  executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    this.repository.transact(() => {
      const evaluationId = this.repository.capabilityEvaluationForClaim(claim);
      if (signal.aborted || claim.ownerId !== this.participantId || evaluationId === null) throw new Error('CAPABILITY_EVALUATION_CLAIM_STALE');
      if (this.repository.learningMethodProtocol(evaluationId) !== null) {
        this.learningMethods.execute(claim, signal);
        return;
      }
      const protocol = this.repository.capabilityProtocol(evaluationId);
      if (protocol === null || !this.trials.evaluationCurrent(evaluationId)) {
        this.repository.settleCapabilityProtocol(claim, 'INVALIDATED', { reasonCode: 'CAPABILITY_EVALUATION_DEPENDENCY_CHANGED' });
        return;
      }
      const cases = this.repository.capabilityCaseIdentities(evaluationId);
      const results = this.repository.capabilityTrials(evaluationId);
      const completed = new Set(results.map((row) => `${row.caseId}/${row.arm}/${row.repeatIndex}`));
      const usage = this.repository.capabilityProtocolUsage(evaluationId);
      if (usage.tokens === null || results.some((row) => row.score === null)) {
        this.repository.settleCapabilityProtocol(claim, 'INSUFFICIENT', {
          state: 'INCONCLUSIVE',
          reasonCode: usage.tokens === null ? 'UNKNOWN_USAGE' : 'UNAVAILABLE_TRIAL',
          usage,
          verificationGroups: 20,
          confirmationGroups: 10,
          completedTrials: results.length,
        });
        this.learning.holdEvaluation(evaluationId);
        return;
      }
      if (
        usage.modelCalls > protocol.budget.maxModelCalls ||
        (usage.tokens !== null && usage.tokens > protocol.budget.maxTokens) ||
        usage.elapsedMs > protocol.budget.maxElapsedMs
      ) {
        this.repository.settleCapabilityProtocol(claim, 'FAIL', { reasonCode: 'PROTOCOL_BUDGET_EXCEEDED', usage });
        this.learning.holdEvaluation(evaluationId);
        return;
      }
      const trainingIds = new Set(cases.filter((row) => row.split === 'TRAINING').map((row) => row.caseId));
      const training = results.filter((row) => trainingIds.has(row.caseId));
      if (
        training.length === 8 &&
        (training.some((row) => row.criticalFailure) || training.reduce((total, row) => total + row.score!, 0) / 8 < protocol.minimumTrainingScore)
      ) {
        this.repository.settleCapabilityProtocol(claim, 'FAIL', {
          reasonCode: 'TRAINING_FAILED',
          usage,
          trainingGroups: 8,
          correctTrainingGroups: training.filter((row) => row.score === 1).length,
        });
        this.learning.revise(evaluationId, 'TRAINING_FAILED');
        return;
      }
      const sequence = capabilityEvaluationSequence(protocol, cases);
      if (training.length === 8 && this.repository.isLearningMethodTrainingLeaf(evaluationId)) {
        this.repository.settleCapabilityProtocol(claim, 'PASS', { state: 'TRAINING_ONLY', trainingGroups: 8, usage });
        return;
      }
      const next = sequence.find((item) => !completed.has(`${item.caseId}/${item.arm}/${item.repeatIndex}`));
      if (next !== undefined) {
        this.trials.issueTrial({ evaluationId, ...next });
        this.repository.releaseCapabilityEvaluation(claim);
        return;
      }
      const result = assessCapabilityProtocol(
        protocol,
        cases,
        results.filter((row) => !trainingIds.has(row.caseId)),
      );
      const state = result.state === 'QUALIFIED' || result.state === 'EFFICIENCY' ? 'PASS' : result.state === 'REJECTED' ? 'FAIL' : 'INSUFFICIENT';
      this.repository.settleCapabilityProtocol(claim, state, { ...result, usage });
      if (state !== 'PASS') this.learning.holdEvaluation(evaluationId);
      else this.onQualified(evaluationId);
    });
    return Promise.resolve();
  }
  failClaim(claim: OwnerWorkClaim, failure: { errorCode: string }): void {
    if (claim.ownerId !== this.participantId) return;
    this.repository.transact(() => {
      if (this.repository.capabilityEvaluationForClaim(claim) !== null)
        this.repository.settleCapabilityProtocol(claim, 'INSUFFICIENT', { reasonCode: failure.errorCode });
    });
  }
}
