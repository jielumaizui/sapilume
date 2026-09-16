export interface EvolutionProgramme {
  readonly programmeId: string;
  readonly enabled: boolean;
  readonly revision: number;
  readonly dailyRemoteAttemptBudget: number;
  readonly scanSeSeq: number;
  readonly scanGrantDigest: string;
  readonly scanFailures: number;
  readonly scanErrorCode: string | null;
  readonly lastAnalysisDay: string | null;
  readonly lastAnalysisUnitCount: number;
}

export interface FrozenContextEvaluationUnit {
  readonly unitId: string;
  readonly groupId: string;
  readonly split: 'TRAINING' | 'VERIFICATION';
  readonly feedbackRefs: readonly { readonly sourceRef: string; readonly sourceVersion: string }[];
  readonly runIds: readonly string[];
}

export interface EvolutionDependency {
  readonly owner: 'SE' | 'AR' | 'CT' | 'DL';
  readonly refKind: 'SOURCE' | 'RUN' | 'PACK' | 'GRANT';
  readonly refId: string;
  readonly refGeneration: string;
}

export interface EvolutionRepository {
  reclaimEvaluationHistoryQuantum(limit: number): 'SPACE' | 'PROGRESS' | 'BLOCKED';
  setScanError(programmeId: string, errorCode: string | null): void;
  transact<T>(operation: () => T): T;
  listEvaluations(
    programmeId: string,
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
    readonly resultJson: string | null;
  }[];
  evaluationSummary(
    userId: string,
    evaluationId: string,
  ): {
    readonly evaluationId: string;
    readonly state: string;
    readonly mode: string;
    readonly intent: string;
    readonly candidateId: string | null;
    readonly revision: number;
    readonly validityGeneration: number;
    readonly validUntilMs: number;
    readonly createdAtMs: number;
    readonly resultJson: string | null;
    readonly bundleJson: string | null;
    readonly baselineBudgetPercent: number | null;
  } | null;
  contextActivationCandidate(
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
    readonly baselinePolicyRevision: number;
    readonly intent: 'NEW_CANDIDATE' | 'RENEW_ACTIVE' | 'REQUALIFY_SUSPENDED';
  } | null;
  contextShadowSource(
    userId: string,
    candidateId: string,
  ): {
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly payloadDigest: string;
    readonly candidateBudgetPercent: 75 | 50;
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
    readonly candidateBudgetPercent: 75 | 50;
    readonly baselineBudgetPercent: 100 | 75 | 50;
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
    readonly nowMs: number;
  }): void;
  shadowPendingUnits(evaluationId: string): readonly { readonly ordinal: number; readonly unitId: string; readonly runId: string; readonly packId: string }[];
  finishShadowBatch(workId: string, claimToken: string, nowMs: number): boolean;
  cancelContextShadow(input: { readonly programmeId: string; readonly shadowId: string; readonly reasonCode: string; readonly nowMs: number }): boolean;
  settleDueContextShadows(programmeId: string, nowMs: number): number;
  evaluationDependencies(evaluationId: string): readonly EvolutionDependency[];
  policyState(programmeId: string): {
    readonly revision: number;
    readonly state: 'BASELINE' | 'ACTIVE' | 'SUSPENDED';
    readonly activeCandidateId: string | null;
    readonly activeEvaluationId: string | null;
    readonly activeApprovalId: string | null;
    readonly previousCandidateId: string | null;
    readonly previousEvaluationId: string | null;
    readonly previousApprovalId: string | null;
    readonly observationState: string | null;
    readonly reasonCode: string | null;
    readonly updatedAtMs: number;
  };
  activateContextPolicy(input: {
    readonly programmeId: string;
    readonly expectedPolicyRevision: number;
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly approvalId: string;
    readonly nowMs: number;
  }): number;
  renewContextPolicy(input: {
    readonly programmeId: string;
    readonly expectedPolicyRevision: number;
    readonly candidateId: string;
    readonly baselineEvaluationId: string;
    readonly evaluationId: string;
    readonly approvalId: string;
    readonly nowMs: number;
  }): number;
  activeContextPolicy(
    userId: string,
    nowMs: number,
  ): {
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly validityGeneration: number;
    readonly payloadDigest: string;
    readonly validUntilMs: number;
    readonly optionalBudgetPercent: 75 | 50;
  } | null;
  contextPolicyTokenValid(userId: string, evaluationId: string, validityGeneration: number, payloadDigest: string, nowMs: number): boolean;
  frozenContextPolicy(
    userId: string,
    candidateId: string,
    evaluationId: string,
    validityGeneration: number,
    payloadDigest: string,
    nowMs: number,
  ): 75 | 50 | null;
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
  expireContextEvaluations(programmeId: string, nowMs: number): number;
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
  rollbackContextPolicy(input: {
    readonly programmeId: string;
    readonly expectedEvaluationId: string;
    readonly previous: { readonly candidateId: string; readonly evaluationId: string; readonly approvalId: string } | null;
    readonly reasonCode: string;
    readonly nowMs: number;
  }): 'PREVIOUS' | 'BASELINE' | 'STALE';
  pairedJudgmentTarget(
    userId: string,
    evaluationId: string,
    unitId: string,
  ): {
    readonly programmeId: string;
    readonly enabled: boolean;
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
    readonly enabled: boolean;
    readonly evaluationRevision: number;
    readonly validityGeneration: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly ordinal: number;
    readonly judgmentRef: string | null;
  } | null;
  evaluationState(userId: string, evaluationId: string): string | null;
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
  contextJudgmentRows(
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
    readonly groupId: string;
  }[];
  settleContextJudgments(evaluationId: string, state: 'PASS' | 'FAIL' | 'INSUFFICIENT', resultJson: string, nowMs: number): void;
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
    };
    readonly units: readonly FrozenContextEvaluationUnit[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void;
  freezeContextRenewal(input: {
    readonly evaluationId: string;
    readonly programmeId: string;
    readonly candidateId: string;
    readonly nowMs: number;
    readonly validUntilMs: number;
    readonly restoreEpoch: number;
    readonly baseline: { readonly candidateId: string; readonly evaluationId: string; readonly budgetPercent: 75 | 50; readonly policyRevision: number };
    readonly units: readonly FrozenContextEvaluationUnit[];
    readonly dependencies: readonly EvolutionDependency[];
  }): void;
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
  contextBaseline(evaluationId: string): {
    readonly candidateId: string | null;
    readonly evaluationId: string | null;
    readonly budgetPercent: 100 | 75 | 50;
    readonly policyRevision: number;
  };
  candidateTrainingEvaluationId(candidateId: string): string | null;
  contextCandidateBudget(candidateId: string): 75 | 50 | null;
  freezeContextRequalification(input: {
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
  }): void;
  activeContextObservationStartedAt(evaluationId: string): number | null;
  hasContextRenewal(evaluationId: string): boolean;
  eligibleNudge(programmeId: string, nowMs: number): { readonly candidateId: string; readonly evaluationId: string; readonly promptRevision: number } | null;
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
  }): void;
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
    readonly parentCandidateId: string | null;
    readonly nowMs: number;
  }): void;
  recoverExpiredEvaluationClaims(nowMs: number): number;
  claimDueEvaluation(nowMs: number, claimToken: string, leaseUntilMs: number): string | null;
  renewEvaluationClaim(workId: string, claimToken: string, leaseUntilMs: number): boolean;
  evaluationClaimCurrent(workId: string, claimToken: string, nowMs: number): boolean;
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
    readonly owner: 'SE' | 'AR' | 'CT' | 'DL';
    readonly refKind: 'SOURCE' | 'RUN' | 'PACK' | 'GRANT';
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
    enabled: boolean;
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
    kind: 'CONFIGURE' | 'ACTIVATE' | 'SHADOW_START' | 'SHADOW_CANCEL' | 'REQUALIFY';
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
    kind: 'IRRELEVANT_CONTEXT' | 'TOO_LONG';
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
