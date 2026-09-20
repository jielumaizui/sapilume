import type { DataEligibility, DataEligibilityRequest } from '../data-lifecycle/data-lifecycle.js';
import type {
  ConversationStreamWindow,
  EvidenceBundle,
  EvidenceReadRequest,
  EvidenceSpanView,
  FileDistillationWindow,
  SourceDistillationContext,
} from '../source-evidence/source-evidence-contract.js';
import type { ExactQuoteResolution } from '../source-evidence/source-evidence-persistence-contract.js';
import type { CognitionConsolidationJudgment, CognitionConsolidationPersistence } from './cognition-consolidation-contract.js';
import type {
  CognitionChannel,
  CognitionCommandKind,
  CognitionLexicalProjection,
  CognitionOperationKind,
  CognitionOperationState,
  CognitionPermissionSnapshot,
  CognitionTargetHint,
  CognitionTargetSpanRef,
  CognitionTriggerKind,
  ExplicitCommandResult,
} from './cognition-contract.js';
import type {
  AllowedInfluence,
  ApplicabilityProfile,
  CognitionAdmissionReasonCode,
  CognitionRelationJudgment,
  CognitionRelationType,
  CognitionType,
  ProposedCognitionType,
  TemporalValidity,
} from './cognition-domain-contract.js';
import type { CognitionMultiHeadMergeInsert, CognitionSuccessorInsert } from './cognition-revision-commit-contract.js';

export type {
  CognitionMultiHeadMergeInsert,
  CognitionRevisionEvidenceLinkInsert,
  CognitionSuccessorInsert,
} from './cognition-revision-commit-contract.js';

import type { CognitionModelPort } from './cognition-model-port.js';
import type { CognitionModelPreparation } from './cognition-model-preparation.js';

export type { CognitionModelPreparation } from './cognition-model-preparation.js';

export interface CognitionTriggerInsert {
  readonly triggerId: string;
  readonly kind: CognitionTriggerKind;
  readonly sourceRevisionId: string | null;
  readonly observedDeletionGeneration: number;
  readonly processorVersion: string;
  readonly priority: number;
  readonly createdAtMs: number;
  readonly requestIdFingerprint: string | null;
  /** F1-06: the durable subject of an automatic/file trigger (null for explicit). */
  readonly subjectKey?: string | null;
}

export interface CognitionOperationInsert {
  readonly operationId: string;
  readonly operationKind: CognitionOperationKind;
  readonly triggerId: string;
  readonly state: CognitionOperationState;
  readonly inputDigest: string;
  readonly permissionSnapshot: CognitionPermissionSnapshot | null;
  readonly policyEvaluationId?: string | null;
  readonly policyCandidateId?: string | null;
  readonly policyValidityGeneration?: number | null;
  readonly policyPayloadDigest?: string | null;
  readonly guidanceAssetId?: string | null;
  readonly userMaxRounds?: number | null;
  readonly effectiveMaxRounds?: number | null;
  readonly interpretationRounds: number;
  readonly retryCount: number;
  readonly nextRunAtMs: number | null;
  readonly waitingDeadlineMs: number | null;
  readonly lastErrorCode: string | null;
  readonly claimToken: string | null;
  readonly claimedAtMs: number | null;
  readonly leaseUntilMs: number | null;
  readonly resultRevisionId: string | null;
  readonly failureCode: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly terminalAtMs: number | null;
}

export interface CognitionExplicitCommandInsert {
  readonly commandId: string;
  readonly operationId: string;
  readonly channel: CognitionChannel;
  readonly kind: CognitionCommandKind;
  readonly commandText: string;
  readonly useForEvolution: boolean;
  readonly callerIdempotencyKey: string;
  readonly agentRegistrationId: string | null;
  readonly targetHint: CognitionTargetHint | null;
  readonly targetCognitionId: string | null;
  readonly finalResult: ExplicitCommandResult | null;
  readonly finalCognitionId: string | null;
  readonly finalDetailCode: string | null;
  readonly notificationDeliveredAtMs: number | null;
  readonly createdAtMs: number;
  readonly finalizedAtMs: number | null;
}

