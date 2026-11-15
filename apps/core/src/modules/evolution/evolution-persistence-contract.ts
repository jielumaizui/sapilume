import type { EvolutionCapabilityRepository } from './evolution-capability-contract.js';
import type { EvolutionSlot } from './evolution-slot.js';
import type { AutonomyMode } from '../user-control/autonomy-policy.js';
import type { ContextSelectionPolicy } from '../context/context-contract.js';
import type { BehaviorPolicyBundle } from './behavior-policy.js';
import type { CognitionRetryObservation } from './cognition-retry-comparison.js';
import type { EvolutionRetryRepository } from './evolution-retry-persistence-contract.js';
import type { EvolutionGuidanceShadowRepository } from './evolution-guidance-shadow-contract.js';
import type { EvolutionModelRouteRepository } from './evolution-model-route-persistence-contract.js';
import type { EvolutionNudgeRepository } from './evolution-nudge-persistence-contract.js';
import type { ContextRenewalInput, ContextRequalificationInput } from './evolution-renewal-contract.js';
import type { EvolutionDependency, FrozenContextEvaluationUnit } from './evolution-evidence-contract.js';
import type { EvolutionDecisionSupportRepository } from './evolution-decision-support-persistence-contract.js';
import type { EvolutionModelAttemptRepository } from './evolution-model-attempt-persistence-contract.js';
export type { EvolutionAttemptIdentity } from './evolution-model-attempt-persistence-contract.js';
export type { EvolutionDependency, FrozenContextEvaluationUnit } from './evolution-evidence-contract.js';

export class EvolutionCapacityExceeded extends Error {
  constructor(readonly code: 'EVOLUTION_EVALUATION_CAPACITY' | 'EVOLUTION_CANDIDATE_CAPACITY') {
    super(code);
  }
}

export interface EvolutionProgramme {
  readonly programmeId: string;
  readonly canLearn: boolean;
  readonly canUseValidated: boolean;
  readonly mode: AutonomyMode;
  readonly revision: number;
  readonly commandGeneration: number;
  readonly dailyRemoteAttemptBudget: number;
  readonly scanSeSeq: number;
  readonly scanGrantDigest: string;
  readonly scanFailures: number;
  readonly scanErrorCode: string | null;
  readonly lastAnalysisDay: string | null;
  readonly lastAnalysisUnitCount: number;
}

