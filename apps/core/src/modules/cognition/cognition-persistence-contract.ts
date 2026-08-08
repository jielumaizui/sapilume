import type {
  DataEligibility,
  DataEligibilityRequest,
  SourceDeletionTarget,
} from '../data-lifecycle/data-lifecycle.js';
import type { ProcessingLocation } from '../data-lifecycle/data-lifecycle-contract.js';
import type {
  ConversationStreamWindow,
  EvidenceBundle,
  EvidenceReadRequest,
  EvidenceSpanView,
  FileDistillationWindow,
  SourceDistillationContext,
} from '../source-evidence/source-evidence-contract.js';
import type { ExactQuoteResolution } from '../source-evidence/source-evidence.js';
import type {
  CognitionChannel,
  CognitionCommandKind,
  CognitionOperationState,
  CognitionPermissionSnapshot,
  CognitionTargetHint,
  CognitionTargetSpanRef,
  EffectiveCognitionScope,
  ExplicitCommandResult,
  CognitionTriggerKind,
} from './cognition-contract.js';
import type {
  AllowedInfluence,
  CognitionModelPort,
  CognitionType,
  TemporalValidity,
} from './cognition-model-port.js';

// ---------------------------------------------------------------------------
// Cognition persistence seam: record shapes and the repository interface.
// Implementations may only mutate cg_* state.
// ---------------------------------------------------------------------------

export interface CognitionTriggerInsert {
  readonly triggerId: string;
  readonly kind: CognitionTriggerKind;
  readonly sourceRevisionId: string | null;
  readonly observedDeletionGeneration: number;
  readonly processorVersion: string;
  readonly priority: number;
  readonly createdAtMs: number;
  /** F1-06: the durable subject of an automatic/file trigger (null for explicit). */
  readonly subjectKey?: string | null;
}

export interface CognitionOperationInsert {
  readonly operationId: string;
  readonly triggerId: string;
  readonly state: CognitionOperationState;
  readonly inputDigest: string;
  readonly permissionSnapshot: CognitionPermissionSnapshot | null;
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
  readonly projectId: string | null;
  readonly callerIdempotencyKey: string;
  readonly agentRegistrationId: string | null;
  readonly targetHint: CognitionTargetHint | null;
  readonly finalResult: ExplicitCommandResult | null;
  readonly finalCognitionId: string | null;
  readonly finalDetailCode: string | null;
  readonly notificationDeliveredAtMs: number | null;
  readonly createdAtMs: number;
  readonly finalizedAtMs: number | null;
}

/** The operation row joined with its trigger facts. */
export interface CognitionOperationRecord {
  readonly operationId: string;
  readonly triggerId: string;
  readonly state: CognitionOperationState;
  readonly inputDigest: string;
  readonly permissionSnapshot: CognitionPermissionSnapshot | null;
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
  readonly triggerKind: CognitionTriggerKind;
  readonly sourceRevisionId: string | null;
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
  readonly projectId: string | null;
  readonly callerIdempotencyKey: string;
  readonly agentRegistrationId: string | null;
  readonly targetHint: CognitionTargetHint | null;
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
  readonly createdAtMs: number;
}

export interface CognitionInterpretationInsert {
  readonly interpretationId: string;
  readonly operationId: string;
  readonly modelCallId: string;
  readonly roundNo: number;
  readonly statement: string;
  readonly proposedType: CognitionType;
  readonly proposedScope: 'TASK_LOCAL' | 'PROJECT' | 'PROJECT_AGENT' | 'USER_GLOBAL';
  readonly proposedAllowedInfluence: readonly AllowedInfluence[];
  readonly persistence: 'DURABLE' | 'TASK_LOCAL';
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: 'LOW' | 'MEDIUM' | 'HIGH';
  readonly targetSpanIds: readonly string[];
  readonly sourceRevisionIds: readonly string[];
  /** F1-07: the model's relation claim (all-or-nothing pair, may both be null). */
  readonly relationKind: 'SAME' | 'NARROWS' | 'CONTRADICTS' | null;
  readonly relationRevisionId: string | null;
  readonly createdAtMs: number;
}

