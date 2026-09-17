import type { BehaviorPolicyBundle } from './behavior-policy.js';
import type { RetryComparison } from './cognition-retry-comparison.js';
import type { EvolutionDependency } from './evolution-evidence-contract.js';
import type { CognitionRenewalInput, CognitionRequalificationInput } from './evolution-renewal-contract.js';

export interface EvolutionRetryRepository {
  freezeCognitionRequalification(input: CognitionRequalificationInput): void;
  freezeCognitionRenewal(input: CognitionRenewalInput): void;
  retryShadowSource(
    userId: string,
    candidateId: string,
  ): {
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number | null;
  } | null;
  startRetryShadow(input: {
    readonly shadowId: string;
    readonly programmeId: string;
    readonly candidateId: string;
    readonly sourceEvaluationId: string;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
  }): void;
  captureRetryShadowPrepared(input: {
    readonly programmeId: string;
    readonly operationId: string;
    readonly policyCandidateId: string | null;
    readonly policyEvaluationId: string | null;
    readonly nowMs: number;
  }): void;
  retryShadowState(programmeId: string): {
    readonly shadowId: string;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly cursor: number;
    readonly pendingOperationIds: readonly string[];
    readonly baselineCap: number;
    readonly candidateCap: number;
    readonly profileBindingDigest: string;
    readonly guidanceAssetId: string | null;
  } | null;
  recordRetryShadowTrace(input: {
    readonly shadowId: string;
    readonly previousCursor: number;
    readonly terminalSeq: number;
    readonly operationId: string;
    readonly terminalAtMs: number;
    readonly comparison: RetryComparison | null;
    readonly dependencies: readonly EvolutionDependency[];
  }): boolean;
  cognitionRetryHistory(programmeId: string): {
    readonly latestOperationIds: readonly string[];
    readonly verificationOperationIds: readonly string[];
  };
  freezeCognitionRetryEvaluation(input: {
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly programmeId: string;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
    readonly baselineBundle: BehaviorPolicyBundle;
    readonly contextQaEvaluationId: string | null;
    readonly candidateCap: 1 | 2 | 3;
    readonly baselineCap: number;
    readonly userMaxRounds: number;
    readonly profileBindingDigest: string;
    readonly gate: ReturnType<typeof import('./cognition-retry-gate.js').assessCognitionRetryBudget>;
    readonly units: readonly {
      readonly operationId: string;
      readonly groupId: string;
      readonly split: 'TRAINING' | 'VERIFICATION';
      readonly comparison: RetryComparison;
      readonly terminalAtMs: number;
    }[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void;
}
