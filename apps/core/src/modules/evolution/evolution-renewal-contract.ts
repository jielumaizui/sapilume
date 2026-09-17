import type { BehaviorPolicyBundle } from './behavior-policy.js';
import type { EvolutionDependency, FrozenContextEvaluationUnit } from './evolution-evidence-contract.js';
import type { ModelRouteEvaluationUnit } from './evolution-model-route-persistence-contract.js';
import type { RetryComparison, cognitionRetryContinuationFact } from './cognition-retry-comparison.js';
import type { assessCognitionRetryBudget } from './cognition-retry-gate.js';

export interface NudgeRenewalEvidence {
  readonly validUntilMs: number;
  readonly units: readonly { readonly presentationId: string; readonly groupId: string; readonly feedbackRef: string }[];
  readonly dependencies: readonly EvolutionDependency[];
}

export interface CognitionRenewalEvidence {
  readonly guidance: boolean;
  readonly retry: boolean;
  readonly profileBindingDigest: string;
  readonly userMaxRounds: number;
  readonly validUntilMs: number;
  readonly units: readonly {
    readonly operationId: string;
    readonly groupId: string;
    readonly terminalAtMs: number;
    readonly retryFact: ReturnType<typeof cognitionRetryContinuationFact> | null;
  }[];
  readonly dependencies: readonly EvolutionDependency[];
}

export interface CognitionRenewalInput extends CognitionRenewalEvidence {
  readonly evaluationId: string;
  readonly programmeId: string;
  readonly candidateId: string;
  readonly previousEvaluationId: string;
  readonly previousPolicyRevision: number;
  readonly baselineBundle: BehaviorPolicyBundle;
  readonly contextQaEvaluationId: string | null;
  readonly nowMs: number;
  readonly restoreEpoch: number;
}

export interface ContextRenewalInput {
  readonly evaluationId: string;
  readonly programmeId: string;
  readonly candidateId: string;
  readonly nowMs: number;
  readonly validUntilMs: number;
  readonly restoreEpoch: number;
  readonly baseline: {
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly budgetPercent: 100 | 75 | 50;
    readonly policyRevision: number;
    readonly contextPolicy?: BehaviorPolicyBundle['context'];
    readonly bundle?: BehaviorPolicyBundle;
  };
  readonly units: readonly FrozenContextEvaluationUnit[];
  readonly dependencies: readonly EvolutionDependency[];
  readonly remote: boolean;
  readonly cognition?: CognitionRenewalEvidence;
  readonly nudge?: NudgeRenewalEvidence;
  readonly route?: {
    readonly activationRevision: number;
    readonly profile: {
      readonly profileId: string;
      readonly generation: number;
      readonly capabilityFingerprint: string;
      readonly credentialFingerprint: string | null;
      readonly destinationFingerprint: string;
    };
    readonly purposes: readonly ('COGNITION_INTERPRETATION' | 'COGNITION_CONSOLIDATION' | 'EVIDENCE_ANSWER')[];
    readonly units: readonly ModelRouteEvaluationUnit[];
  };
}

export interface CognitionRequalificationEvidence {
  readonly guidance: boolean;
  readonly retry: boolean;
  readonly profileBindingDigest: string;
  readonly userMaxRounds: number;
  readonly validUntilMs: number;
  readonly retryGate: ReturnType<typeof assessCognitionRetryBudget> | null;
  readonly units: readonly {
    readonly operationId: string;
    readonly groupId: string;
    readonly split: 'TRAINING' | 'VERIFICATION';
    readonly terminalAtMs: number;
    readonly comparison: RetryComparison | null;
  }[];
  readonly dependencies: readonly EvolutionDependency[];
}

export interface CognitionRequalificationInput extends CognitionRequalificationEvidence {
  readonly evaluationId: string;
  readonly programmeId: string;
  readonly candidateId: string;
  readonly suspendedEvaluationId: string;
  readonly policyRevision: number;
  readonly nowMs: number;
  readonly restoreEpoch: number;
}

export interface ContextRequalificationInput {
  readonly evaluationId: string;
  readonly programmeId: string;
  readonly candidateId: string;
  readonly suspendedEvaluationId: string;
  readonly policyRevision: number;
  readonly nowMs: number;
  readonly validUntilMs: number;
  readonly restoreEpoch: number;
  readonly units: readonly FrozenContextEvaluationUnit[];
  readonly dependencies: readonly EvolutionDependency[];
  readonly remote: boolean;
  readonly cognition?: CognitionRequalificationEvidence;
  readonly nudge?: NudgeRenewalEvidence;
  readonly route?: NonNullable<ContextRenewalInput['route']> & {
    readonly baselineProfile: NonNullable<ContextRenewalInput['route']>['profile'];
  };
}