export type CognitionInterpretationRecord = CognitionInterpretationInsert;

export interface CognitionProposalInsert {
  readonly proposalId: string;
  readonly proposalIdentity: string;
  readonly operationId: string;
  readonly canonicalStatement: string;
  readonly statementDigest: string;
  readonly type: CognitionType;
  readonly effectiveScope: EffectiveCognitionScope;
  readonly scopeProjectId: string;
  readonly scopeAgentRegistrationId: string | null;
  readonly effectiveAllowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly disposition: 'COMMITTED' | 'NO_CHANGE_IDEMPOTENT' | 'DEFERRED';
  readonly cognitionId: string | null;
  readonly createdAtMs: number;
}

export type CognitionProposalRecord = CognitionProposalInsert;

/** Opaque UserControl authorization provenance for a USER_GLOBAL revision. */
export interface ScopeAuthorizationProvenance {
  readonly kind: 'COMMAND_TEXT' | 'BROWSER_SCOPE_DIALOG';
  readonly commandId: string;
}

/** The one canonical commit: cognition + first revision + evidence links. */
export interface CognitionCommitInsert {
  readonly cognitionId: string;
  readonly revisionId: string;
  readonly statement: string;
  readonly type: CognitionType;
  readonly effectiveScope: EffectiveCognitionScope;
  readonly scopeProjectId: string;
  readonly scopeAgentRegistrationId: string | null;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: 'LOW' | 'MEDIUM' | 'HIGH';
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly createdByOperationId: string;
  readonly scopeAuthorization?: ScopeAuthorizationProvenance | null;
  readonly basisSpanRefs: readonly (CognitionTargetSpanRef & { readonly ordinal: number })[];
  readonly createdAtMs: number;
}

// ---------------------------------------------------------------------------
// F1-06: distillation state, coverage segments and revision succession.
// ---------------------------------------------------------------------------

/** The durable distillation subject row (cg_distillation_states). */
export interface DistillationStateRecord {
  readonly subjectKey: string;
  readonly subjectKind: 'CONVERSATION_STREAM' | 'FILE_DISTILLATION';
  readonly agentRegistrationId: string | null;
  readonly connectorInstallationId: string | null;
  readonly nativeSessionId: string | null;
  readonly projectId: string;
  readonly sourceRevisionId: string | null;
  readonly contiguousCoveredThroughSeq: number;
  readonly partialCoveredThroughOrdinal: number;
  readonly openTailRevisionId: string | null;
  readonly lastCoveredTurnSourceId: string | null;
  readonly processorVersion: string;
}

export type CoverageSegmentChannel = 'EXPLICIT' | 'AUTOMATIC';
export type CoverageSegmentKind = 'COVERED' | 'HOLE' | 'OPEN_TAIL';
export type CoverageWindowStatus =
  | 'COVERED'
  | 'COVERED_NO_ADMISSIBLE'
  | 'EXPLICIT_TARGET'
  | 'MODEL_FAILED'
  | 'CHUNK_EXCEEDS_BUDGET'
  | 'OPEN_TAIL';

/** The content-free window outcome (ids and counts only). */
export interface WindowContentResult {
  readonly committedCognitionIds: readonly string[];
  readonly reinforcedCognitionIds: readonly string[];
  readonly noChangeCount: number;
  readonly deferredCount: number;
}

export interface CoverageSegmentInsert {
  readonly segmentId: string;
  readonly subjectKey: string;
  readonly channel: CoverageSegmentChannel;
  readonly kind: CoverageSegmentKind;
  readonly startSeq: number;
  readonly endSeq: number;
  readonly sourceRevisionRefs: readonly string[];
  readonly evidenceSpanRefs: readonly string[];
  readonly overlapRevisionRefs: readonly string[] | null;
  readonly windowStatus: CoverageWindowStatus;
  readonly windowResult: WindowContentResult | null;
  readonly operationId: string | null;
  readonly createdAtMs: number;
}