export interface CognitionOperationRecord {
  readonly operationId: string;
  readonly operationKind: CognitionOperationKind;
  readonly triggerId: string;
  readonly state: CognitionOperationState;
  readonly inputDigest: string;
  readonly permissionSnapshot: CognitionPermissionSnapshot | null;
  readonly policyEvaluationId: string | null;
  readonly policyCandidateId: string | null;
  readonly policyValidityGeneration: number | null;
  readonly policyPayloadDigest: string | null;
  readonly guidanceAssetId: string | null;
  readonly userMaxRounds: number | null;
  readonly effectiveMaxRounds: number | null;
  readonly modelPreparation: CognitionModelPreparation | null;
  readonly interpretationRounds: number;
  readonly retryCount: number;
  readonly nextRunAtMs: number | null;
  readonly waitingDeadlineMs: number | null;
  readonly lastErrorCode: string | null;
  readonly claimToken: string | null;
  readonly claimedAtMs: number | null;
  readonly leaseUntilMs: number | null;
  readonly resultRevisionId: string | null;
  readonly failureCode: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly terminalAtMs: number | null;
  readonly terminalSeq: number | null;
  readonly startedAtMs: number | null;
  readonly finishedAtMs: number | null;
  readonly triggerKind: CognitionTriggerKind;
  readonly sourceId: string | null;
  readonly sourceRevisionId: string | null;
  readonly triggerCreatedAtMs: number;
  readonly requestIdFingerprint: string | null;
  readonly targetSpanRefs: readonly CognitionTargetSpanRef[];
  readonly contextSpanRefs: readonly CognitionTargetSpanRef[];
  readonly observedDeletionGeneration: number;
  readonly processorVersion: string;
  readonly priority: number;
  /** F1-06: the durable subject of an automatic/file trigger (null for explicit). */
  readonly subjectKey: string | null;
  /** F1-06: the planned window's durable cursor facts (null until planned). */
  readonly windowPlan: WindowPlanFacts | null;
}

export interface CognitionCommandRecord {
  readonly commandId: string;
  readonly operationId: string;
  readonly channel: CognitionChannel;
  readonly kind: CognitionCommandKind;
  readonly commandText: string;
  readonly useForEvolution: boolean;
  readonly callerIdempotencyKey: string;
  readonly agentRegistrationId: string | null;
  readonly targetHint: CognitionTargetHint | null;
  readonly targetCognitionId: string | null;
  readonly finalResult: ExplicitCommandResult | null;
  readonly finalCognitionId: string | null;
  readonly finalDetailCode: string | null;
  readonly notificationDeliveredAtMs: number | null;
  readonly createdAtMs: number;
  readonly finalizedAtMs: number | null;
}

export interface CognitionOperationClaim {
  readonly operationId: string;
  readonly claimToken: string;
  readonly claimedAtMs: number;
  readonly leaseUntilMs: number;
}

export interface CognitionOperationTransition {
  readonly state: CognitionOperationState;
  readonly permissionSnapshot?: CognitionPermissionSnapshot | null;
  readonly interpretationRounds?: number;
  readonly retryCount?: number;
  readonly nextRunAtMs?: number | null;
  readonly waitingDeadlineMs?: number | null;
  readonly lastErrorCode?: string | null;
  readonly resultRevisionId?: string | null;
  readonly failureCode?: string | null;
  readonly terminalAtMs?: number | null;
  /** Release the held claim (terminal or re-queued); the lease fields clear. */
  readonly releaseClaim?: boolean;
}

export interface CognitionCommandFinalization {
  readonly finalResult: ExplicitCommandResult;
  readonly finalCognitionId: string | null;
  readonly finalDetailCode: string | null;
  readonly finalizedAtMs: number;
}

export interface CognitionModelCallInsert {
  readonly modelCallId: string;
  readonly operationId: string;
  readonly roundNo: number;
  readonly httpAttempts: number;
  readonly repairUsed: number;
  readonly latencyMs: number;
  readonly status: 'SUCCEEDED' | 'TRANSIENT_FAILURE' | 'PERMANENT_FAILURE' | 'ABORTED';
  readonly errorCode: string | null;
  /** The pipeline call-purpose axis (not a SapilumeModelRole; the profile link is the fingerprint). */
  readonly callKind: CognitionOperationKind;
  readonly modelProfileFingerprint: string | null;
  readonly inputTokenCount: number | null;
  readonly outputTokenCount: number | null;
  readonly costMicrounits: number | null;
  readonly inputBindingDigest?: string | null;
  readonly attemptLimit?: number | null;
  readonly repairLimit?: number | null;
  readonly usageCompleteness?: 'COMPLETE' | 'PARTIAL' | 'UNAVAILABLE';
  readonly windowContentResult: import('./cognition-model-port.js').CognitionWindowContentResult | null;
  readonly windowBoundaryReview: import('./cognition-model-port.js').CognitionWindowBoundaryReview | null;
  readonly consolidationJudgment: CognitionConsolidationJudgment | null;
  readonly createdAtMs: number;
}

