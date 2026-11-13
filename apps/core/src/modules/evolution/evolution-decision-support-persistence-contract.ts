import type { BehaviorPolicyBundle } from './behavior-policy.js';
import type { DeliveryFeedbackFact } from './decision-support-delivery.js';
import type { EvolutionDependency } from './evolution-evidence-contract.js';

export interface EvolutionDecisionSupportRepository {
  pendingDecisionSupportEvaluation(programmeId: string, nowMs: number): { readonly evaluationId: string; readonly state: 'INSUFFICIENT' | 'PASS' } | null;
  decisionSupportFeedbackFacts(
    userId: string,
    nowMs: number,
  ): readonly (DeliveryFeedbackFact & {
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly runId: string;
    readonly agentRegistrationId: string;
    readonly packId: string;
    readonly packExpiresAtMs: number;
  })[];
  decisionSupportTraining(evaluationId: string): readonly DeliveryFeedbackFact[] | null;
  behaviorAuthorization(input: {
    readonly authorizationId: string | null;
    readonly approvalId: string | null;
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly payloadDigest: string;
  }): 'USER_APPROVAL' | 'AUTOMATION_ENVELOPE_DERIVATION' | 'AUTONOMY_ENVELOPE_DERIVATION' | null;
  freezeDecisionSupportCandidate(input: {
    readonly programmeId: string;
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
    readonly contextQaEvaluationId: string | null;
    readonly bundle: BehaviorPolicyBundle;
    readonly training: readonly DeliveryFeedbackFact[];
    readonly dependencies: readonly EvolutionDependency[];
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
  }): void;
  passDecisionSupportHoldout(input: {
    readonly evaluationId: string;
    readonly attributionId: string;
    readonly sessionKey: string;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly runId: string;
    readonly packId: string;
    readonly packExpiresAtMs: number;
    readonly standardCognitionId: string;
    readonly standardRevisionId: string;
    readonly permissionId: string;
    readonly permissionGeneration: number;
    readonly nowMs: number;
  }): boolean;
  recordDecisionSupportAttribution(input: {
    readonly packId: string;
    readonly blockId: string;
    readonly runId: string;
    readonly exposureId: string;
    readonly standardRevisionId: string;
    readonly referenceId: string;
    readonly signalId: string;
    readonly policyCandidateId: string | null;
    readonly policyEvaluationId: string | null;
    readonly policyRevision: number;
    readonly bundleDigest: string | null;
    readonly targetDigest: string;
    readonly eligibilitySnapshot: { readonly baseMaturity: 'ESTABLISHED' | 'TENTATIVE'; readonly contested: boolean; readonly reviewDue: boolean };
  }): boolean;
  activateDecisionSupportPolicy(input: {
    readonly programmeId: string;
    readonly expectedPolicyRevision: number;
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly contextQaEvaluationId: string | null;
    readonly authorizationId: string;
    readonly modelRoute?: { readonly profileId: string; readonly generation: number; readonly activationRevision: number };
    readonly nowMs: number;
  }): number;
  consumeDecisionSupportEvidence(evaluationId: string, authorizationId: string): boolean;
}