/** The durable window plan carried from the planning phase to the commit. */
export interface WindowPlanFacts {
  readonly coveredThroughSeq: number;
  readonly partialThroughOrdinal: number;
  readonly lastTurnSourceId: string | null;
  readonly startSeq: number;
  readonly endSeq: number;
}

/** One immutable successor revision of a reinforced cognition (F1-06). */
export interface CognitionSuccessorInsert {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly revisionNo: number;
  readonly statement: string;
  readonly type: CognitionType;
  readonly effectiveScope: EffectiveCognitionScope;
  readonly scopeProjectId: string;
  readonly scopeAgentRegistrationId: string | null;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: 'LOW' | 'MEDIUM' | 'HIGH';
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly createdByOperationId: string;
  readonly scopeAuthorization?: ScopeAuthorizationProvenance | null;
  readonly parentRevisionId: string;
  /** Reinforcement is F1-06; direct correction/scope/withdraw use SUPERSEDES. */
  readonly parentRelation?: 'REINFORCEMENT' | 'SUPERSEDES';
  readonly basisSpanRefs: readonly (CognitionTargetSpanRef & { readonly ordinal: number })[];
  readonly supportSpanRefs?: readonly (CognitionTargetSpanRef & { readonly ordinal: number })[];
  readonly createdAtMs: number;
}

/** One persisted provenance link, including its semantic role. */
export interface CognitionRevisionEvidenceRef {
  readonly evidenceSpanId: string;
  readonly sourceRevisionId: string;
  readonly linkRole: 'BASIS' | 'SUPPORT';
  readonly ordinal: number;
}

/** Cognition-owned causal fact while a deleted-source head is re-evaluated. */
export interface SourceChangeSuspension {
  readonly operationId: string;
  readonly cognitionId: string;
  readonly suspendedRevisionId: string;
  readonly sourceId: string;
  readonly sourceRevisionId: string;
  readonly deletionGeneration: number;
}

/** A revision joined with its cognition head facts (candidate re-check). */
export interface CognitionRevisionHeadRecord {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly revisionNo: number;
  readonly statement: string;
  readonly type: CognitionType;
  readonly effectiveScope: EffectiveCognitionScope;
  readonly scopeProjectId: string;
  readonly scopeAgentRegistrationId: string | null;
  readonly scopeAuthorization: ScopeAuthorizationProvenance | null;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: 'LOW' | 'MEDIUM' | 'HIGH';
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly createdByOperationId: string;
  readonly revisionCreatedAtMs: number;
  readonly lifecycle: 'ACTIVE' | 'WITHDRAWN';
  readonly isCurrentHead: boolean;
  readonly deleted: boolean;
}

/** F1-07: one verified cross-cognition relation between two revisions. */
export interface CognitionSemanticRelationInsert {
  readonly relationId: string;
  readonly revisionId: string;
  readonly relatedRevisionId: string;
  readonly relation: 'NARROWS' | 'CONTRADICTS';
  readonly createdByOperationId: string;
  readonly createdAtMs: number;
}

