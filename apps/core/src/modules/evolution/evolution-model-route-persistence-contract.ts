import type { BehaviorPolicyBundle } from './behavior-policy.js';
import type { EvolutionDependency } from './evolution-evidence-contract.js';

export type ModelRouteEvaluationUnit = {
  readonly unitId: string;
  readonly groupId: string;
  readonly split: 'TRAINING' | 'VERIFICATION';
  readonly purpose: 'COGNITION_INTERPRETATION' | 'COGNITION_CONSOLIDATION' | 'EVIDENCE_ANSWER';
  readonly operationId: string | null;
  readonly packId: string | null;
  readonly runId: string | null;
  readonly observedAtMs: number;
};

export interface EvolutionModelRouteRepository {
  freezeModelRouteEvaluation(input: {
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED';
    readonly suspendedEvaluationId?: string;
    readonly programmeId: string;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
    readonly baselineBundle: BehaviorPolicyBundle;
    readonly candidateBundle: BehaviorPolicyBundle;
    readonly activationRevision: number;
    readonly baselineProfile: {
      readonly profileId: string;
      readonly generation: number;
      readonly capabilityFingerprint: string;
      readonly credentialFingerprint: string | null;
      readonly destinationFingerprint: string;
    };
    readonly candidateProfile: {
      readonly profileId: string;
      readonly generation: number;
      readonly capabilityFingerprint: string;
      readonly credentialFingerprint: string | null;
      readonly destinationFingerprint: string;
    };
    readonly units: readonly ModelRouteEvaluationUnit[];
    readonly dependencies: readonly EvolutionDependency[];
    readonly trainingDependencies: readonly EvolutionDependency[];
    readonly trainingValidUntilMs: number;
    readonly restoreEpoch: number;
    readonly validUntilMs: number;
    readonly nowMs: number;
  }): void;
  modelRouteAsset(candidateId: string): {
    readonly dependencies: readonly EvolutionDependency[];
    readonly validUntilMs: number;
    readonly profile: {
      readonly profileId: string;
      readonly generation: number;
      readonly capabilityFingerprint: string;
      readonly credentialFingerprint: string | null;
      readonly destinationFingerprint: string;
    };
  } | null;
  modelRoutePriorUnitIds(programmeId: string): readonly string[];
  invalidateForManualModelChange(programmeId: string, nowMs: number): void;
  modelRouteReadiness(evaluationId: string): readonly {
    readonly purpose: 'COGNITION_INTERPRETATION' | 'COGNITION_CONSOLIDATION' | 'EVIDENCE_ANSWER';
    readonly trainingReady: number;
    readonly verificationReady: number;
    readonly failureCount: number;
  }[];
  modelRouteActivationBinding(evaluationId: string): {
    readonly activationRevision: number;
    readonly baselineProfile: {
      readonly profileId: string;
      readonly generation: number;
      readonly capabilityFingerprint: string;
      readonly credentialFingerprint: string | null;
      readonly destinationFingerprint: string;
    };
    readonly candidateProfile: {
      readonly profileId: string;
      readonly generation: number;
      readonly capabilityFingerprint: string;
      readonly credentialFingerprint: string | null;
      readonly destinationFingerprint: string;
    };
    readonly purposes: readonly ('COGNITION_INTERPRETATION' | 'COGNITION_CONSOLIDATION' | 'EVIDENCE_ANSWER')[];
  } | null;
  modelRouteBusy(profileId: string): readonly string[];
  modelRouteAncestorEvaluation(candidateId: string): string | null;
}