export interface EvolutionRepository
  extends EvolutionCapabilityRepository,
    EvolutionRetryRepository,
    EvolutionGuidanceShadowRepository,
    EvolutionModelRouteRepository,
    EvolutionNudgeRepository,
    EvolutionDecisionSupportRepository,
    EvolutionModelAttemptRepository {
  reclaimEvaluationHistoryQuantum(limit: number, userRequested?: boolean): 'SPACE' | 'PROGRESS' | 'BLOCKED';
  setScanError(programmeId: string, errorCode: string | null): void;
  transact<T>(operation: () => T): T;
  listEvaluations(
    userId: string,
    after: { readonly createdAtMs: number; readonly evaluationId: string } | null,
    limit: number,
    historyOnly: boolean,
  ): readonly {
    readonly evaluationId: string;
    readonly state: string;
    readonly target: string;
    readonly mode: string;
    readonly intent: string;
    readonly candidateId: string | null;
    readonly revision: number;
    readonly createdAtMs: number;
    readonly validUntilMs: number;
  }[];
  evaluationCounts(programmeId: string): { readonly total: number; readonly inProgress: number; readonly awaitingJudgment: number; readonly passed: number };
  latestEvaluationState(
    programmeId: string,
  ): { readonly evaluationId: string; readonly state: string; readonly revision: number; readonly reasonCode: string | null } | null;
  evaluationSummary(
    userId: string,
    evaluationId: string,
  ): {
    readonly evaluationId: string;
    readonly state: string;
    readonly target: string;
    readonly mode: string;
    readonly intent: string;
    readonly candidateId: string | null;
    readonly baselineCandidateId: string | null;
    readonly revision: number;
    readonly validityGeneration: number;
    readonly validUntilMs: number;
    readonly createdAtMs: number;
    readonly resultJson: string | null;
    readonly bundleJson: string | null;
    readonly baselineBundleJson: string | null;
    readonly baselineBudgetPercent: number | null;
  } | null;
  evaluationUsage(evaluationId: string): {
    readonly attempts: number;
    readonly knownInputTokens: number;
    readonly knownOutputTokens: number;
    readonly unknownUsage: number;
  };
  evaluationUnitCounts(evaluationId: string): { readonly training: number; readonly verification: number; readonly unavailableOutput: number };
  activationCandidate(
    userId: string,
    evaluationId: string,
  ): {
    readonly programmeId: string;
    readonly programmeRevision: number;
    readonly candidateId: string;
    readonly bundleJson: string;
    readonly payloadDigest: string;
    readonly evaluationRevision: number;
    readonly validityGeneration: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly suspendedEvaluationId: string | null;
    readonly target:
      | 'CONTEXT_SELECTION_V1'
      | 'COGNITION_GUIDANCE_V1'
      | 'COGNITION_RETRY_BUDGET_V1'
      | 'SAPILUME_LLM_ROUTE_V1'
      | 'IMPROVEMENT_NUDGE_V1'
      | 'DECISION_SUPPORT_DELIVERY_V1';
    readonly profileBindingDigest: string | null;
    readonly cognitionUserMaxRounds: number | null;
    readonly baselinePolicyRevision: number;
    readonly intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED';
  } | null;
  contextQaEvaluationId(evaluationId: string): string | null;
  guidanceAssetId(candidateId: string): string | null;
  contextAssetId(candidateId: string): string | null;
  candidateBundle(candidateId: string): BehaviorPolicyBundle | null;
  cognitionSupportEvaluations(candidateId: string): { readonly guidance: string | null; readonly retry: string | null };
  contextShadowSource(
    userId: string,
    candidateId: string,
  ): {
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly payloadDigest: string;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number | null;
    readonly candidateBudgetPercent: 100 | 75 | 50;
    readonly remote: boolean;
  } | null;
  currentShadow(programmeId: string): {
    readonly shadowId: string;
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
    readonly observedUnitCount: number;
    readonly startedAtMs: number;
    readonly endsAtMs: number;
    readonly state: string;
    readonly revision: number;
  } | null;
  shadowEvaluationIdentity(evaluationId: string): {
    readonly programmeId: string;
    readonly candidateBudgetPercent: 100 | 75 | 50;
    readonly baselineBudgetPercent: 100 | 75 | 50;
    readonly remote: boolean;
  } | null;
  startContextShadow(input: {
    readonly shadowId: string;
    readonly programmeId: string;
    readonly candidateId: string;
    readonly sourceEvaluationId: string;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
    readonly baselineBudgetPercent: 100 | 75 | 50;
    readonly baselineContextPolicy: BehaviorPolicyBundle['context'];
    readonly remote: boolean;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
  }): void;
  captureContextShadowFrame(input: {
    readonly programmeId: string;
    readonly runId: string;
    readonly packId: string;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly dependencies: readonly EvolutionDependency[];
    readonly nowMs: number;
  }): void;
  shadowPendingUnits(evaluationId: string): readonly { readonly ordinal: number; readonly unitId: string; readonly runId: string; readonly packId: string }[];
  finishShadowBatch(workId: string, claimToken: string, nowMs: number): boolean;
  cancelShadow(input: { readonly programmeId: string; readonly shadowId: string; readonly reasonCode: string; readonly nowMs: number }): boolean;
  settleDueShadows(programmeId: string, nowMs: number): number;
  evaluationDependencies(evaluationId: string): readonly EvolutionDependency[];
  policyState(
    programmeId: string,
    slot: EvolutionSlot,
  ): {
    readonly revision: number;
    readonly state: 'BASELINE' | 'ACTIVE' | 'SUSPENDED';
    readonly activeCandidateId: string | null;
    readonly activeEvaluationId: string | null;
    readonly activeApprovalId: string | null;
    readonly activeAuthorizationId: string | null;
    readonly previousCandidateId: string | null;
    readonly previousEvaluationId: string | null;
    readonly previousApprovalId: string | null;
    readonly previousAuthorizationId: string | null;
    readonly observationState: string | null;
    readonly reasonCode: string | null;
    readonly updatedAtMs: number;
  };
  activatePolicy(input: {
    readonly slot: EvolutionSlot;
    readonly problemClass?: string;
    readonly programmeId: string;
    readonly expectedPolicyRevision: number;
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly contextQaEvaluationId: string | null;
    readonly modelRoute?: { readonly profileId: string; readonly generation: number; readonly activationRevision: number };
    readonly approvalId: string | null;
    readonly authorizationId: string;
    readonly nowMs: number;
  }): number;
  renewContextPolicy(input: {
    readonly programmeId: string;
    readonly expectedPolicyRevision: number;
    readonly candidateId: string;
    readonly baselineEvaluationId: string;
    readonly evaluationId: string;
    readonly contextQaEvaluationId: string | null;
    readonly modelRoute?: { readonly profileId: string; readonly generation: number; readonly activationRevision: number };
    readonly approvalId: string;
    readonly authorizationId: string;
    readonly nowMs: number;
  }): number;
  suspendBehaviorPolicyForBinding(input: {
    readonly programmeId: string;
    readonly evaluationId: string;
    readonly expectedPolicyRevision: number;
    readonly reasonCode: 'QA_QUALIFICATION_EXPIRED' | 'QA_BINDING_CHANGED' | 'COGNITION_BINDING_CHANGED';
    readonly nowMs: number;
  }): boolean;
  resumeContextPolicy(input: {
    readonly programmeId: string;
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly expectedPolicyRevision: number;
    readonly approvalId: string;
    readonly authorizationId: string;
    readonly nowMs: number;
  }): boolean;
  activeBehaviorPolicy(
    userId: string,
    nowMs: number,
  ): {
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly validityGeneration: number;
    readonly payloadDigest: string;
    readonly validUntilMs: number;
    readonly bundle: BehaviorPolicyBundle;
  } | null;
  frozenBehaviorPolicy(
    userId: string,
    candidateId: string,
    evaluationId: string,
    validityGeneration: number,
    payloadDigest: string,
    nowMs: number,
  ): BehaviorPolicyBundle | null;
  activeContextPolicy(
    userId: string,
    nowMs: number,
  ):
    | ({
        readonly candidateId: string;
        readonly evaluationId: string;
        readonly validityGeneration: number;
        readonly payloadDigest: string;
        readonly validUntilMs: number;
        readonly bundle: BehaviorPolicyBundle;
      } & ContextSelectionPolicy)
    | null;
  contextPolicyTokenValid(userId: string, evaluationId: string, validityGeneration: number, payloadDigest: string, nowMs: number): boolean;
  frozenContextPolicy(
    userId: string,
    candidateId: string,
    evaluationId: string,
    validityGeneration: number,
    payloadDigest: string,
    nowMs: number,
  ): ContextSelectionPolicy | null;
  observeContextFeedback(input: {
    readonly programmeId: string;
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly unitId: string;
    readonly feedbackRef: string;
    readonly result: 'POSITIVE' | 'NEGATIVE' | 'HARMFUL' | 'UNKNOWN';
    readonly nowMs: number;
    readonly resources: { readonly baselineOrdinaryChars: number; readonly actualOrdinaryChars: number } | null;
  }): 'HARMFUL_FEEDBACK' | 'NEGATIVE_FEEDBACK_THRESHOLD' | null;
  settleDueContextObservations(programmeId: string, nowMs: number): number;
  observeCognitionCorrection(input: {
    readonly evaluationId: string;
    readonly candidateId: string;
    readonly operationId: string;
    readonly feedbackRef: string;
    readonly nowMs: number;
  }): 'NEGATIVE_FEEDBACK_THRESHOLD' | null;
  settleDueCognitionObservations(programmeId: string, nowMs: number): number;
  activeCognitionRetryObservation(programmeId: string): CognitionRetryObservation | null;
  advanceCognitionRetryObservation(observationId: string, previousCursor: number, nextCursor: number): boolean;
  regressCognitionRetryObservation(observationId: string, operationId: string, nowMs: number): string | null;
  expireBehaviorEvaluations(programmeId: string, nowMs: number): number;
  invalidateContextEvaluation(evaluationId: string, reasonCode: string, nowMs: number): void;
  rollbackSafetyReceipt(programmeId: string, commandId: string): { readonly fingerprint: string; readonly resultJson: string } | null;
  recordRollbackSafetyReceipt(input: {
    readonly programmeId: string;
    readonly policyRevision: number;
    readonly commandId: string;
    readonly fingerprint: string;
    readonly resultJson: string;
  }): void;
  invalidateContextForPolicyChange(programmeId: string, reasonCode: 'QA_POLICY_CHANGED' | 'CONTEXT_CONFIGURATION_CHANGED', nowMs: number): number;
  rollbackPolicy(input: {
    readonly slot: EvolutionSlot;
    readonly problemClass?: string;
    readonly programmeId: string;
    readonly expectedEvaluationId: string;
    readonly previous: {
      readonly candidateId: string;
      readonly evaluationId: string;
      readonly approvalId: string | null;
      readonly authorizationId: string | null;
    } | null;
    readonly modelRoute?: { readonly profileId: string; readonly generation: number; readonly activationRevision: number };
    readonly reasonCode: string;
    readonly nowMs: number;
  }): 'PREVIOUS' | 'BASELINE' | 'STALE';
  pairedJudgmentTarget(
    userId: string,
    evaluationId: string,
    unitId: string,
  ): {
    readonly programmeId: string;
    readonly canLearn: boolean;
    readonly evaluationRevision: number;
    readonly validityGeneration: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly ordinal: number;
    readonly leftArm: 'BASELINE' | 'CANDIDATE';
    readonly judgmentRef: string | null;
  } | null;
  acceptabilityJudgmentTarget(
    userId: string,
    evaluationId: string,
    unitId: string,
  ): {
    readonly programmeId: string;
    readonly canLearn: boolean;
    readonly evaluationRevision: number;
    readonly validityGeneration: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly ordinal: number;
    readonly judgmentRef: string | null;
  } | null;
  evaluationState(userId: string, evaluationId: string): string | null;
  cancelOfflineEvaluation(input: {
    readonly userId: string;
    readonly evaluationId: string;
    readonly expectedRevision: number;
    readonly nowMs: number;
  }): boolean;
  attachPairedJudgment(input: {
    readonly evaluationId: string;
    readonly ordinal: number;
    readonly expectedEvaluationRevision: number;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly grantId: string;
    readonly grantGeneration: number;
    readonly nowMs: number;
  }): void;
  attachAcceptabilityJudgment(input: {
    readonly evaluationId: string;
    readonly ordinal: number;
    readonly expectedEvaluationRevision: number;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly grantId: string;
    readonly grantGeneration: number;
    readonly nowMs: number;
  }): void;
  evaluationJudgmentRows(
    evaluationId: string,
    afterOrdinal?: number,
    limit?: number,
  ): readonly {
    readonly ordinal: number;
    readonly unitId: string;
    readonly split: 'TRAINING' | 'VERIFICATION';
    readonly leftArm: 'BASELINE' | 'CANDIDATE' | null;
    readonly baselineResultJson: string | null;
    readonly candidateResultJson: string | null;
    readonly judgmentRef: string | null;
    readonly nudgeFeedbackRef: string | null;
    readonly nudgePresentedAtMs: number | null;
    readonly groupId: string;
    readonly consumer: 'CONTEXT' | 'CG_GUIDANCE' | 'CG_RETRY' | 'MODEL_ROUTE_INTERPRETATION' | 'MODEL_ROUTE_CONSOLIDATION' | 'MODEL_ROUTE_QA' | 'NUDGE';
  }[];
  candidatePrediction(evaluationId: string): unknown;
  calibrationRows(programmeId: string): readonly {
    readonly evaluationId: string;
    readonly unitId: string;
    readonly validityGeneration: number;
    readonly leftArm: 'BASELINE' | 'CANDIDATE';
    readonly judgmentRef: string;
    readonly predictedWinRate: number;
  }[];
  contextCandidateQaRows(evaluationId: string): readonly {
    readonly split: 'TRAINING' | 'VERIFICATION';
    readonly present: number;
    readonly kind: string | null;
    readonly mode: string | null;
    readonly bindingDigest: string | null;
    readonly providerFingerprint: string | null;
    readonly providerFingerprintPresent: number;
  }[];
  settleEvaluationJudgments(evaluationId: string, state: 'PASS' | 'FAIL' | 'INSUFFICIENT', resultJson: string, nowMs: number): void;
  findProgramme(userId: string): EvolutionProgramme | null;
  currentRestoreEpoch(): number;
  openOfflineEvaluation(programmeId: string): string | null;
  freezeContextEvaluation(input: {
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly analysisDay: string;
    readonly baseline: {
      readonly candidateId: string | null;
      readonly evaluationId: string | null;
      readonly budgetPercent: 100 | 75 | 50;
      readonly policyRevision: number;
      readonly contextPolicy?: BehaviorPolicyBundle['context'];
      readonly bundle?: BehaviorPolicyBundle;
    };
    readonly units: readonly FrozenContextEvaluationUnit[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void;
  listCognitionCorrectionSignals(
    programmeId: string,
    nowMs: number,
  ): readonly {
    readonly signalId: number;
    readonly commandId: string;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly observedAtMs: number;
    readonly expiresAtMs: number;
  }[];
  cognitionGuidanceHistory(programmeId: string): {
    readonly latestCommandIds: readonly string[];
    readonly verificationCommandIds: readonly string[];
  };
  freezeCognitionGuidanceEvaluation(input: {
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly nowMs: number;
    readonly analysisDay: string;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly baselineCandidateId: string | null;
    readonly baselineEvaluationId: string | null;
    readonly baselinePolicyRevision: number;
    readonly baselineBundle: BehaviorPolicyBundle;
    readonly contextQaEvaluationId: string | null;
    readonly profileBindingDigest: string;
    readonly userMaxRounds: number;
    readonly units: readonly import('./cognition-guidance-cut.js').CognitionGuidanceUnit[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void;
  guidanceProposalStep(
    workId: string,
    claimToken: string,
    nowMs: number,
  ): {
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly baselineCandidateId: string | null;
    readonly baselineBundle: BehaviorPolicyBundle;
    readonly validUntilMs: number;
  } | null;
  trainingGuidanceUnits(evaluationId: string): readonly {
    readonly signalId: string;
    readonly groupId: string;
    readonly commandId: string;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly successorRevisionId: string;
    readonly originalOperationId: string;
    readonly expiresAtMs: number;
  }[];
  settleGuidanceProposal(input: {
    readonly workId: string;
    readonly claimToken: string;
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly candidateId: string;
    readonly parentCandidateId: string | null;
    readonly bundle: BehaviorPolicyBundle;
    readonly prediction: string;
    readonly risk: string;
    readonly rationale: string;
    readonly issueFamily: string;
    readonly signalIds: readonly string[];
    readonly profileId: string;
    readonly profileGeneration: number;
    readonly destinationFingerprint: string;
    readonly nowMs: number;
  }): boolean;
  finishGuidanceProposal(input: {
    readonly workId: string;
    readonly claimToken: string;
    readonly evaluationId: string;
    readonly state: 'NO_CANDIDATE' | 'INSUFFICIENT';
    readonly reasonCode: string;
    readonly nowMs: number;
  }): boolean;
  cognitionEvaluationStep(
    workId: string,
    claimToken: string,
    nowMs: number,
  ): {
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly ordinal: number;
    readonly roundNo: number;
    readonly nextStep: 'CG_BASELINE' | 'CG_CANDIDATE' | 'CG_SETTLE';
    readonly unitId: string | null;
    readonly originalOperationId: string | null;
    readonly baselineGuidance: string;
    readonly candidateGuidance: string;
    readonly baselineMaxRetryRounds: 1 | 2 | 3 | null;
    readonly candidateMaxRetryRounds: 1 | 2 | 3 | null;
    readonly validUntilMs: number;
    readonly mode: 'OFFLINE' | 'SHADOW';
    readonly sourceEvaluationId: string | null;
    readonly intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED';
    readonly target: string;
    readonly consumer: string | null;
    readonly baselineProfileRef: { readonly profileId: string; readonly generation: number } | null;
    readonly candidateProfileRef: { readonly profileId: string; readonly generation: number } | null;
  } | null;
  continueCognitionPreviewRound(input: {
    readonly workId: string;
    readonly claimToken: string;
    readonly evaluationId: string;
    readonly ordinal: number;
    readonly arm: 'BASELINE' | 'CANDIDATE';
    readonly roundNo: number;
    readonly nextDueAtMs: number;
    readonly nowMs: number;
  }): boolean;
  saveCognitionPreview(input: {
    readonly workId: string;
    readonly claimToken: string;
    readonly evaluationId: string;
    readonly ordinal: number;
    readonly arm: 'BASELINE' | 'CANDIDATE';
    readonly resultJson: string | null;
    readonly reasonCode: string | null;
    readonly nowMs: number;
  }): boolean;
  settleCognitionPreviews(workId: string, claimToken: string, evaluationId: string, nowMs: number): boolean;
  freezeContextRenewal(input: ContextRenewalInput): void;
  trainingContextUnits(evaluationId: string): readonly FrozenContextEvaluationUnit[];
  contextEvaluationUnits(evaluationId: string): readonly (FrozenContextEvaluationUnit & { readonly ordinal: number })[];
  contextEvaluationIdentity(evaluationId: string): {
    readonly programmeId: string;
    readonly bundleJson: string;
    readonly payloadDigest: string;
    readonly validUntilMs: number;
    readonly baselineBudgetPercent: 100 | 75 | 50;
    readonly intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED';
  } | null;
  contextJudgmentObjective(evaluationId: string): 'QUALITY' | 'RESOURCE';
  contextBaseline(evaluationId: string): {
    readonly candidateId: string | null;
    readonly evaluationId: string | null;
    readonly budgetPercent: 100 | 75 | 50;
    readonly policyRevision: number;
    readonly contextPolicy: BehaviorPolicyBundle['context'];
    readonly bundle: BehaviorPolicyBundle;
  };
  candidateTrainingEvaluationId(candidateId: string): string | null;
  contextCandidatePolicy(candidateId: string): { readonly context: BehaviorPolicyBundle['context']; readonly remote: boolean } | null;
  freezeContextRequalification(input: ContextRequalificationInput): void;
  activeContextObservationStartedAt(evaluationId: string): number | null;
  hasContextRenewal(evaluationId: string): boolean;
  latestContextEvaluationRunIds(programmeId: string): readonly string[];
  priorContextVerificationRunIds(programmeId: string): readonly string[];
  settleContextProposal(input: {
    readonly evaluationId: string;
    readonly candidateId: string | null;
    readonly programmeId: string;
    readonly bundleJson: string | null;
    readonly payloadDigest: string | null;
    readonly validUntilMs: number;
    readonly reasonCode: string;
    readonly nextStep: 'LOCAL' | 'SELECT';
    readonly parentCandidateId: string | null;
    readonly nowMs: number;
  }): void;
  recoverExpiredEvaluationClaims(nowMs: number): number;
  claimDueEvaluation(nowMs: number, claimToken: string, leaseUntilMs: number): string | null;
  claimDueModelEvaluation(nowMs: number, claimToken: string, leaseUntilMs: number): string | null;
  modelEvaluationStep(
    workId: string,
    claimToken: string,
    nowMs: number,
  ): {
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly mode: 'OFFLINE' | 'SHADOW';
    readonly intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED';
    readonly target: string;
    readonly consumer: string | null;
    readonly baselineProfileRef: { readonly profileId: string; readonly generation: number } | null;
    readonly candidateProfileRef: { readonly profileId: string; readonly generation: number } | null;
    readonly ordinal: number;
    readonly nextStep: 'SELECT' | 'RERANK_BASELINE' | 'RERANK_CANDIDATE' | 'QA_BASELINE' | 'QA_CANDIDATE' | 'QUALIFY_CANDIDATE' | 'SETTLE';
    readonly qualificationProgressJson: string | null;
    readonly candidateBundleJson: string;
    readonly baselineJson: string;
    readonly validUntilMs: number;
  } | null;
  saveModelSelectionCut(input: {
    readonly workId: string;
    readonly claimToken: string;
    readonly ordinal: number;
    readonly baselineSelectionJson: string;
    readonly candidateSelectionJson: string;
    readonly baselineRemainingMs: number;
    readonly candidateRemainingMs: number;
    readonly dependencies: readonly EvolutionDependency[];
    readonly nowMs: number;
  }): boolean;
  modelUnitSelections(
    evaluationId: string,
    ordinal: number,
  ): {
    readonly unitId: string;
    readonly baselineSelectionJson: string;
    readonly candidateSelectionJson: string;
    readonly baselineRemainingMs: number;
    readonly candidateRemainingMs: number;
  } | null;
  saveModelRerank(input: {
    readonly workId: string;
    readonly claimToken: string;
    readonly ordinal: number;
    readonly arm: 'BASELINE' | 'CANDIDATE';
    readonly selectionJson: string;
    readonly remainingMs: number;
    readonly nowMs: number;
  }): boolean;
  saveModelListResult(input: {
    readonly workId: string;
    readonly claimToken: string;
    readonly ordinal: number;
    readonly arm: 'BASELINE' | 'CANDIDATE';
    readonly resultJson: string;
    readonly remainingMs: number;
    readonly blindLeftArm: 'BASELINE' | 'CANDIDATE' | null;
    readonly nowMs: number;
  }): boolean;
  modelEvaluationRows(evaluationId: string): readonly {
    readonly split: 'TRAINING' | 'VERIFICATION';
    readonly baselineReady: boolean;
    readonly candidateReady: boolean;
    readonly reason: string | null;
  }[];
  skipModelUnit(input: {
    readonly workId: string;
    readonly claimToken: string;
    readonly ordinal: number;
    readonly reasonCode: string;
    readonly nowMs: number;
  }): boolean;
  deferModelStep(workId: string, claimToken: string, reason: 'WAIT_NEXT_DAY' | 'BUDGET_CONFIGURATION_REQUIRED' | 'PERMISSION_REQUIRED', nowMs: number): boolean;
  modelQualificationAttemptOffset(workId: string, unitKey: string): number;
  beginModelQualification(workId: string, claimToken: string, progressJson: string, nowMs: number): boolean;
  advanceModelQualification(workId: string, claimToken: string, progressJson: string | null, nowMs: number): boolean;
  renewEvaluationClaim(workId: string, claimToken: string, leaseUntilMs: number): boolean;
  workClaimCurrent(workId: string, claimToken: string, nowMs: number): boolean;
  saveContextUnitResult(input: {
    readonly evaluationId: string;
    readonly ordinal: number;
    readonly baseline: string | null;
    readonly candidate: string | null;
    readonly blindLeftArm: 'BASELINE' | 'CANDIDATE' | null;
    readonly reason: string | null;
    readonly expiresAtMs: number | null;
    readonly dependencies: readonly EvolutionDependency[];
  }): void;
  finishContextEvaluation(
    workId: string,
    claimToken: string,
    state: 'AWAITING_JUDGMENT' | 'FAIL' | 'INSUFFICIENT' | 'INVALIDATED',
    resultJson: string,
    nowMs: number,
  ): boolean;
  failEvaluationClaim(workId: string, claimToken: string, nowMs: number, errorCode: string): void;
  invalidateDependencies(input: {
    readonly owner: 'SE' | 'AR' | 'CT' | 'DL' | 'UC';
    readonly refKind: 'SOURCE' | 'RUN' | 'PACK' | 'GRANT' | 'MODEL_PROFILE';
    readonly refId: string;
    readonly reasonCode: string;
    readonly nowMs: number;
  }): number;
  invalidatePackRetention(nowMs: number): number;
  invalidateCognitionWithdrawal(cognitionId: string, nowMs: number): number;
  createProgramme(userId: string, programmeId: string, nowMs: number): EvolutionProgramme;
  configureProgramme(input: {
    programmeId: string;
    expectedRevision: number;
    canLearn: boolean;
    safetyCommandId: string | null;
    safetyFingerprint: string | null;
    nowMs: number;
  }): number;
  commandReceipt(
    commandId: string,
  ): { readonly kind: string; readonly fingerprint: string; readonly programmeId: string; readonly resultRef: string | null } | null;
  safetyReceipt(programmeId: string, commandId: string): { readonly fingerprint: string; readonly revision: number } | null;
  recordCommand(input: {
    commandId: string;
    programmeId: string;
    kind:
      | 'CONFIGURE'
      | 'ACTIVATE'
      | 'CAPABILITY_ACTIVATE'
      | 'LEARNING_METHOD_ACTIVATE'
      | 'LEARNING_METHOD_ROLLBACK'
      | 'SHADOW_START'
      | 'SHADOW_CANCEL'
      | 'REQUALIFY'
      | 'EVALUATION_CREATE'
      | 'DELIVERY_HOLDOUT'
      | 'EVALUATION_CANCEL'
      | 'POLICY_RESUME';
    fingerprint: string;
    resultRef: string;
    nowMs: number;
  }): void;
  countSignals(programmeId: string): number;
  listContextSignals(programmeId: string): readonly {
    readonly sourceRef: string;
    readonly sourceVersion: string;
    readonly observedAtMs: number;
    readonly expiresAtMs: number;
  }[];
  countSignalsForFeedback(programmeId: string, feedbackId: string): number;
  deleteExpiredSignals(programmeId: string, nowMs: number, limit: number): number;
  clearSignals(programmeId: string): void;
  resetScanForGrant(programmeId: string, grantDigest: string): void;
  deleteSignalsForFeedback(programmeId: string, feedbackId: string): number;
  deleteSourceSignals(sourceId: string, limit: number): boolean;
  deleteRunSignals(runId: string, limit: number): boolean;
  insertSignal(input: {
    programmeId: string;
    sourceId: string;
    sourceRef: string;
    sourceVersion: string;
    kind: 'MISSING_CONTEXT' | 'IRRELEVANT_CONTEXT' | 'TOO_LONG' | 'TOO_SLOW' | 'COGNITION_CORRECTION';
    feedbackId: string;
    observedAtMs: number;
    receivedAtMs: number;
    expiresAtMs: number;
  }): boolean;
  advanceScan(programmeId: string, acceptedSeq: number, nowMs: number): void;
  recoverExpiredScanClaim(nowMs: number): number;
  claimDueScan(nowMs: number, claimToken: string, leaseUntilMs: number): { readonly programmeId: string } | null;
  renewScanClaim(programmeId: string, claimToken: string, leaseUntilMs: number): boolean;
  scanClaimCurrent(programmeId: string, claimToken: string, nowMs: number): boolean;
  settleScanClaim(programmeId: string, claimToken: string, nextDueAtMs: number | null): boolean;
  failScanClaim(programmeId: string, claimToken: string, nowMs: number, errorCode: string): void;
}