export interface CognitionModelAttemptInsert {
  readonly attemptId: string;
  readonly operationId: string;
  readonly modelCallId: string;
  readonly roundNo: number;
  readonly ordinal: number;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly destinationFingerprint: string;
  readonly sentAtMs: number;
}

export interface CognitionModelAttemptSettlement {
  readonly state: 'COMPLETED' | 'FAILED';
  readonly responseModelId: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly latencyMs: number;
  readonly errorCode: string | null;
  readonly settledAtMs: number;
}

export interface CognitionModelAttemptSummary {
  readonly attempts: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly completeness: 'COMPLETE' | 'PARTIAL' | 'UNAVAILABLE';
}

export interface CognitionSuccessfulModelCallRecord {
  readonly modelCallId: string;
  readonly roundNo: number;
  readonly windowContentResult: import('./cognition-model-port.js').CognitionWindowContentResult | null;
  readonly windowBoundaryReview: import('./cognition-model-port.js').CognitionWindowBoundaryReview | null;
  readonly consolidationJudgment: CognitionConsolidationJudgment | null;
}

export interface CognitionSuccessfulModelOutput extends CognitionSuccessfulModelCallRecord {
  readonly interpretations: readonly CognitionInterpretationRecord[];
}

export interface CognitionInterpretationInsert {
  readonly interpretationId: string;
  readonly operationId: string;
  readonly modelCallId: string;
  readonly roundNo: number;
  readonly statement: string;
  readonly proposedType: ProposedCognitionType;
  readonly applicability: ApplicabilityProfile;
  readonly proposedAllowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: number;
  readonly assertionStatus: 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly rationaleSummary: string;
  readonly targetSpanIds: readonly string[];
  readonly sourceRevisionIds: readonly string[];
  /** Bounded semantic judgments; one canonical owner handles duplicate/relation/merge. */
  readonly relationJudgments: readonly CognitionRelationJudgment[];
  readonly createdAtMs: number;
}

export type CognitionInterpretationRecord = CognitionInterpretationInsert;

export interface CognitionProposalInsert {
  readonly proposalId: string;
  readonly proposalIdentity: string;
  readonly operationId: string;
  readonly interpretationId: string;
  readonly canonicalStatement: string;
  readonly statementDigest: string;
  readonly type: ProposedCognitionType;
  readonly applicability: ApplicabilityProfile;
  readonly effectiveAllowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: number;
  readonly assertionStatus: 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly disposition: 'COMMITTED' | 'NO_CHANGE_IDEMPOTENT' | 'DEFERRED';
  readonly cognitionId: string | null;
  readonly createdAtMs: number;
}

export interface CognitionProposalRecord extends Omit<CognitionProposalInsert, 'interpretationId'> {
  /** Null only for proposals preserved from before the Workshop link existed. */
  readonly interpretationId: string | null;
}

export interface CognitionAdmissionDecisionInsert {
  readonly admissionDecisionId: string;
  readonly operationId: string;
  readonly proposalId: string | null;
  readonly decision: 'ACCEPT' | 'REJECT' | 'DUPLICATE' | 'MERGE' | 'DEFERRED';
  readonly reasonCode: CognitionAdmissionReasonCode;
  readonly explanation: string | null;
  readonly resultCognitionId: string | null;
  readonly resultRevisionId: string | null;
  readonly createdAtMs: number;
}

/** The one canonical commit: cognition + first revision + evidence links. */
export interface CognitionCommitInsert {
  readonly cognitionId: string;
  readonly revisionId: string;
  readonly statement: string;
  readonly type: CognitionType;
  readonly applicability: ApplicabilityProfile;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: number;
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly createdByOperationId: string;
  readonly basisSpanRefs: readonly (CognitionTargetSpanRef & { readonly ordinal: number })[];
  readonly createdAtMs: number;
}

