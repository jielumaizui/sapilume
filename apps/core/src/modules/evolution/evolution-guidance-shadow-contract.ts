import type { EvolutionDependency } from './evolution-evidence-contract.js';

export interface EvolutionGuidanceShadowRepository {
  guidanceShadowSource(
    userId: string,
    candidateId: string,
  ): {
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
  } | null;
  remoteShadowBudgetAvailable(programmeId: string, nowMs: number): boolean;
  startGuidanceShadow(input: {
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
  captureGuidanceShadowPrepared(input: {
    readonly programmeId: string;
    readonly operationId: string;
    readonly policyCandidateId: string | null;
    readonly policyEvaluationId: string | null;
    readonly nowMs: number;
  }): void;
  guidanceShadowState(programmeId: string): {
    readonly shadowId: string;
    readonly cursor: number;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly profileBindingDigest: string;
    readonly pendingOperationIds: readonly string[];
  } | null;
  recordGuidanceShadowTrace(input: {
    readonly shadowId: string;
    readonly previousCursor: number;
    readonly terminalSeq: number;
    readonly operationId: string;
    readonly terminalAtMs: number;
    readonly ready: boolean;
    readonly dependencies: readonly EvolutionDependency[];
  }): boolean;
}
