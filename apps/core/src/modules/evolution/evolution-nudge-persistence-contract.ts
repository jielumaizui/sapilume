import type { BehaviorPolicyBundle } from './behavior-policy.js';
import type { EvolutionDependency } from './evolution-evidence-contract.js';
import type { NudgeMode } from './evolution-nudge.js';

export interface EvolutionNudgeRepository {
  eligibleNudge(
    programmeId: string,
    nowMs: number,
    mode: NudgeMode,
  ): {
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly promptRevision: number;
    readonly mode: NudgeMode;
    readonly eligibleAtMs: number;
  } | null;
  nudgeFeedbackFacts(
    programmeId: string,
    nowMs: number,
  ): readonly {
    readonly presentationId: string;
    readonly presentedAtMs: number;
    readonly mode: NudgeMode;
    readonly policyEvaluationId: string | null;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly feedbackRef: string;
  }[];
  priorNudgeEvaluationPresentationIds(programmeId: string): readonly string[];
  nudgeTrainingFacts(
    candidateId: string,
  ): readonly { readonly presentationId: string; readonly sourceId: string; readonly sourceRevisionId: string; readonly feedbackRef: string }[];
  hasNudgeLineage(candidateId: string): boolean;
  freezeNudgeEvaluation(input: {
    readonly programmeId: string;
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly parentCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly contextQaEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
    readonly bundle: BehaviorPolicyBundle;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly units: readonly {
      readonly presentationId: string;
      readonly groupId: string;
      readonly split: 'TRAINING' | 'VERIFICATION';
      readonly feedbackRef: string;
    }[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void;
  freezeNudgeRenewal(input: {
    readonly programmeId: string;
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly previousEvaluationId: string;
    readonly previousPolicyRevision: number;
    readonly contextQaEvaluationId: string | null;
    readonly bundle: BehaviorPolicyBundle;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly units: readonly { readonly presentationId: string; readonly groupId: string; readonly feedbackRef: string }[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void;
  freezeNudgeRequalification(input: {
    readonly programmeId: string;
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly suspendedEvaluationId: string;
    readonly policyRevision: number;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly units: readonly { readonly presentationId: string; readonly groupId: string; readonly feedbackRef: string }[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void;
  nudgePresentation(
    commandId: string,
  ): { readonly programmeId: string; readonly candidateId: string; readonly promptRevision: number; readonly presentationId: string } | null;
  nudgeFeedbackTarget(userId: string, presentationId: string): { readonly programmeId: string; readonly feedbackRef: string | null } | null;
  attachNudgeFeedback(presentationId: string, expectedRef: string | null, sourceRevisionId: string): void;
  recordNudgePresentation(input: {
    readonly programmeId: string;
    readonly candidateId: string;
    readonly promptRevision: number;
    readonly presentationId: string;
    readonly commandId: string;
    readonly nowMs: number;
    readonly mode: NudgeMode;
    readonly policyEvaluationId: string | null;
    readonly eligibleAtMs: number;
  }): void;
  dueNudgeObservations(programmeId: string, nowMs: number): readonly { readonly observationId: string; readonly evaluationId: string }[];
  nudgeObservationPresentations(
    observationId: string,
  ): readonly { readonly presentationId: string; readonly feedbackRef: string | null; readonly mode: NudgeMode }[];
  settleNudgeObservation(observationId: string, helpful: boolean, presentationCount: number, betterCount: number): void;
  regressNudgeObservation(presentationId: string, feedbackRef: string, nowMs: number): string | null;
}