/** The durable distillation subject row (cg_distillation_states). */
export interface DistillationStateRecord {
  readonly subjectKey: string;
  readonly subjectKind: 'CONVERSATION_STREAM' | 'FILE_DISTILLATION';
  readonly agentRegistrationId: string | null;
  readonly connectorInstallationId: string | null;
  readonly nativeSessionId: string | null;
  readonly sourceRevisionId: string | null;
  readonly contiguousCoveredThroughSeq: number;
  readonly partialCoveredThroughOrdinal: number;
  readonly openTailRevisionId: string | null;
  readonly lastCoveredTurnSourceId: string | null;
  readonly processorVersion: string;
}

export type CoverageSegmentChannel = 'EXPLICIT' | 'AUTOMATIC';
export type CoverageSegmentKind = 'COVERED' | 'HOLE' | 'OPEN_TAIL';
export type CoverageWindowStatus = 'COVERED' | 'WAITING_FOR_CONTEXT' | 'FAILED';

/** The content-free window outcome (ids and counts only). */
export type WindowContentResult =
  | {
      readonly kind: 'PROPOSED';
      readonly proposalCount: number;
      readonly committedCognitionIds: readonly string[];
      readonly reinforcedCognitionIds: readonly string[];
      readonly noChangeCount: number;
      readonly deferredCount: number;
    }
  | { readonly kind: 'EVIDENCE_ONLY'; readonly reasonCode: string }
  | { readonly kind: 'NO_DURABLE_VALUE'; readonly reasonCode: string }
  | {
      readonly kind: 'DEFERRED';
      readonly reasonCode: string;
      readonly revisitTrigger: import('./cognition-model-port.js').CognitionWindowRevisitTrigger;
    }
  | { readonly kind: 'COVERED_NO_CANDIDATE'; readonly reasonCode: string };

/** Explicit work is not a model window; record its actual owner outcome. */
export interface ExplicitCoverageResult {
  readonly kind: 'EXPLICIT_HANDLED';
  readonly committedCognitionIds: readonly string[];
  readonly reinforcedCognitionIds: readonly string[];
  readonly reviewCandidateCount: number;
}

export interface ConversationEpisodeRecord {
  readonly episodeId: string;
  readonly subjectKey: string;
  readonly episodeSeq: number;
  readonly status: 'OPEN' | 'CLOSED';
  readonly startSeq: number;
  readonly endSeq: number;
  readonly boundaryReasonCode: string;
  readonly openClaimSpanRefs: readonly string[];
  readonly processorVersion: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly closedAtMs: number | null;
}

export interface CoverageSegmentInsert {
  readonly segmentId: string;
  readonly subjectKey: string;
  readonly episodeId: string | null;
  readonly contractVersion: 'P2_EXPLICIT_V1' | 'P2_FILE_V1' | 'P2_EPISODE_V1';
  readonly channel: CoverageSegmentChannel;
  readonly kind: CoverageSegmentKind;
  readonly startSeq: number;
  readonly endSeq: number;
  /** Durable scan frontier after this window; may precede endSeq while a revision is split. */
  readonly scanThroughSeq: number;
  readonly partialThroughOrdinal: number;
  readonly sourceRevisionRefs: readonly string[];
  readonly evidenceSpanRefs: readonly string[];
  readonly overlapRevisionRefs: readonly string[] | null;
  readonly windowStatus: CoverageWindowStatus;
  readonly windowResult: WindowContentResult | ExplicitCoverageResult | null;
  readonly boundaryReview: import('./cognition-model-port.js').CognitionWindowBoundaryReview | null;
  readonly revisitTrigger: import('./cognition-model-port.js').CognitionWindowRevisitTrigger | null;
  readonly gapCode: string | null;
  readonly operationId: string | null;
  readonly createdAtMs: number;
}

/** The durable window plan carried from the planning phase to the commit. */
export interface WindowPlanFacts {
  readonly episodeId: string | null;
  readonly coveredThroughSeq: number;
  readonly partialThroughOrdinal: number;
  readonly boundaryCloseAllowed: boolean;
  readonly lastTurnSourceId: string | null;
  readonly startSeq: number;
  readonly endSeq: number;
  /** Full native unit to skip if this planned call terminally fails. */
  readonly failureScanThroughSeq: number;
  readonly failureSourceRevisionRefs: readonly string[];
}