export interface CognitionRepository {
  /** Runs the callback inside one database transaction. */
  transact<T>(operation: () => T): T;
  insertTrigger(record: CognitionTriggerInsert): void;
  insertOperation(record: CognitionOperationInsert): void;
  insertExplicitCommand(record: CognitionExplicitCommandInsert): void;
  getOperation(operationId: string): CognitionOperationRecord | null;
  findCommandByIdempotency(
    channel: CognitionChannel,
    callerIdempotencyKey: string,
  ): CognitionCommandRecord | null;
  findCommandByOperationId(operationId: string): CognitionCommandRecord | null;
  findCommandById(commandId: string): CognitionCommandRecord | null;
  /** Persists the resolved target span refs and the barrier observation. */
  updateTriggerTargetRefs(
    triggerId: string,
    sourceRevisionId: string | null,
    targetSpanRefs: readonly CognitionTargetSpanRef[],
    contextSpanRefs: readonly CognitionTargetSpanRef[] | null,
    observedDeletionGeneration: number,
  ): void;
  claimDue(nowMs: number, limit: number, leaseMs: number): CognitionOperationClaim[];
  claimSpecific(operationId: string, leaseMs: number): CognitionOperationClaim | null;
  renewClaim(operationId: string, claimToken: string, leaseUntilMs: number): boolean;
  /** Restart-only recovery; interpreting becomes retry_pending for a redrive. */
  recoverExpiredClaims(nowMs: number, errorCode: string): number;
  /** CAS on the held claim token; false means the claim is no longer held. */
  transitionOperation(
    operationId: string,
    claimToken: string,
    transition: CognitionOperationTransition,
  ): boolean;
  /** CAS on "not yet final": the first final answer wins. */
  finalizeCommand(commandId: string, finalization: CognitionCommandFinalization): boolean;
  finalizeCommandForOperation(
    operationId: string,
    finalization: CognitionCommandFinalization,
  ): boolean;
  markCommandNotificationDelivered(commandId: string, deliveredAtMs: number): boolean;
  /** Non-terminal operations with their resolved target refs (delete sweep). */
  listNonTerminalOperationTargets(): Array<{
    operationId: string;
    targetSpanRefs: readonly CognitionTargetSpanRef[];
  }>;
  /** Delete sweep: discard a non-terminal operation and clear any live claim. */
  discardOperationForDeletedSource(operationId: string, terminalAtMs: number): boolean;
  insertModelCall(record: CognitionModelCallInsert): void;
  insertInterpretation(record: CognitionInterpretationInsert): void;
  listInterpretations(operationId: string): CognitionInterpretationRecord[];
  findProposalByIdentity(proposalIdentity: string): CognitionProposalRecord | null;
  insertProposal(record: CognitionProposalInsert): void;
  /** Cognition head + first revision + BASIS evidence links in one call. */
  insertCognitionWithFirstRevision(record: CognitionCommitInsert): void;
  // ---- F1-06: distillation state, coverage, succession and head CAS ----
  ensureDistillationState(input: {
    readonly subjectKey: string;
    readonly subjectKind: 'CONVERSATION_STREAM' | 'FILE_DISTILLATION';
    readonly agentRegistrationId: string | null;
    readonly connectorInstallationId: string | null;
    readonly nativeSessionId: string | null;
    readonly projectId: string;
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
  /** Idempotence probe for open-tail and structural-hole segments. */
  hasCoverageSegment(
    subjectKey: string,
    kind: CoverageSegmentKind,
    windowStatus: CoverageWindowStatus,
    startSeq: number,
  ): boolean;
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
  /** The raw BASIS links of one revision (span + source revision ids). */
  listRevisionBasisRefs(
    revisionId: string,
  ): readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[];
  /** All provenance links, preserving BASIS/SUPPORT for F1-10 re-evaluation. */
  listRevisionEvidenceRefs(revisionId: string): readonly CognitionRevisionEvidenceRef[];
  /** Bounded Context reads batch candidate provenance without weakening owner checks. */
  listRevisionEvidenceRefsForRevisions(revisionIds: readonly string[]): readonly (
    CognitionRevisionEvidenceRef & { readonly revisionId: string }
  )[];
  /** Bounded Context reads batch candidate heads before SourceEvidence re-checks them. */
  listRevisionHeads(revisionIds: readonly string[]): readonly CognitionRevisionHeadRecord[];
  upsertSourceChangeSuspension(input: SourceChangeSuspension & { readonly createdAtMs: number }): void;
  listSourceChangeSuspensions(cognitionId: string): readonly SourceChangeSuspension[];
  cognitionIdsSuspendedBySourceChangeOperation(operationId: string): readonly string[];
  isSourceChangeSuspended(cognitionId: string): boolean;
  /** The suspended subset of a bounded candidate set. */
  suspendedCognitionIds(cognitionIds: readonly string[]): readonly string[];
  clearSourceChangeSuspensions(cognitionId: string): void;
  /** Immutable successor + parent link + merged BASIS links, in one call. */
  insertRevisionSuccessor(record: CognitionSuccessorInsert): void;
  /** The current-head CAS: false means the head moved underneath us. */
  compareAndSwapHead(
    cognitionId: string,
    expectedCurrentRevisionId: string,
    nextCurrentRevisionId: string,
    nextLifecycle?: 'ACTIVE' | 'WITHDRAWN',
  ): boolean;
  /** F1-07: one verified semantic relation row (NARROWS / CONTRADICTS). */
  insertSemanticRelation(record: CognitionSemanticRelationInsert): void;
  /** Every current-head revision of an ACTIVE, non-deleted cognition. */
  listCurrentRevisionRefs(): readonly {
    readonly revisionId: string;
    readonly cognitionId: string;
  }[];
  /** Cognition revision ids whose BASIS cites any of these Source revisions. */
  revisionIdsWithBasisIn(sourceRevisionIds: readonly string[]): readonly string[];
  /** Cognition revision ids whose BASIS or SUPPORT cites any Source revision. */
  revisionIdsWithEvidenceIn(sourceRevisionIds: readonly string[]): readonly string[];
  /** A DEFERRED-held proposal identity converges to the commit that produced it. */
  commitExistingProposal(proposalId: string, cognitionId: string): boolean;
}

/** The narrow Evidence read the Cognition owner may use. */
export interface CognitionEvidencePort {
  read(request: EvidenceReadRequest): EvidenceBundle;
  resolveExactQuote(input: { projectId: string; quote: string }): ExactQuoteResolution;
  /** Metadata-only exact-ref lookup used by the pre-delete sweep. */
  findEvidenceTargetRefs(input: {
    projectId: string;
    evidenceSpanIds: readonly string[];
  }): readonly CognitionTargetSpanRef[];
  findSourceDeletionTarget(sourceId: string): SourceDeletionTarget | null;
  /** Id-only source dependency read for deletion re-evaluation. */
  listSourceRevisionIds(sourceId: string): readonly string[];
  /** F1-06 read-only coverage windows (SourceEvidence never learns why). */
  readConversationStreamWindow(input: {
    projectId: string;
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    afterAcceptanceSeq: number;
    limit: number;
  }): ConversationStreamWindow;
  readFileDistillationWindow(input: {
    projectId: string;
    sourceRevisionId: string;
  }): FileDistillationWindow | null;
  /** Byte-verified paragraph sub-spans for token-safe chunking (idempotent). */
  ensureParagraphSpans(sourceRevisionId: string): EvidenceSpanView[];
  /** The durable-subject facts of one revision (null when ineligible). */
  distillationSubjectForRevision(sourceRevisionId: string): SourceDistillationContext | null;
  /** The bounded most recent span of one role in the Project (Hook target level 3). */
  findLatestRoleSpan(projectId: string, role: 'AGENT_GENERATED'): EvidenceSpanView | null;
}

/** The narrow eligibility/barrier read the Cognition owner may use. */
export interface CognitionEligibilityPort {
  checkEligibility(request: DataEligibilityRequest): DataEligibility;
  deletionBarrierFor(
    targetType: string,
    targetKey: string,
  ): { generation: number; sourceGeneration: number } | null;
}

/** The resolved active model for one interpretation round. */
export interface CognitionModelResolution {
  readonly adapter: CognitionModelPort;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly processingLocation: ProcessingLocation;
}

export interface CognitionTerminalFailure {
  readonly operationId: string;
  readonly errorCode: string;
  readonly attempts: number;
}

/** Metadata-only impact of deleting one Source from current Cognition heads. */
export interface SourceDeletionCognitionImpact {
  readonly affectedCognitionCount: number;
  readonly successorCount: number;
  readonly retractionCount: number;
}