/** One persisted provenance link, including its semantic role. */
export interface CognitionRevisionEvidenceRef {
  readonly evidenceSpanId: string;
  readonly sourceRevisionId: string;
  readonly linkRole: 'BASIS' | 'COMMENT' | 'CONTEXT' | 'RELATION';
  readonly ordinal: number;
}

/**
 * One exportable current head (P2-01E): every current-head revision field the
 * human-readable export renders, plus its raw provenance refs. Provenance
 * readability is SourceEvidence truth; the export read resolves or omits refs.
 */
export interface CognitionExportRevision {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly revisionNo: number;
  readonly statement: string;
  readonly type: CognitionType;
  readonly applicability: ApplicabilityProfile;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: number;
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly revisionCreatedAtMs: number;
  readonly provenanceRefs: readonly CognitionRevisionEvidenceRef[];
}

/** The export enumeration page cap; the composer pages at exactly this size. */
export const EXPORT_ENUMERATION_MAX_PAGE = 500;

export interface CognitionExportRevisionPage {
  readonly revisions: readonly CognitionExportRevision[];
  /** Keyset cursor; null when the enumeration reached the last current head. */
  readonly nextAfterRevisionId: string | null;
}

/** A revision joined with its cognition head facts (candidate re-check). */
export interface CognitionRevisionHeadRecord {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly revisionNo: number;
  readonly statement: string;
  readonly type: CognitionType;
  readonly applicability: ApplicabilityProfile;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: number;
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly createdByOperationId: string | null;
  readonly revisionCreatedAtMs: number;
  readonly lifecycle: 'ACTIVE' | 'WITHDRAWN';
  readonly isCurrentHead: boolean;
  readonly deleted: boolean;
}

export interface ExclusiveSourceCognition {
  readonly cognitionId: string;
  readonly currentRevisionId: string;
  readonly cognitionType: CognitionType;
  readonly statementExcerpt: string;
  readonly basisCount: number;
}

export type ExclusiveSourceCognitionSnapshot =
  | {
      readonly watermark: number;
      readonly overflow: true;
      readonly items: readonly [];
    }
  | {
      readonly watermark: number;
      readonly overflow: false;
      readonly currentHeadDigest: string;
      readonly deleteCount: number;
      readonly degradeCount: number;
      readonly keepCount: number;
      readonly items: readonly ExclusiveSourceCognition[];
    };

export interface ExclusiveSourceCognitionCandidatePage {
  readonly watermark: number;
  readonly scannedCount: number;
  readonly exclusiveCount: number;
  /** Conservative item-byte floor, excluding array brackets and separators. */
  readonly minimumReceiptItemBytes: number;
  readonly nextRevisionId: string | null;
}

export const SOURCE_CASCADE_PREVIEW_MAX_ITEMS = 50_000;
export const SOURCE_CASCADE_PREVIEW_MAX_BYTES = 32 * 1024 * 1024;

export interface CognitionHeadIdentity {
  readonly watermark: number;
  readonly currentHeadDigest: string;
  readonly activeHeadCount: number;
}

/** F1-07: one verified cross-cognition relation between two revisions. */
export interface CognitionSemanticRelationInsert {
  readonly relationId: string;
  readonly fromRevisionId: string;
  readonly toRevisionId: string;
  readonly relation: CognitionRelationType;
  readonly explanation: string | null;
  readonly admissionDecisionId: string;
  readonly createdByOperationId: string;
  readonly createdAtMs: number;
}

export interface CognitionRelationCandidateInsert {
  readonly candidateId: string;
  readonly interpretationId: string;
  readonly operationId: string;
  readonly fromProposalId: string | null;
  readonly fromCognitionId: string | null;
  readonly fromRevisionId: string | null;
  readonly toRevisionId: string;
  readonly relationType: CognitionRelationType;
  readonly confidence: number;
  readonly explanation: string | null;
  readonly state: 'PROPOSED' | 'REJECTED';
  readonly decisionReasonCode: string | null;
  readonly createdAtMs: number;
}

export interface CognitionRepository extends CognitionConsolidationPersistence {
  /** Runs the callback inside one database transaction. */
  transact<T>(operation: () => T): T;
  /** Complete incrementally maintained identity used for Source cascade CAS. */
  cognitionHeadIdentity(): CognitionHeadIdentity;
  insertTrigger(record: CognitionTriggerInsert): void;
  insertOperation(record: CognitionOperationInsert): void;
  /** One keyset page of the Cognition-only Source cascade candidate scan. */
  scanExclusiveSourceDeletionCandidates(input: {
    readonly sourceRevisionIds: readonly string[];
    readonly afterRevisionId: string | null;
    readonly limit: number;
  }): ExclusiveSourceCognitionCandidatePage;
  /** Second bounded phase; null means the monotonic head watermark moved. */
  materializeExclusiveSourceDeletionSnapshot(input: {
    readonly sourceRevisionIds: readonly string[];
    readonly expectedWatermark: number;
    readonly expectedCount: number;
  }): ExclusiveSourceCognitionSnapshot | null;
  retractExclusiveSourceCognitions(input: {
    readonly operationId: string;
    readonly items: readonly ExclusiveSourceCognition[];
    readonly createdAtMs: number;
  }): void;
  insertExplicitCommand(record: CognitionExplicitCommandInsert): void;
  redactEvolutionCorrectionText(commandId: string): void;
  creationOperationForRevision(revisionId: string): string | null;
  getOperation(operationId: string): CognitionOperationRecord | null;
  listEvolutionFailureTraces(limit: number): readonly import('./cognition-failure-trace.js').CognitionFailureTrace[];
  listModelRouteTraces(
    operationKind: 'INTERPRETATION' | 'CONSOLIDATION',
    limit: number,
  ): readonly import('./cognition-failure-trace.js').CognitionFailureTrace[];
  listEvolutionFailureTracesAfter(afterSeq: number, limit: number): readonly import('./cognition-failure-trace.js').CognitionFailureTrace[];
  findCommandByIdempotency(channel: CognitionChannel, callerIdempotencyKey: string): CognitionCommandRecord | null;
  findCommandByOperationId(operationId: string): CognitionCommandRecord | null;
  findActiveCommandByTarget(cognitionId: string): CognitionCommandRecord | null;
  findCommandById(commandId: string): CognitionCommandRecord | null;
  /** Persists the resolved target span refs and the barrier observation. */
  updateTriggerTargetRefs(
    triggerId: string,
    sourceRevisionId: string | null,
    targetSpanRefs: readonly CognitionTargetSpanRef[],
    contextSpanRefs: readonly CognitionTargetSpanRef[],
    observedDeletionGeneration: number,
  ): void;
  claimDue(nowMs: number, limit: number, leaseMs: number): CognitionOperationClaim[];
  claimSpecific(operationId: string, leaseMs: number): CognitionOperationClaim | null;
  renewClaim(operationId: string, claimToken: string, leaseUntilMs: number): boolean;
  /** Startup and periodic recovery; interpreting becomes retry_pending for a redrive. */
  recoverExpiredClaims(nowMs: number, errorCode: string): number;
  /** CAS on the held claim token; false means the claim is no longer held. */
  transitionOperation(operationId: string, claimToken: string, transition: CognitionOperationTransition): boolean;
  /** CAS on "not yet final": the first final answer wins. */
  finalizeCommand(commandId: string, finalization: CognitionCommandFinalization): boolean;
  finalizeCommandForOperation(operationId: string, finalization: CognitionCommandFinalization): boolean;
  markCommandNotificationDelivered(commandId: string, deliveredAtMs: number): boolean;
  insertModelCall(record: CognitionModelCallInsert): void;
  freezeModelPreparation(operationId: string, claimToken: string, preparation: CognitionModelPreparation): boolean;
  insertModelAttempt(record: CognitionModelAttemptInsert): void;
  settleModelAttempt(attemptId: string, settlement: CognitionModelAttemptSettlement): void;
  modelAttemptSummary(modelCallId: string): CognitionModelAttemptSummary;
  hasUnsettledModelRound(operationId: string): boolean;
  successfulModelOutput(operationId: string): CognitionSuccessfulModelOutput | null;
  insertInterpretation(record: CognitionInterpretationInsert): void;
  findProposalByIdentity(proposalIdentity: string): CognitionProposalRecord | null;
  insertProposal(record: CognitionProposalInsert): void;
  insertAdmissionDecision(record: CognitionAdmissionDecisionInsert): void;
  attachProposalAdmissionDecision(proposalId: string, admissionDecisionId: string): void;
  /** Cognition head + first revision + BASIS evidence links in one call. */
  insertCognitionWithFirstRevision(record: CognitionCommitInsert): void;
  // ---- F1-06: distillation state, coverage, succession and head CAS ----
  ensureDistillationState(input: {
    readonly subjectKey: string;
    readonly subjectKind: 'CONVERSATION_STREAM' | 'FILE_DISTILLATION';
    readonly agentRegistrationId: string | null;
    readonly connectorInstallationId: string | null;
    readonly nativeSessionId: string | null;
    readonly sourceRevisionId: string | null;
    readonly processorVersion: string;
    readonly nowMs: number;
  }): DistillationStateRecord;
  getDistillationState(subjectKey: string): DistillationStateRecord | null;
  updateDistillationState(
    subjectKey: string,
    patch: {
      readonly contiguousCoveredThroughSeq?: number | undefined;
      readonly partialCoveredThroughOrdinal?: number | undefined;
      readonly openTailRevisionId?: string | null | undefined;
      readonly lastCoveredTurnSourceId?: string | null | undefined;
    },
    updatedAtMs: number,
  ): void;
  insertCoverageSegment(record: CoverageSegmentInsert): void;
  getOpenConversationEpisode(subjectKey: string): ConversationEpisodeRecord | null;
  createConversationEpisode(input: {
    readonly episodeId: string;
    readonly subjectKey: string;
    readonly startSeq: number;
    readonly processorVersion: string;
    readonly createdAtMs: number;
  }): ConversationEpisodeRecord;
  updateConversationEpisode(input: {
    readonly episodeId: string;
    readonly endSeq: number;
    readonly boundaryReasonCode: string;
    readonly openClaimSpanRefs: readonly string[];
    readonly close: boolean;
    readonly updatedAtMs: number;
  }): void;
  coverageScanProgress(subjectKey: string): {
    readonly scanThroughSeq: number;
    readonly partialThroughOrdinal: number;
  };
  contiguousCoveredThroughSeq(subjectKey: string, candidateEndSeq: number): number;
  /** Idempotence probe for open-tail and structural-hole segments. */
  hasCoverageSegment(subjectKey: string, kind: CoverageSegmentKind, gapCode: string, startSeq: number): boolean;
  /** A live automatic/file operation of this subject, if one exists. */
  findNonTerminalSubjectOperationId(subjectKey: string): string | null;
  /** Persists the planned window refs and its durable cursor facts. */
  updateTriggerWindowPlan(
    triggerId: string,
    targetSpanRefs: readonly CognitionTargetSpanRef[],
    contextSpanRefs: readonly CognitionTargetSpanRef[],
    observedDeletionGeneration: number,
    plan: WindowPlanFacts,
  ): void;
  /** Revision + cognition head facts (candidate re-verification). */
  getRevisionHead(revisionId: string): CognitionRevisionHeadRecord | null;
  /** The current head of one cognition (null when the cognition is unknown). */
  getCurrentHead(cognitionId: string): CognitionRevisionHeadRecord | null;
  /** Whether a revision is owned by the structured JudgmentStandard correction path. */
  hasJudgmentStandardPayload(revisionId: string): boolean;
  /** Copies an unchanged structured payload onto its generic RETRACTS successor. */
  copyJudgmentStandardPayloadForRetraction(sourceRevisionId: string, targetRevisionId: string, createdAtMs: number): boolean;
  /** The raw BASIS links of one revision (span + source revision ids). */
  listRevisionBasisRefs(revisionId: string): readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[];
  /** All provenance links, preserving BASIS/SUPPORT for F1-10 re-evaluation. */
  listRevisionEvidenceRefs(revisionId: string): readonly CognitionRevisionEvidenceRef[];
  /** Bounded Context reads batch candidate provenance without weakening owner checks. */
  listRevisionEvidenceRefsForRevisions(revisionIds: readonly string[]): readonly (CognitionRevisionEvidenceRef & { readonly revisionId: string })[];
  /** Bounded Context reads batch candidate heads before SourceEvidence re-checks them. */
  listRevisionHeads(revisionIds: readonly string[]): readonly CognitionRevisionHeadRecord[];
  /** Current accepted CONTRADICTS edges for bounded Context candidates. */
  listConflictedRevisionIds(revisionIds: readonly string[]): readonly string[];
  /** Immutable successor + parent link + merged BASIS links, in one call. */
  insertRevisionSuccessor(record: CognitionSuccessorInsert): void;
  /** One all-or-nothing successor with every current parent and secondary head withdrawn. */
  commitMultiHeadMerge(record: CognitionMultiHeadMergeInsert): void;
  /** The current-head CAS: false means the head moved underneath us. */
  compareAndSwapHead(cognitionId: string, expectedCurrentRevisionId: string, nextCurrentRevisionId: string, nextLifecycle?: 'ACTIVE' | 'WITHDRAWN'): boolean;
  /** One admitted revision-bound semantic relation row. */
  insertSemanticRelation(record: CognitionSemanticRelationInsert): void;
  insertRelationCandidate(record: CognitionRelationCandidateInsert): void;
  acceptRelationCandidate(input: {
    readonly candidateId: string;
    readonly fromProposalId: string;
    readonly fromCognitionId: string;
    readonly fromRevisionId: string;
    readonly admissionDecisionId: string;
    readonly relationId: string;
    readonly updatedAtMs: number;
  }): void;
  /** Every current-head revision of an ACTIVE, non-deleted cognition. */
  readLexicalProjection(revisionId: string): CognitionLexicalProjection | null;
  listCurrentRevisionRefs(): readonly {
    readonly revisionId: string;
    readonly cognitionId: string;
  }[];
  /**
   * Bounded keyset page of current heads for the human-readable export (P2-01E):
   * full revision fields and raw provenance refs, ordered by revision id.
   */
  enumerateExportableRevisions(input: { readonly afterRevisionId: string | null; readonly limit: number }): CognitionExportRevisionPage;
  /** Cognition revision ids whose BASIS cites any of these Source revisions. */
  revisionIdsWithBasisIn(sourceRevisionIds: readonly string[]): readonly string[];
  /** A DEFERRED-held proposal identity converges to the commit that produced it. */
  commitExistingProposal(proposalId: string, cognitionId: string, changedAtMs: number): boolean;
}

/** The narrow Evidence read the Cognition owner may use. */
export interface CognitionEvidencePort {
  read(request: EvidenceReadRequest): EvidenceBundle;
  resolveExactQuote(input: { quote: string }): Promise<ExactQuoteResolution>;
  findSourceDeletionTarget(sourceId: string): {
    readonly sourceId: string;
    readonly sourceGeneration: number;
  } | null;
  /** Id-only source dependency read for deletion re-evaluation. */
  listSourceRevisionIds(sourceId: string): readonly string[];
  /** F1-06 read-only coverage windows (SourceEvidence never learns why). */
  readConversationStreamWindow(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    afterAcceptanceSeq: number;
    limit: number;
  }): ConversationStreamWindow;
  readFileDistillationWindow(sourceRevisionId: string): FileDistillationWindow | null;
  /** Byte-verified paragraph sub-spans for token-safe chunking (idempotent). */
  ensureParagraphSpans(sourceRevisionId: string): EvidenceSpanView[];
  /** The durable-subject facts of one revision (null when ineligible). */
  distillationSubjectForRevision(sourceRevisionId: string): SourceDistillationContext | null;
  /** The bounded most recent span of one role (Hook target level 3). */
  findLatestRoleSpan(role: 'AGENT_GENERATED'): EvidenceSpanView | null;
}

/** The narrow eligibility/barrier read the Cognition owner may use. */
export interface CognitionEligibilityPort {
  checkEligibility(request: DataEligibilityRequest): DataEligibility;
  deletionBarrierFor(targetType: string, targetKey: string): { generation: number; sourceGeneration: number } | null;
}

/** The resolved active LLM profile for one interpretation round. */
export interface CognitionModelResolution {
  readonly adapter: CognitionModelPort;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly destinationFingerprint: string;
  readonly capabilityFingerprint: string;
  readonly timeoutMs: number;
}

export interface CognitionTerminalFailure {
  readonly operationId: string;
  readonly errorCode: string;
  readonly attempts: number;
}
