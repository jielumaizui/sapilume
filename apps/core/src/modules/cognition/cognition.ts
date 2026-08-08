import { createHash, randomUUID } from 'node:crypto';
import type {
  OwnerWorkClaim,
  OwnerWorkFailure,
  OwnerWorkParticipant,
} from '../../support/durable-work/owner-work-contract.js';
import type {
  DataEligibility,
  DataEligibilityRequest,
  DeletionRetryPolicy,
  LifecycleParticipant,
  LifecycleOperation,
  ParticipantResult,
} from '../data-lifecycle/data-lifecycle.js';
import { sourceDeletionBarrierKey } from '../data-lifecycle/data-lifecycle-contract.js';
import type {
  ConfigurationStore,
  ConversationStreamWindow,
  EvidenceBundle,
  EvidenceReadRequest,
  EvidenceSpanView,
  FileDistillationWindow,
  SourceDistillationContext,
} from '../source-evidence/source-evidence-contract.js';
import { ConfigurationValueInvalid } from '../source-evidence/source-evidence.js';
import type { ExactQuoteResolution } from '../source-evidence/source-evidence.js';
import type { SourceDeletionTarget } from '../data-lifecycle/data-lifecycle.js';
import {
  CognitionModelCallAborted,
  CognitionModelEvidenceTimeSchema,
  CognitionInterpretationBatchSchema,
  CognitionModelPermanentFailure,
  CognitionModelTransientFailure,
  canonicalTemporalValidity,
  temporalValidityEquals,
  type CognitionModelCandidateRevision,
  type CognitionInterpretationBatch,
  type CognitionModelPort,
  type CognitionModelRequest,
  type CognitionModelSpanRole,
} from './cognition-model-port.js';
import {
  COGNITION_AUTOMATIC_PROCESSOR_VERSION,
  COGNITION_AUTOMATIC_WINDOW_PRIORITY,
  COGNITION_EXPLICIT_COMMAND_PRIORITY,
  COGNITION_MANUAL_FILE_PRIORITY,
  COGNITION_PROCESSOR_VERSION,
  COGNITION_RELATION_CANDIDATE_LIMIT,
  COGNITION_TERMINAL_STATES,
  CognitionCommandInvalid,
  CognitionLexicalIndexStale,
  CognitionStateCorrupt,
  CognitionSubmitRequestSchema,
  CognitionWorkInvariantViolation,
  SOURCE_ROLE_ALLOWED_TYPES,
  TERMINAL_STATE_TO_FINAL_RESULT,
  TYPE_ALLOWED_INFLUENCE,
  cognitionProposalIdentity,
  distillationSubjectKey,
  normalizeStatementText,
  type CognitionChannel,
  type CognitionCommandKind,
  type CognitionCommandView,
  type CognitionLexicalProjection,
  type CognitionLexicalReceiptSink,
  type CognitionOperationState,
  type CognitionPermissionSnapshot,
  type CognitionReadPort,
  type CognitionRelationCandidatePort,
  type CognitionSubmitReceipt,
  type CognitionTargetSpanRef,
  type ContextCandidateInspection,
  type CurrentCognitionRevision,
  type DistillationSubjectRef,
  type ExplicitCommandResult,
} from './cognition-contract.js';
import type { AllowedInfluence, CognitionType, TemporalValidity } from './cognition-model-port.js';
import type { ProcessingLocation } from '../data-lifecycle/data-lifecycle-contract.js';
import type { EffectiveCognitionScope, CognitionTargetHint, CognitionTriggerKind } from './cognition-contract.js';
import {
  DISTILLATION_WINDOW_MAX_SPANS,
  STREAM_WINDOW_REVISION_READ_LIMIT,
  estimateSpanTokens,
  packOverlapUnits,
  planFileWindow,
  planStreamWindow,
  type CoverageTurnFacts,
  type CoverageUnitFacts,
} from './coverage-planning.js';
import type { DistillationConfiguration } from './distillation-configuration.js';
import { CognitionContextReadFacade } from './cognition-context-read-facade.js';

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

/** UserControl owns the explicit authorization and shape of a scope change. */
export interface CognitionScopeAuthorizationPort {
  authorizeCognitionScopeChange(input: {
    readonly projectId: string;
    readonly requestedScope: EffectiveCognitionScope;
    readonly scopeAgentRegistrationId: string | null;
    readonly commandChannel: CognitionChannel;
    /** The original user command is the only textual authorization evidence. */
    readonly commandText: string;
    /** Opaque existing command identity; its text is not copied into a new owner. */
    readonly commandId: string;
    readonly authorizationBasis: 'COMMAND_TEXT' | 'BROWSER_SCOPE_DIALOG';
  }): {
    readonly effectiveScope: EffectiveCognitionScope;
    readonly scopeAgentRegistrationId: string | null;
    readonly authorizationBasis: 'COMMAND_TEXT' | 'BROWSER_SCOPE_DIALOG' | null;
    readonly authorizationCommandId: string | null;
  };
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

// ---------------------------------------------------------------------------
// CognitionConfiguration: the F1-05 typed keys plus the F1-07 rebase bound
// (implementation plan §9.5)
// ---------------------------------------------------------------------------

export const COGNITION_INTERPRETATION_MAX_ROUNDS_KEY = 'cognition.interpretation.max_rounds';
export const COGNITION_MODEL_TOTAL_ATTEMPTS_KEY = 'cognition.model.total_attempts';
export const COGNITION_MODEL_STRUCTURED_REPAIR_KEY = 'cognition.model.structured_repair';
export const COGNITION_MODEL_CONCURRENCY_KEY = 'cognition.model.concurrency';
/** F1-07: the semantic rebase bound consumed by the head-CAS conflict path. */
export const COGNITION_SEMANTIC_REBASE_MAX_KEY = 'cognition.semantic_rebase.max';

const COGNITION_CONFIGURATION_KEYS = {
  [COGNITION_INTERPRETATION_MAX_ROUNDS_KEY]: { defaultValue: 3, hardMinimum: 1, hardMaximum: 3 },
  [COGNITION_MODEL_TOTAL_ATTEMPTS_KEY]: { defaultValue: 3, hardMinimum: 1, hardMaximum: 3 },
  [COGNITION_MODEL_STRUCTURED_REPAIR_KEY]: { defaultValue: 1, hardMinimum: 0, hardMaximum: 1 },
  [COGNITION_MODEL_CONCURRENCY_KEY]: { defaultValue: 1, hardMinimum: 1, hardMaximum: 1 },
  [COGNITION_SEMANTIC_REBASE_MAX_KEY]: { defaultValue: 2, hardMinimum: 0, hardMaximum: 2 },
} as const;

export type CognitionConfigurationKey = keyof typeof COGNITION_CONFIGURATION_KEYS;
export const COGNITION_CONFIGURATION_KEY_LIST = Object.keys(
  COGNITION_CONFIGURATION_KEYS,
) as readonly CognitionConfigurationKey[];

export function cognitionConfigurationKeyBounds(key: CognitionConfigurationKey): {
  defaultValue: number;
  hardMinimum: number;
  hardMaximum: number;
} {
  return COGNITION_CONFIGURATION_KEYS[key];
}

export interface CognitionConfigurationView {
  readonly savedValue: number | null;
  readonly effectiveValue: number;
  readonly revision: number;
  readonly updatedAtMs: number | null;
}

export class CognitionConfigurationStoreMissing extends Error {
  readonly code = 'COGNITION_CONFIGURATION_STORE_MISSING';

  constructor() {
    super('The typed configuration store is not wired for the cognition owner');
    this.name = 'CognitionConfigurationStoreMissing';
  }
}

/**
 * The owning typed commands of the cognition.* keys (owner Cognition /
 * NEXT_OPERATION, and the MODEL runner for concurrency). Only the registered
 * keys are accepted; there is no generic setter.
 */
export class CognitionConfiguration {
  constructor(private readonly configurationStore: ConfigurationStore | null = null) {}

  view(key: CognitionConfigurationKey): CognitionConfigurationView {
    const store = this.requireStore();
    const bounds = COGNITION_CONFIGURATION_KEYS[key];
    const saved = store.readValue(key);
    if (saved === null) {
      return {
        savedValue: null,
        effectiveValue: bounds.defaultValue,
        revision: 0,
        updatedAtMs: null,
      };
    }
    const parsed: unknown = JSON.parse(saved.valueJson);
    if (parsed === null) {
      return {
        savedValue: null,
        effectiveValue: bounds.defaultValue,
        revision: saved.revision,
        updatedAtMs: saved.updatedAtMs,
      };
    }
    if (!Number.isInteger(parsed)) {
      throw new ConfigurationValueInvalid(key, 'stored value is not an integer');
    }
    return {
      savedValue: parsed as number,
      effectiveValue: parsed as number,
      revision: saved.revision,
      updatedAtMs: saved.updatedAtMs,
    };
  }

  /** The effective value consumed by the next operation (NEXT_OPERATION). */
  effective(key: CognitionConfigurationKey): number {
    return this.view(key).effectiveValue;
  }

  /** Owner typed command: validates the hard range and persists with a CAS. */
  configure(key: CognitionConfigurationKey, value: number, expectedRevision: number): number {
    const bounds = COGNITION_CONFIGURATION_KEYS[key];
    if (
      !Number.isInteger(value) ||
      value < bounds.hardMinimum ||
      value > bounds.hardMaximum
    ) {
      throw new ConfigurationValueInvalid(
        key,
        `integer ${bounds.hardMinimum}-${bounds.hardMaximum} required`,
      );
    }
    return this.requireStore().saveValue({
      key,
      valueJson: JSON.stringify(value),
      expectedRevision,
      applyMode: 'NEXT_OPERATION',
    });
  }

  /** Owner typed command: removes the override so the default applies again. */
  reset(key: CognitionConfigurationKey, expectedRevision: number): number {
    return this.requireStore().resetValue({ key, expectedRevision, applyMode: 'NEXT_OPERATION' });
  }

  /** Content-free rejected receipt for a failed attempt. */
  recordRejected(
    key: CognitionConfigurationKey,
    expectedRevision: number,
    reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT',
  ): void {
    this.requireStore().recordRejectedRevision({
      key,
      expectedRevision,
      applyMode: 'NEXT_OPERATION',
      reasonCode,
    });
  }

  /** Content-free revision history of one registered key. */
  history(key: CognitionConfigurationKey) {
    return this.requireStore().listRevisions(key);
  }

  private requireStore(): ConfigurationStore {
    if (this.configurationStore === null) {
      throw new CognitionConfigurationStoreMissing();
    }
    return this.configurationStore;
  }
}

// ---------------------------------------------------------------------------
// Cognition: the explicit command pipeline and the MODEL lane owner
// ---------------------------------------------------------------------------

export interface CognitionDependencies {
  repository: CognitionRepository;
  sourceEvidence: CognitionEvidencePort;
  dataLifecycle: CognitionEligibilityPort;
  /** Present in the composed Core; direct scope change fails closed without it. */
  scopeAuthorization?: CognitionScopeAuthorizationPort | undefined;
  modelResolver: () => Promise<CognitionModelResolution | null>;
  configuration: CognitionConfiguration;
  /** F1-06: the five distillation.* keys (budgets the window planner consumes). */
  distillation: DistillationConfiguration;
  /** F1-06: the shared lexical candidate port (fails closed while stale). */
  relationCandidates: CognitionRelationCandidatePort;
  /** F1-06: the projection receipt sink written inside the commit transaction. */
  lexicalReceipts: CognitionLexicalReceiptSink;
  userId: () => string;
  modelTimeoutMs: () => number;
  evidenceWaitMaxMs: () => number;
  retryPolicy: DeletionRetryPolicy;
  claimLeaseMs: number;
  onTerminalFailure?: ((failure: CognitionTerminalFailure) => void) | undefined;
}

/** Hard guard against an impossible state loop inside one drive pass. */
const DRIVE_PASS_STATE_GUARD = 8;

/** The current-safe successor when no independent BASIS remains after deletion. */
const SOURCE_DELETION_RETRACTION_STATEMENT =
  'Cognition retracted because its supporting source was deleted.';

/**
 * Automatic-admission rule (design §13.1): these user types need an explicit
 * user confirmation; an automatic window is none, so at least one cited USER
 * span is required.
 */
const USER_CONFIRMATION_REQUIRED_TYPES = [
  'UserPreference',
  'UserDirective',
  'ProjectDecision',
  'UserBelief',
] as const;

/** One admitted interpretation on its way to the dedupe-close commit. */
interface AdmittedInterpretation {
  readonly interpretation: CognitionInterpretationRecord;
  readonly citedSpanIds: readonly string[];
  readonly citedRevisionIds: readonly string[];
  readonly influence: readonly AllowedInfluence[];
  readonly effectiveScope: EffectiveCognitionScope;
  readonly scopeAgentRegistrationId: string | null;
  readonly scopeAuthorization?: ScopeAuthorizationProvenance | null;
  readonly narrowed: boolean;
}

type ProposalCommitOutcome =
  | { readonly outcome: 'NO_CHANGE'; readonly cognitionId: string }
  | {
      readonly outcome: 'COMMITTED_NEW' | 'REINFORCED';
      readonly cognitionId: string;
      readonly revisionId: string;
    };

/** The current head moved underneath the commit; rolled back by the caller. */
class CognitionHeadConflict extends Error {}

function isDirectCognitionCommand(
  kind: CognitionCommandKind,
): kind is 'CORRECT' | 'FORGET' | 'CHANGE_SCOPE' {
  return kind === 'CORRECT' || kind === 'FORGET' || kind === 'CHANGE_SCOPE';
}

/** One proposal identity of an admitted interpretation (design §13.2). */
function proposalIdentityOf(
  admitted: AdmittedInterpretation,
  scopeProjectId: string,
): string {
  return cognitionProposalIdentity({
    sourceRevisionIds: admitted.citedRevisionIds,
    evidenceSpanIds: admitted.citedSpanIds,
    statement: admitted.interpretation.statement,
    type: admitted.interpretation.proposedType,
    effectiveScope: admitted.effectiveScope,
    scopeProjectId,
    scopeAgentRegistrationId: admitted.scopeAgentRegistrationId,
    temporalValidity: admitted.interpretation.temporalValidity,
  });
}

/** The normalized statement digest used only as an equality test on live candidates. */
function digestOfStatement(statement: string): string {
  return `sha256:${createHash('sha256')
    .update(normalizeStatementText(statement), 'utf8')
    .digest('hex')}`;
}

interface ProposalDecisionNew {
  outcome: 'COMMITTED_NEW';
  readonly cognitionId: string;
  readonly revisionId: string;
  readonly existingProposal: CognitionProposalRecord | null;
  readonly admitted: AdmittedInterpretation;
  readonly scopeProjectId: string;
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly basisRefs: Map<string, CognitionTargetSpanRef>;
  readonly citedRevisionIds: Set<string>;
  /** F1-07: the verified relation this new cognition commits with (if any). */
  readonly relation: {
    readonly kind: 'NARROWS' | 'CONTRADICTS';
    readonly relatedRevisionId: string;
  } | null;
}

interface ProposalDecisionReinforced {
  outcome: 'REINFORCED';
  readonly cognitionId: string;
  readonly successorRevisionId: string;
  readonly identity: string;
  readonly existingProposal: CognitionProposalRecord | null;
  readonly admitted: AdmittedInterpretation;
  readonly scopeProjectId: string;
  readonly head: CognitionRevisionHeadRecord;
  readonly mergedBasisRefs: readonly CognitionTargetSpanRef[];
  /**
   * The assertion this path contributes (USER_CONFIRMED on the explicit
   * path): an auto-derived head it meets is upgraded to a confirmation
   * revision on the same cognition; anything else keeps the head's own.
   */
  readonly inputAssertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
}

type ProposalDecision =
  | { readonly outcome: 'NO_CHANGE'; readonly cognitionId: string }
  | ProposalDecisionNew
  | ProposalDecisionReinforced;

/** One window's not-yet-written commits, so a window never duplicates itself. */
interface ProposalDecisionBatch {
  readonly byIdentity: Map<string, string>;
  readonly byDigest: Map<string, ProposalDecisionNew>;
}

type TerminalFinalization = {
  readonly state: CognitionOperationState & (typeof COGNITION_TERMINAL_STATES)[number];
  readonly finalResult: ExplicitCommandResult;
  readonly detailCode: string | null;
  readonly cognitionId?: string | null;
  readonly resultRevisionId?: string | null;
};

/**
 * Cognition (detailed design §9, implementation plan §11 F1-05): the single
 * owner of cg_* truth. Browser, Codex MCP and (F1-06) the Hook-detected
 * explicit intent all enter through `submit`; the MODEL lane claims
 * cg_operations, and the delete-barrier participant discards in-flight work
 * of a deleted source. The model call never holds a SQLite transaction; the
 * commit transaction re-checks evidence, the deletion barrier, the frozen
 * permission snapshot, the proposal identity and the expected head.
 */
export class Cognition implements OwnerWorkParticipant, CognitionReadPort, LifecycleParticipant {
  readonly participantId = 'cognition';
  readonly lane = 'MODEL' as const;
  private readonly contextReads: CognitionContextReadFacade;

  constructor(private readonly dependencies: CognitionDependencies) {
    this.contextReads = new CognitionContextReadFacade({
      repository: dependencies.repository,
      sourceEvidence: dependencies.sourceEvidence,
      dataLifecycle: dependencies.dataLifecycle,
    });
  }

  // ---- submit / status (the unified entry) ----

  /**
   * The one explicit-command entry. Idempotent per (channel, caller key);
   * the command, trigger and MODEL operation commit in one transaction —
   * that commit is the owner-work handoff, there is no outbox second table.
   * Direct commands capture one immutable expected head at submission, so
   * concurrent edits resolve as a visible CAS conflict rather than a silent
   * last-write-wins replacement.
   */
  submit(rawRequest: unknown): CognitionSubmitReceipt {
    const parsed = CognitionSubmitRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new CognitionCommandInvalid(
        parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
      );
    }
    const input = parsed.data;
    return this.dependencies.repository.transact(() => {
      const existing = this.dependencies.repository.findCommandByIdempotency(
        input.channel,
        input.callerIdempotencyKey,
      );
      if (existing !== null) {
        return {
          commandId: existing.commandId,
          operationId: existing.operationId,
          replayed: true,
        };
      }
      const targetHint = this.captureDirectTargetHead(input);
      const now = Date.now();
      const triggerId = randomUUID();
      const operationId = randomUUID();
      const commandId = randomUUID();
      this.dependencies.repository.insertTrigger({
        triggerId,
        kind: 'EXPLICIT_COMMAND',
        sourceRevisionId: null,
        observedDeletionGeneration: 0,
        processorVersion: COGNITION_PROCESSOR_VERSION,
        priority: COGNITION_EXPLICIT_COMMAND_PRIORITY,
        createdAtMs: now,
      });
      this.dependencies.repository.insertOperation({
        operationId,
        triggerId,
        state: 'received',
        inputDigest: `sha256:${createHash('sha256')
          .update(
            JSON.stringify({
              kind: input.kind,
              commandText: normalizeStatementText(input.commandText),
              projectId: input.projectId,
              targetHint,
            }),
            'utf8',
          )
          .digest('hex')}`,
        permissionSnapshot: null,
        interpretationRounds: 0,
        retryCount: 0,
        nextRunAtMs: now,
        waitingDeadlineMs: null,
        lastErrorCode: null,
        claimToken: null,
        claimedAtMs: null,
        leaseUntilMs: null,
        resultRevisionId: null,
        failureCode: null,
        createdAtMs: now,
        updatedAtMs: now,
        terminalAtMs: null,
      });
      this.dependencies.repository.insertExplicitCommand({
        commandId,
        operationId,
        channel: input.channel,
        kind: input.kind,
        commandText: input.commandText,
        projectId: input.projectId,
        callerIdempotencyKey: input.callerIdempotencyKey,
        agentRegistrationId: input.agentRegistrationId,
        targetHint,
        finalResult: null,
        finalCognitionId: null,
        finalDetailCode: null,
        notificationDeliveredAtMs: null,
        createdAtMs: now,
        finalizedAtMs: null,
      });
      return { commandId, operationId, replayed: false };
    });
  }

  /**
   * A direct command owns the head it was shown at submission. Persisting the
   * expected revision turns a later head move into a visible CAS conflict;
   * callers cannot inject or retain an arbitrary expected revision.
   */
  private captureDirectTargetHead(
    input: ReturnType<typeof CognitionSubmitRequestSchema.parse>,
  ): CognitionTargetHint | null {
    if (
      !isDirectCognitionCommand(input.kind) ||
      input.projectId === null ||
      input.targetHint?.kind !== 'COGNITION_ID'
    ) {
      return input.targetHint;
    }
    const head = this.dependencies.repository.getCurrentHead(input.targetHint.cognitionId);
    if (head === null || !this.headVisibleInProject(head, input.projectId)) {
      return { ...input.targetHint, expectedRevisionId: undefined };
    }
    return { ...input.targetHint, expectedRevisionId: head.revisionId };
  }

  /**
   * CORRECT, CHANGE_SCOPE and FORGET are Cognition-local state transitions:
   * they never call a model, never alter Source/Evidence and always create an
   * immutable successor. The expected head captured at submit is checked by
   * CAS at commit, deliberately without the semantic rebase used for model
   * reinforcement.
   */
  private applyDirectCommandPhase(
    claimToken: string,
    operation: CognitionOperationRecord,
  ): void {
    const command = this.requireCommand(operation.operationId);
    if (!isDirectCognitionCommand(command.kind)) {
      throw new CognitionStateCorrupt();
    }
    if (command.projectId === null) {
      this.terminate(operation, claimToken, {
        state: 'needs_scope',
        finalResult: 'NEEDS_SCOPE',
        detailCode: 'PROJECT_UNRESOLVED',
      });
      return;
    }
    const projectId = command.projectId;
    const target = command.targetHint;
    if (target?.kind !== 'COGNITION_ID' || target.expectedRevisionId === undefined) {
      this.terminate(operation, claimToken, {
        state: 'needs_target',
        finalResult: 'NEEDS_TARGET',
        detailCode: 'COGNITION_HEAD_UNRESOLVED',
      });
      return;
    }
    try {
      this.repository.transact(() => {
        const current = this.repository.getOperation(operation.operationId);
        if (
          current === null ||
          current.claimToken !== claimToken ||
          (current.state !== 'received' && current.state !== 'waiting_for_evidence')
        ) {
          return;
        }
        const head = this.repository.getCurrentHead(target.cognitionId);
        if (head !== null && this.dependencies.repository.isSourceChangeSuspended(head.cognitionId)) {
          this.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: 'needs_target',
            finalResult: 'NEEDS_TARGET',
            detailCode: 'COGNITION_TARGET_SUSPENDED_SOURCE_CHANGE',
          });
          return;
        }
        if (
          head === null ||
          !head.isCurrentHead ||
          head.deleted ||
          !this.headVisibleInProject(head, projectId)
        ) {
          this.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: 'needs_target',
            finalResult: 'NEEDS_TARGET',
            detailCode: 'COGNITION_TARGET_UNAVAILABLE',
          });
          return;
        }
        if (head.revisionId !== target.expectedRevisionId) {
          this.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: 'conflict',
            finalResult: 'CONFLICT_RETRY_REQUIRED',
            detailCode: 'COGNITION_HEAD_MOVED',
          });
          return;
        }
        if (head.lifecycle === 'WITHDRAWN') {
          this.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: command.kind === 'FORGET' ? 'completed' : 'needs_target',
            finalResult: command.kind === 'FORGET' ? 'NO_CHANGE' : 'NEEDS_TARGET',
            detailCode:
              command.kind === 'FORGET'
                ? 'COGNITION_ALREADY_WITHDRAWN'
                : 'COGNITION_TARGET_WITHDRAWN',
            cognitionId: command.kind === 'FORGET' ? head.cognitionId : null,
          });
          return;
        }
        const evidence = this.repository.listRevisionEvidenceRefs(head.revisionId);
        const resolvedRefs = this.resolveRefSources(head.scopeProjectId, evidence);
        if (
          resolvedRefs.length !== evidence.length ||
          this.deletionBarrierTripped(resolvedRefs, current.observedDeletionGeneration)
        ) {
          this.transitionTerminalLocked(current, claimToken, command.commandId, {
            state: 'discarded_deleted_generation',
            finalResult: 'REFUSED',
            detailCode: 'DISCARDED_DELETED_GENERATION',
          });
          return;
        }
        const resolvedBySpan = new Map(
          resolvedRefs.map((ref) => [ref.evidenceSpanId, ref] as const),
        );
        const basisSpanRefs: Array<CognitionTargetSpanRef & { ordinal: number }> = [];
        const supportSpanRefs: Array<CognitionTargetSpanRef & { ordinal: number }> = [];
        for (const evidenceRef of evidence) {
          const resolved = resolvedBySpan.get(evidenceRef.evidenceSpanId);
          if (resolved === undefined) {
            throw new CognitionStateCorrupt();
          }
          const destination =
            evidenceRef.linkRole === 'BASIS' ? basisSpanRefs : supportSpanRefs;
          destination.push({ ...resolved, ordinal: evidenceRef.ordinal });
        }
        if (basisSpanRefs.length === 0) {
          throw new CognitionStateCorrupt();
        }

        let statement = head.statement;
        let effectiveScope = head.effectiveScope;
        let scopeAgentRegistrationId = head.scopeAgentRegistrationId;
        let scopeAuthorization = head.scopeAuthorization;
        let nextLifecycle: 'ACTIVE' | 'WITHDRAWN' = 'ACTIVE';
        if (command.kind === 'CORRECT') {
          statement = normalizeStatementText(command.commandText);
          if (statement === normalizeStatementText(head.statement)) {
            this.transitionTerminalLocked(current, claimToken, command.commandId, {
              state: 'completed',
              finalResult: 'NO_CHANGE',
              detailCode: 'CORRECTION_MATCHES_CURRENT_HEAD',
              cognitionId: head.cognitionId,
            });
            return;
          }
        } else if (command.kind === 'CHANGE_SCOPE') {
          if (target.requestedScope === undefined) {
            throw new CognitionStateCorrupt();
          }
          const authorizer = this.dependencies.scopeAuthorization;
          if (authorizer === undefined) {
            this.transitionTerminalLocked(current, claimToken, command.commandId, {
              state: 'needs_scope',
              finalResult: 'NEEDS_SCOPE',
              detailCode: 'SCOPE_AUTHORIZATION_UNAVAILABLE',
            });
            return;
          }
          try {
            const authorized = authorizer.authorizeCognitionScopeChange({
              projectId,
              requestedScope: target.requestedScope,
              scopeAgentRegistrationId: target.scopeAgentRegistrationId ?? null,
              commandChannel: command.channel,
              commandText: command.commandText,
              commandId: command.commandId,
              authorizationBasis:
                target.scopeAuthorizationBasis === 'BROWSER_SCOPE_DIALOG'
                  ? 'BROWSER_SCOPE_DIALOG'
                  : 'COMMAND_TEXT',
            });
            effectiveScope = authorized.effectiveScope;
            scopeAgentRegistrationId = authorized.scopeAgentRegistrationId;
            scopeAuthorization = authorized.authorizationBasis === null || authorized.authorizationCommandId === null
              ? null
              : { kind: authorized.authorizationBasis, commandId: authorized.authorizationCommandId };
          } catch {
            this.transitionTerminalLocked(current, claimToken, command.commandId, {
              state: 'needs_scope',
              finalResult: 'NEEDS_SCOPE',
              detailCode: 'SCOPE_TARGET_UNAUTHORIZED',
            });
            return;
          }
          if (
            effectiveScope === head.effectiveScope &&
            scopeAgentRegistrationId === head.scopeAgentRegistrationId
          ) {
            this.transitionTerminalLocked(current, claimToken, command.commandId, {
              state: 'completed',
              finalResult: 'NO_CHANGE',
              detailCode: 'SCOPE_MATCHES_CURRENT_HEAD',
              cognitionId: head.cognitionId,
            });
            return;
          }
        } else {
          nextLifecycle = 'WITHDRAWN';
        }

        const successorRevisionId = randomUUID();
        const now = Date.now();
        this.repository.insertRevisionSuccessor({
          revisionId: successorRevisionId,
          cognitionId: head.cognitionId,
          revisionNo: head.revisionNo + 1,
          statement,
          type: head.type,
          effectiveScope,
          scopeProjectId: head.scopeProjectId,
          scopeAgentRegistrationId,
          scopeAuthorization: effectiveScope === 'USER_GLOBAL' ? scopeAuthorization : null,
          allowedInfluence: head.allowedInfluence,
          temporalValidity: head.temporalValidity,
          uncertainty: head.uncertainty,
          assertion: head.assertion,
          createdByOperationId: current.operationId,
          parentRevisionId: head.revisionId,
          parentRelation: 'SUPERSEDES',
          basisSpanRefs,
          supportSpanRefs,
          createdAtMs: now,
        });
        if (
          !this.repository.compareAndSwapHead(
            head.cognitionId,
            target.expectedRevisionId,
            successorRevisionId,
            nextLifecycle,
          )
        ) {
          throw new CognitionHeadConflict();
        }
        this.dependencies.lexicalReceipts.recordProjectionWork({
          revisionId: successorRevisionId,
          cognitionId: head.cognitionId,
          supersedesRevisionId: head.revisionId,
          createdAtMs: now,
        });
        this.transitionTerminalLocked(current, claimToken, command.commandId, {
          state: 'completed',
          finalResult: 'SAVED',
          detailCode:
            command.kind === 'CORRECT'
              ? 'COGNITION_CORRECTED'
              : command.kind === 'CHANGE_SCOPE'
                ? 'COGNITION_SCOPE_CHANGED'
                : 'COGNITION_WITHDRAWN',
          cognitionId: head.cognitionId,
          resultRevisionId: successorRevisionId,
        });
      });
    } catch (error) {
      if (error instanceof CognitionHeadConflict) {
        this.terminate(operation, claimToken, {
          state: 'conflict',
          finalResult: 'CONFLICT_RETRY_REQUIRED',
          detailCode: 'COGNITION_HEAD_MOVED',
        });
        return;
      }
      throw error;
    }
  }

  /** The content-free status projection of one command + its operation. */
  commandView(operationId: string): CognitionCommandView | null {
    const command = this.dependencies.repository.findCommandByOperationId(operationId);
    if (command === null) {
      return null;
    }
    const operation = this.dependencies.repository.getOperation(operationId);
    if (operation === null) {
      throw new CognitionStateCorrupt();
    }
    return {
      commandId: command.commandId,
      operationId: command.operationId,
      channel: command.channel,
      kind: command.kind,
      state: operation.state,
      projectId: command.projectId,
      finalResult: command.finalResult,
      finalCognitionId: command.finalCognitionId,
      finalDetailCode: command.finalDetailCode,
      notificationDelivered: command.notificationDeliveredAtMs !== null,
      createdAtMs: command.createdAtMs,
      finalizedAtMs: command.finalizedAtMs,
    };
  }

  /** The one-time notification projection: true only for the first delivery. */
  markNotificationDelivered(commandId: string): boolean {
    return this.dependencies.repository.markCommandNotificationDelivered(commandId, Date.now());
  }

  /** Narrow status-scoping read: which Agent registration owns this command. */
  commandAgentRegistrationId(commandId: string): string | null {
    return (
      this.dependencies.repository.findCommandById(commandId)?.agentRegistrationId ?? null
    );
  }

  /**
   * Owner-checked Workshop detail. It exposes only structured candidates,
   * boundary facts and final state; neither prompts nor private model traces
   * are part of this read surface.
   */
  inspectOperation(operationId: string, projectId: string): {
    readonly operation: CognitionOperationRecord;
    readonly command: CognitionCommandView | null;
    readonly interpretations: readonly CognitionInterpretationRecord[];
    readonly targetSpans: readonly EvidenceSpanView[];
  } | null {
    const operation = this.dependencies.repository.getOperation(operationId);
    if (operation === null) return null;
    const command = this.dependencies.repository.findCommandByOperationId(operationId);
    if (command !== null && command.projectId !== projectId) return null;
    if (command === null && operation.targetSpanRefs.length === 0) return null;
    const targetSpans =
      operation.targetSpanRefs.length === 0
        ? []
        : this.dependencies.sourceEvidence.read({
            mode: 'EXACT_SPANS',
            projectId,
            purpose: 'USER_INSPECTION',
            evidenceSpanIds: operation.targetSpanRefs.map((reference) => reference.evidenceSpanId),
          }).spans;
    if (targetSpans.length !== operation.targetSpanRefs.length) return null;
    return {
      operation,
      command: command === null ? null : this.commandView(operationId),
      interpretations: this.dependencies.repository.listInterpretations(operationId),
      targetSpans,
    };
  }

  /** Current Hive detail rechecks the authoritative head and its provenance. */
  inspectCurrentCognition(cognitionId: string, projectId: string): {
    readonly revision: CurrentCognitionRevision;
    readonly createdByOperationId: string;
    readonly basis: readonly (CognitionTargetSpanRef & {
      readonly startUtf8Byte: number;
      readonly endUtf8Byte: number;
      readonly lineStart: number | null;
      readonly lineEnd: number | null;
      readonly quoteSha256: string;
    })[];
  } | null {
    const head = this.dependencies.repository.getCurrentHead(cognitionId);
    if (head === null || !this.headVisibleInProject(head, projectId)) return null;
    const revisions = this.readCurrent([head.revisionId]);
    const revision = revisions[0];
    if (revision === undefined) return null;
    const basisLinks = this.dependencies.repository.listRevisionBasisRefs(head.revisionId);
    // USER_GLOBAL widens the Cognition's usable scope after an explicit
    // authorization; it does not re-home its Project-safe Source. Recheck
    // provenance at the origin Project and return only opaque basis refs, so
    // a cross-Project inspector cannot surface raw Source content by accident.
    const provenanceProjectId =
      head.effectiveScope === 'USER_GLOBAL' ? head.scopeProjectId : projectId;
    const spans = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      projectId: provenanceProjectId,
      purpose: 'USER_INSPECTION',
      evidenceSpanIds: basisLinks.map((reference) => reference.evidenceSpanId),
    }).spans;
    if (spans.length !== basisLinks.length) return null;
    const bySpanId = new Map(spans.map((span) => [span.evidenceSpanId, span]));
    const basis = basisLinks.map((reference) => {
      const span = bySpanId.get(reference.evidenceSpanId);
      if (span === undefined) throw new CognitionStateCorrupt();
      return {
        evidenceSpanId: reference.evidenceSpanId,
        sourceRevisionId: reference.sourceRevisionId,
        sourceId: span.sourceId,
        startUtf8Byte: span.startUtf8Byte,
        endUtf8Byte: span.endUtf8Byte,
        lineStart: span.lineStart,
        lineEnd: span.lineEnd,
        quoteSha256: span.quoteSha256,
      };
    });
    return { revision, createdByOperationId: head.createdByOperationId, basis };
  }

  // ---- F1-06: automatic coverage wake and file distillation entries ----

  /**
   * The capture-completion wake (design §11): a committed conversation event
   * upserts the durable stream subject and ensures one live automatic
   * operation for it. Called inside the capture transaction — the wake is the
   * owner-work handoff, there is no outbox. Only user prompts without a Stop
   * become an OPEN_TAIL; a committed Stop wakes the next window.
   */
  noteStreamEventCommitted(input: {
    readonly agentRegistrationId: string;
    readonly connectorInstallationId: string;
    readonly nativeSessionId: string;
    readonly projectId: string;
  }): void {
    const ref: DistillationSubjectRef = {
      kind: 'CONVERSATION_STREAM',
      agentRegistrationId: input.agentRegistrationId,
      connectorInstallationId: input.connectorInstallationId,
      nativeSessionId: input.nativeSessionId,
      projectId: input.projectId,
    };
    this.repository.transact(() => {
      this.ensureSubject(ref);
      const subjectKey = distillationSubjectKey(ref);
      if (this.repository.findNonTerminalSubjectOperationId(subjectKey) !== null) {
        return;
      }
      this.insertAutomaticOperation(subjectKey, COGNITION_AUTOMATIC_WINDOW_PRIORITY, null);
    });
  }

  /**
   * IMPORT_AND_DISTILL (F1-06): the file's Source/Evidence is already
   * committed; this binds the FileDistillationRef subject and enqueues the
   * first chunk operation at the manual-file priority. Large files reuse the
   * same DISTILL operation path — never a whole-file model request.
   */
  enqueueFileDistillation(input: {
    readonly sourceRevisionId: string;
    readonly projectId: string;
  }): string {
    const ref: DistillationSubjectRef = {
      kind: 'FILE_DISTILLATION',
      sourceRevisionId: input.sourceRevisionId,
      projectId: input.projectId,
    };
    return this.repository.transact(() => {
      this.ensureSubject(ref);
      const subjectKey = distillationSubjectKey(ref);
      const existing = this.repository.findNonTerminalSubjectOperationId(subjectKey);
      if (existing !== null) {
        return existing;
      }
      return this.insertAutomaticOperation(subjectKey, COGNITION_MANUAL_FILE_PRIORITY, input.sourceRevisionId);
    });
  }

  private get repository(): CognitionRepository {
    return this.dependencies.repository;
  }

  /** Insert or read the durable subject row (idempotent per subject key). */
  private ensureSubject(ref: DistillationSubjectRef): DistillationStateRecord {
    const now = Date.now();
    return this.repository.ensureDistillationState({
      subjectKey: distillationSubjectKey(ref),
      subjectKind: ref.kind,
      agentRegistrationId: ref.kind === 'CONVERSATION_STREAM' ? ref.agentRegistrationId : null,
      connectorInstallationId: ref.kind === 'CONVERSATION_STREAM' ? ref.connectorInstallationId : null,
      nativeSessionId: ref.kind === 'CONVERSATION_STREAM' ? ref.nativeSessionId : null,
      projectId: ref.projectId,
      sourceRevisionId: ref.kind === 'FILE_DISTILLATION' ? ref.sourceRevisionId : null,
      processorVersion: COGNITION_AUTOMATIC_PROCESSOR_VERSION,
      nowMs: now,
    });
  }

  /** Trigger + operation for the next automatic window, in the caller's transaction. */
  private insertAutomaticOperation(
    subjectKey: string,
    priority: number,
    sourceRevisionId: string | null,
  ): string {
    const now = Date.now();
    const triggerId = randomUUID();
    const operationId = randomUUID();
    this.repository.insertTrigger({
      triggerId,
      kind: 'AUTOMATIC_WINDOW',
      sourceRevisionId,
      observedDeletionGeneration: 0,
      processorVersion: COGNITION_AUTOMATIC_PROCESSOR_VERSION,
      priority,
      createdAtMs: now,
      subjectKey,
    });
    this.repository.insertOperation({
      operationId,
      triggerId,
      state: 'received',
      inputDigest: `sha256:${createHash('sha256').update(subjectKey, 'utf8').digest('hex')}`,
      permissionSnapshot: null,
      interpretationRounds: 0,
      retryCount: 0,
      nextRunAtMs: now,
      waitingDeadlineMs: null,
      lastErrorCode: null,
      claimToken: null,
      claimedAtMs: null,
      leaseUntilMs: null,
      resultRevisionId: null,
      failureCode: null,
      createdAtMs: now,
      updatedAtMs: now,
      terminalAtMs: null,
    });
    return operationId;
  }

  // ---- F1-06: the lexical projection port (owner truth for the Support FTS) ----

  /**
   * What the Support lexical worker may index for one revision. Null when the
   * revision is not the current head of an ACTIVE cognition, is deleted, or
   * any provenance is behind a deletion barrier — a rebuild never resurrects it.
   */
  readLexicalProjection(revisionId: string): CognitionLexicalProjection | null {
    const head = this.repository.getRevisionHead(revisionId);
    if (
      head === null ||
      !head.isCurrentHead ||
      head.lifecycle !== 'ACTIVE' ||
      head.deleted ||
      this.dependencies.repository.isSourceChangeSuspended(head.cognitionId)
    ) {
      return null;
    }
    const evidence = this.repository.listRevisionEvidenceRefs(revisionId);
    const refs = this.resolveRefSources(head.scopeProjectId, evidence);
    if (refs.length !== evidence.length || this.deletionBarrierTripped(refs, 0)) {
      return null;
    }
    return {
      revisionId: head.revisionId,
      cognitionId: head.cognitionId,
      statement: head.statement,
      type: head.type,
      effectiveScope: head.effectiveScope,
      scopeProjectId: head.scopeProjectId,
      scopeAgentRegistrationId: head.scopeAgentRegistrationId,
      temporalValidity: head.temporalValidity,
    };
  }

  /** The rebuild source: every current head of an ACTIVE, non-deleted cognition. */
  listCurrentRevisionRefs(): readonly { readonly revisionId: string; readonly cognitionId: string }[] {
    return this.repository.listCurrentRevisionRefs();
  }

  /** Delete sweep facts: revisions whose BASIS or SUPPORT cites the Source. */
  revisionIdsWithEvidenceInSource(sourceId: string): readonly string[] {
    return this.repository.revisionIdsWithEvidenceIn(
      this.dependencies.sourceEvidence.listSourceRevisionIds(sourceId),
    );
  }

  /**
   * The delete-confirmation preview uses exactly the same BASIS/SUPPORT rule
   * as propagation below. It examines only ids and link roles, never a Source
   * body or Evidence quote, and it counts current ACTIVE heads once.
   */
  sourceDeletionImpact(sourceId: string): SourceDeletionCognitionImpact {
    const deletedSourceRevisionIds = this.dependencies.sourceEvidence.listSourceRevisionIds(sourceId);
    if (deletedSourceRevisionIds.length === 0) {
      return { affectedCognitionCount: 0, successorCount: 0, retractionCount: 0 };
    }
    const cognitionIds = new Set(
      this.repository
        .revisionIdsWithEvidenceIn(deletedSourceRevisionIds)
        .map((revisionId) => this.repository.getRevisionHead(revisionId)?.cognitionId)
        .filter((cognitionId): cognitionId is string => cognitionId !== undefined),
    );
    let successorCount = 0;
    let retractionCount = 0;
    const deleted = new Set(deletedSourceRevisionIds);
    for (const cognitionId of cognitionIds) {
      const head = this.repository.getCurrentHead(cognitionId);
      if (head === null || !head.isCurrentHead || head.deleted || head.lifecycle !== 'ACTIVE') {
        continue;
      }
      const evidence = this.repository.listRevisionEvidenceRefs(head.revisionId);
      if (!evidence.some((ref) => deleted.has(ref.sourceRevisionId))) {
        continue;
      }
      if (evidence.some((ref) => ref.linkRole === 'BASIS' && !deleted.has(ref.sourceRevisionId))) {
        successorCount += 1;
      } else {
        retractionCount += 1;
      }
    }
    return {
      affectedCognitionCount: successorCount + retractionCount,
      successorCount,
      retractionCount,
    };
  }

  // ---- CognitionReadPort (F1-07; the F1-08 Context seam) ----

  /**
   * Confirms current heads for the lexical candidates a caller collected.
   * `cg_cognitions.current_revision_id` is the only head truth; a revision
   * that is not the current head of an ACTIVE cognition, is deleted, or
   * whose provenance sits behind a deletion barrier does not come back.
   */
  readCurrent(revisionIds: readonly string[]): readonly CurrentCognitionRevision[] {
    return this.contextReads.readCurrent(revisionIds);
  }

  inspectContextCandidate(revisionId: string): ContextCandidateInspection | null {
    return this.contextReads.inspectCandidate(revisionId);
  }

  /** The owner commit watermark (receipt sequence the commits have written). */
  currentWatermark(): string {
    return String(this.dependencies.lexicalReceipts.writtenWatermark());
  }

  /** Resolves owner-unknown source ids of raw provenance links through the evidence port. */
  private resolveRefSources(
    projectId: string,
    links: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[],
  ): readonly CognitionTargetSpanRef[] {
    if (links.length === 0) {
      return [];
    }
    const bundle = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      projectId,
      purpose: 'AUTOMATIC_COVERAGE',
      evidenceSpanIds: links.map((link) => link.evidenceSpanId),
    });
    return bundle.spans.map((span) => ({
      evidenceSpanId: span.evidenceSpanId,
      sourceRevisionId: span.sourceRevisionId,
      sourceId: span.sourceId,
    }));
  }

  // ---- OwnerWorkParticipant (MODEL lane) ----

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    return this.dependencies.repository
      .claimDue(nowMs, limit, this.dependencies.claimLeaseMs)
      .map((claimed) => ({
        ownerId: this.participantId,
        workId: claimed.operationId,
        claimToken: claimed.claimToken,
        leaseUntilMs: claimed.leaseUntilMs,
        deadlineMs: claimed.leaseUntilMs,
      }));
  }

  /** The interactive-drive claim seam (same CAS as the lane claim). */
  claimSpecific(operationId: string): OwnerWorkClaim | null {
    const claimed = this.dependencies.repository.claimSpecific(
      operationId,
      this.dependencies.claimLeaseMs,
    );
    if (claimed === null) {
      return null;
    }
    return {
      ownerId: this.participantId,
      workId: claimed.operationId,
      claimToken: claimed.claimToken,
      leaseUntilMs: claimed.leaseUntilMs,
      deadlineMs: claimed.leaseUntilMs,
    };
  }

  /**
   * The bounded interactive wait behind every submit entry point (detailed
   * design §10.2): drive the operation through the same claim/execute path
   * the MODEL lane uses until it reaches its final result or the budget is
   * spent — never a transport shortcut that answers "saved" early. Whatever
   * remains is picked up later by the lane.
   */
  async driveInteractive(operationId: string, deadlineMs: number): Promise<void> {
    for (;;) {
      const view = this.commandView(operationId);
      if (view === null || view.finalResult !== null || Date.now() >= deadlineMs) {
        return;
      }
      const claim = this.claimSpecific(operationId);
      if (claim === null) {
        return;
      }
      const signal = AbortSignal.timeout(Math.max(1, deadlineMs - Date.now()));
      await this.executeClaim(claim, signal);
    }
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.dependencies.repository.renewClaim(claim.workId, claim.claimToken, leaseUntilMs);
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const held = this.dependencies.repository.getOperation(claim.workId);
    if (
      held === null ||
      held.claimToken !== claim.claimToken ||
      COGNITION_TERMINAL_STATES.includes(held.state as never)
    ) {
      throw new CognitionWorkInvariantViolation(claim.workId);
    }
    await this.driveClaimed(claim, signal);
    const after = this.dependencies.repository.getOperation(claim.workId);
    if (after !== null && after.claimToken === claim.claimToken) {
      // A successful pass must have released the claim (terminal or re-queued).
      throw new CognitionWorkInvariantViolation(claim.workId);
    }
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const row = this.dependencies.repository.getOperation(claim.workId);
    if (row === null) {
      throw new CognitionWorkInvariantViolation(claim.workId);
    }
    if (row.claimToken !== claim.claimToken) {
      // The owner itself already transitioned the row (a terminal state or a
      // fresh claim): this stale failure must never touch another claim.
      if (COGNITION_TERMINAL_STATES.includes(row.state as never) || row.claimToken !== null) {
        return;
      }
      throw new CognitionWorkInvariantViolation(claim.workId);
    }
    const attempts = row.retryCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.dependencies.repository.transact(() => {
        // A model/structural failure of a planned window becomes a HOLE; the
        // contiguous cursor never advances past it.
        this.recordModelFailureHole(row);
        const command = this.dependencies.repository.findCommandByOperationId(row.operationId);
        this.transitionTerminalLocked(row, claim.claimToken, command?.commandId ?? null, {
          state: 'failed',
          finalResult: 'FAILED',
          detailCode: failure.errorCode,
        });
      });
      this.dependencies.onTerminalFailure?.({
        operationId: row.operationId,
        errorCode: failure.errorCode,
        attempts,
      });
      return;
    }
    this.dependencies.repository.transitionOperation(row.operationId, claim.claimToken, {
      state: 'retry_pending',
      retryCount: attempts,
      nextRunAtMs: Date.now() + this.dependencies.retryPolicy.delayMs(attempts, row.operationId),
      lastErrorCode: failure.errorCode,
      releaseClaim: true,
    });
  }

  /** Restart-only recovery: expired leases become claimable again. */
  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.repository.recoverExpiredClaims(
      nowMs,
      'COGNITION_OPERATION_LEASE_EXPIRED',
    );
  }

  // ---- LifecycleParticipant (delete barrier sweep) ----

  /** Re-evaluates already-suspended heads after the preparation receipt commits. */
  supports(operation: LifecycleOperation): boolean {
    return (
      operation.operationKind === 'DELETE_SOURCE' && operation.targetIdentityKind === 'SOURCE_ID'
    );
  }

  apply(operation: LifecycleOperation): ParticipantResult {
    if (!this.supports(operation) || operation.targetIdentityKind !== 'SOURCE_ID') {
      throw new CognitionStateCorrupt();
    }
    this.reevaluateSuspendedCognitions(operation);
    return { outcome: 'APPLIED' };
  }

  /**
   * The preparation half of deleted-source propagation. It persists a
   * Cognition-owned causal fact before a later re-evaluation can fail, so
   * current heads become effectively SUSPENDED_SOURCE_CHANGE immediately and
   * remain so throughout bounded retry.
   */
  suspendSourceChange(operation: LifecycleOperation): ParticipantResult {
    if (!this.supports(operation) || operation.targetIdentityKind !== 'SOURCE_ID') {
      throw new CognitionStateCorrupt();
    }
    const sourceId = operation.sourceId;
    const now = Date.now();
    const affected = this.dependencies.repository
      .listNonTerminalOperationTargets()
      .filter((entry) => this.operationTargetsSource(entry, sourceId))
      .map((entry) => entry.operationId);
    for (const operationId of affected) {
      this.dependencies.repository.discardOperationForDeletedSource(operationId, now);
      this.dependencies.repository.finalizeCommandForOperation(operationId, {
        finalResult: 'REFUSED',
        finalCognitionId: null,
        finalDetailCode: 'DISCARDED_DELETED_GENERATION',
        finalizedAtMs: now,
      });
    }
    const deletedSourceRevisionIds = new Set(
      this.dependencies.sourceEvidence.listSourceRevisionIds(sourceId),
    );
    const cognitionIds = new Set(
      this.dependencies.repository
        .revisionIdsWithEvidenceIn([...deletedSourceRevisionIds])
        .map((revisionId) => this.dependencies.repository.getRevisionHead(revisionId)?.cognitionId)
        .filter((cognitionId): cognitionId is string => cognitionId !== undefined),
    );
    for (const cognitionId of cognitionIds) {
      const head = this.dependencies.repository.getCurrentHead(cognitionId);
      if (head === null || !head.isCurrentHead || head.deleted || head.lifecycle !== 'ACTIVE') {
        continue;
      }
      for (const evidence of this.dependencies.repository.listRevisionEvidenceRefs(head.revisionId)) {
        if (!deletedSourceRevisionIds.has(evidence.sourceRevisionId)) {
          continue;
        }
        this.dependencies.repository.upsertSourceChangeSuspension({
          operationId: operation.operationId,
          cognitionId: head.cognitionId,
          suspendedRevisionId: head.revisionId,
          sourceId,
          sourceRevisionId: evidence.sourceRevisionId,
          deletionGeneration: operation.deletionGeneration,
          createdAtMs: now,
        });
      }
    }
    return { outcome: 'APPLIED' };
  }

  /**
   * A received explicit command has not necessarily reached target resolution
   * yet. Its immutable exact EvidenceRef hint is still enough to resolve a
   * source id while DELETE_SOURCE is being propagated (before SourceEvidence
   * is physically erased). This keeps the deletion barrier authoritative for
   * both a pre-model race and an already-interpreting claim, without treating
   * an absent future capture as if it had been deleted.
   */
  private operationTargetsSource(
    entry: { readonly operationId: string; readonly targetSpanRefs: readonly CognitionTargetSpanRef[] },
    sourceId: string,
  ): boolean {
    if (entry.targetSpanRefs.some((ref) => ref.sourceId === sourceId)) {
      return true;
    }
    const command = this.dependencies.repository.findCommandByOperationId(entry.operationId);
    if (
      command?.projectId === null ||
      command?.projectId === undefined ||
      command.targetHint?.kind !== 'EVIDENCE_REFS'
    ) {
      return false;
    }
    return this.dependencies.sourceEvidence
      .findEvidenceTargetRefs({
        projectId: command.projectId,
        evidenceSpanIds: command.targetHint.evidenceSpanIds,
      })
      .some((ref) => ref.sourceId === sourceId);
  }

  private reevaluateSuspendedCognitions(
    operation: Extract<LifecycleOperation, { readonly targetIdentityKind: 'SOURCE_ID' }>,
  ): void {
    for (const cognitionId of this.dependencies.repository.cognitionIdsSuspendedBySourceChangeOperation(
      operation.operationId,
    )) {
      const head = this.repository.getCurrentHead(cognitionId);
      if (head === null || !head.isCurrentHead || head.deleted || head.lifecycle !== 'ACTIVE') {
        this.dependencies.repository.clearSourceChangeSuspensions(cognitionId);
        continue;
      }
      // Overlapping deletes are re-evaluated together. Otherwise re-evaluating
      // A would attempt to verify B through SourceEvidence after B's barrier
      // already made it unreadable, leaving two correct barriers in a retry
      // loop. The causal facts, not a mutable enum, make this composable.
      const suspendedSourceRevisionIds = new Set(
        this.dependencies.repository
          .listSourceChangeSuspensions(cognitionId)
          .map((suspension) => suspension.sourceRevisionId),
      );
      const evidence = this.repository.listRevisionEvidenceRefs(head.revisionId);
      const removed = evidence.filter((ref) => suspendedSourceRevisionIds.has(ref.sourceRevisionId));
      if (removed.length === 0) {
        // A concurrent re-evaluation already wrote a clean successor.
        this.dependencies.repository.clearSourceChangeSuspensions(cognitionId);
        continue;
      }
      const retained = evidence.filter(
        (ref) => !suspendedSourceRevisionIds.has(ref.sourceRevisionId),
      );
      const retainedRefs = this.resolveRefSources(head.scopeProjectId, retained);
      if (
        retainedRefs.length !== retained.length ||
        this.deletionBarrierTripped(retainedRefs, 0)
      ) {
        // A different barrier has overtaken this re-evaluation. Failing the
        // participant preserves the original barrier and retries visibly;
        // it never writes a successor with unverified provenance.
        throw new CognitionStateCorrupt();
      }
      const retainedBySpan = new Map(
        retainedRefs.map((ref) => [ref.evidenceSpanId, ref] as const),
      );
      const basisSpanRefs: Array<CognitionTargetSpanRef & { ordinal: number }> = [];
      const supportSpanRefs: Array<CognitionTargetSpanRef & { ordinal: number }> = [];
      for (const evidenceRef of retained) {
        const resolved = retainedBySpan.get(evidenceRef.evidenceSpanId);
        if (resolved === undefined) {
          throw new CognitionStateCorrupt();
        }
        (evidenceRef.linkRole === 'BASIS' ? basisSpanRefs : supportSpanRefs).push({
          ...resolved,
          ordinal: evidenceRef.ordinal,
        });
      }
      const isRetraction = basisSpanRefs.length === 0;
      const successorRevisionId = randomUUID();
      const now = Date.now();
      this.repository.insertRevisionSuccessor({
        revisionId: successorRevisionId,
        cognitionId: head.cognitionId,
        revisionNo: head.revisionNo + 1,
        statement: isRetraction ? SOURCE_DELETION_RETRACTION_STATEMENT : head.statement,
        type: head.type,
        effectiveScope: head.effectiveScope,
        scopeProjectId: head.scopeProjectId,
        scopeAgentRegistrationId: head.scopeAgentRegistrationId,
        scopeAuthorization: head.scopeAuthorization,
        allowedInfluence: head.allowedInfluence,
        temporalValidity: head.temporalValidity,
        uncertainty: head.uncertainty,
        assertion: head.assertion,
        createdByOperationId: operation.operationId,
        parentRevisionId: head.revisionId,
        parentRelation: 'SUPERSEDES',
        basisSpanRefs,
        supportSpanRefs,
        createdAtMs: now,
      });
      if (
        !this.repository.compareAndSwapHead(
          head.cognitionId,
          head.revisionId,
          successorRevisionId,
          isRetraction ? 'WITHDRAWN' : 'ACTIVE',
        )
      ) {
        throw new CognitionHeadConflict();
      }
      this.dependencies.lexicalReceipts.recordProjectionWork({
        revisionId: successorRevisionId,
        cognitionId: head.cognitionId,
        supersedesRevisionId: head.revisionId,
        createdAtMs: now,
      });
      this.dependencies.repository.clearSourceChangeSuspensions(cognitionId);
    }
  }

  // ---- The state machine drive ----

  private async driveClaimed(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    for (let guard = 0; guard < DRIVE_PASS_STATE_GUARD; guard += 1) {
      const current = this.dependencies.repository.getOperation(claim.workId);
      if (current === null || current.claimToken !== claim.claimToken) {
        return;
      }
      const automatic = current.triggerKind === 'AUTOMATIC_WINDOW';
      const command = automatic
        ? null
        : this.dependencies.repository.findCommandByOperationId(current.operationId);
      switch (current.state) {
        case 'received':
        case 'waiting_for_evidence':
          if (automatic) {
            this.planWindowPhase(claim.claimToken, current);
          } else if (command !== null && isDirectCognitionCommand(command.kind)) {
            this.applyDirectCommandPhase(claim.claimToken, current);
          } else {
            this.resolveTargetPhase(claim.claimToken, current);
          }
          continue;
        case 'target_resolved':
        case 'retry_pending':
          await this.interpretPhase(claim, current, signal);
          continue;
        case 'applying':
          if (automatic) {
            this.applyAutomaticPhase(claim.claimToken, current);
          } else {
            this.applyPhase(claim.claimToken, current);
          }
          continue;
        default:
          return;
      }
    }
    throw new CognitionWorkInvariantViolation(claim.workId);
  }

  /** received / waiting_for_evidence → target_resolved | waiting | needs_target | needs_scope. */
  private resolveTargetPhase(
    claimToken: string,
    operation: CognitionOperationRecord,
  ): void {
    const command = this.requireCommand(operation.operationId);
    const terminateAs = (
      state: 'needs_target' | 'needs_scope' | 'discarded_deleted_generation',
      detailCode: string,
    ): void => {
      this.terminate(operation, claimToken, {
        state,
        finalResult: TERMINAL_STATE_TO_FINAL_RESULT[state],
        detailCode,
      });
    };
    if (command.projectId === null) {
      // Even the narrowest safe scope is indeterminate without a Project.
      terminateAs('needs_scope', 'PROJECT_UNRESOLVED');
      return;
    }
    const waitOrTimeout = (detailCode: string): void => {
      const now = Date.now();
      const deadline = operation.createdAtMs + this.dependencies.evidenceWaitMaxMs();
      if (now >= deadline) {
        terminateAs('needs_target', detailCode);
        return;
      }
      this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
        state: 'waiting_for_evidence',
        nextRunAtMs: now + this.dependencies.retryPolicy.delayMs(1, operation.operationId),
        waitingDeadlineMs: deadline,
        lastErrorCode: null,
        releaseClaim: true,
      });
    };
    const resolveTo = (refs: readonly CognitionTargetSpanRef[]): void => {
      // The barrier observation was frozen at submit: any barrier — older
      // than the command or landing right now — refuses the work instead of
      // resurrecting deleted content into a cognition.
      if (this.deletionBarrierTripped(refs, operation.observedDeletionGeneration)) {
        terminateAs('discarded_deleted_generation', 'DISCARDED_DELETED_GENERATION');
        return;
      }
      this.dependencies.repository.transact(() => {
        this.dependencies.repository.updateTriggerTargetRefs(
          operation.triggerId,
          refs[0]?.sourceRevisionId ?? null,
          refs,
          null,
          operation.observedDeletionGeneration,
        );
        this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
          state: 'target_resolved',
          nextRunAtMs: null,
          waitingDeadlineMs: null,
          lastErrorCode: null,
        });
      });
    };
    const hint = command.targetHint;
    if (hint === null) {
      if (command.channel === 'HOOK') {
        // Target priority level 3 (F1-06): the Hook-detected intent targets
        // the bounded most recent Agent reply in the same Project — never a
        // guessed native session and never the whole conversation.
        const recent = this.dependencies.sourceEvidence.findLatestRoleSpan(
          command.projectId,
          'AGENT_GENERATED',
        );
        if (recent !== null && recent.eligibleForCognition) {
          resolveTo([
            {
              evidenceSpanId: recent.evidenceSpanId,
              sourceRevisionId: recent.sourceRevisionId,
              sourceId: recent.sourceId,
            },
          ]);
          return;
        }
      }
      terminateAs('needs_target', 'TARGET_HINT_MISSING');
      return;
    }
    if (hint.kind === 'EVIDENCE_REFS') {
      const bundle = this.dependencies.sourceEvidence.read({
        mode: 'EXACT_SPANS',
        projectId: command.projectId,
        purpose: 'EXPLICIT_COMMAND',
        evidenceSpanIds: hint.evidenceSpanIds,
      });
      if (bundle.spans.length !== hint.evidenceSpanIds.length) {
        waitOrTimeout('TARGET_EVIDENCE_REF_NOT_FOUND');
        return;
      }
      if (bundle.spans.some((span) => !span.eligibleForCognition || !this.modelRoleFor(span.role))) {
        terminateAs('needs_target', 'TARGET_EVIDENCE_INELIGIBLE');
        return;
      }
      resolveTo(
        bundle.spans.map((span) => ({
          evidenceSpanId: span.evidenceSpanId,
          sourceRevisionId: span.sourceRevisionId,
          sourceId: span.sourceId,
        })),
      );
      return;
    }
    if (hint.kind === 'COGNITION_ID') {
      // Direct commands are dispatched before target resolution. Reaching
      // this branch means a non-direct command carried an invalid target.
      throw new CognitionStateCorrupt();
    }
    const resolution = this.dependencies.sourceEvidence.resolveExactQuote({
      projectId: command.projectId,
      quote: hint.quote,
    });
    if (resolution.outcome === 'NOT_FOUND') {
      waitOrTimeout('TARGET_QUOTE_NOT_FOUND');
      return;
    }
    if (resolution.outcome === 'AMBIGUOUS') {
      terminateAs('needs_target', 'TARGET_QUOTE_AMBIGUOUS');
      return;
    }
    if (!resolution.span.eligibleForCognition || !this.modelRoleFor(resolution.span.role)) {
      terminateAs('needs_target', 'TARGET_EVIDENCE_INELIGIBLE');
      return;
    }
    resolveTo([
      {
        evidenceSpanId: resolution.span.evidenceSpanId,
        sourceRevisionId: resolution.span.sourceRevisionId,
        sourceId: resolution.span.sourceId,
      },
    ]);
  }

  /** target_resolved / retry_pending → interpreting → applying | retry_pending | terminal. */
  private async interpretPhase(
    claim: OwnerWorkClaim,
    operation: CognitionOperationRecord,
    signal: AbortSignal,
  ): Promise<void> {
    const command = this.dependencies.repository.findCommandByOperationId(operation.operationId);
    const projectId = command?.projectId ?? this.subjectOf(operation).projectId;
    if (command !== null && command.projectId === null) {
      throw new CognitionStateCorrupt();
    }
    const refs = operation.targetSpanRefs;
    if (refs.length === 0) {
      throw new CognitionStateCorrupt();
    }
    const maxRounds = this.dependencies.configuration.effective(
      COGNITION_INTERPRETATION_MAX_ROUNDS_KEY,
    );
    if (operation.interpretationRounds >= maxRounds) {
      this.terminate(operation, claim.claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'COGNITION_INTERPRETATION_ROUNDS_EXHAUSTED',
      });
      this.dependencies.onTerminalFailure?.({
        operationId: operation.operationId,
        errorCode: 'COGNITION_INTERPRETATION_ROUNDS_EXHAUSTED',
        attempts: operation.retryCount,
      });
      return;
    }
    // The delete barrier precedes any model call, unconditionally.
    if (this.deletionBarrierTripped(refs, operation.observedDeletionGeneration)) {
      this.terminate(operation, claim.claimToken, {
        state: 'discarded_deleted_generation',
        finalResult: 'REFUSED',
        detailCode: 'DISCARDED_DELETED_GENERATION',
      });
      return;
    }
    const model = await this.dependencies.modelResolver();
    if (model === null) {
      this.terminate(operation, claim.claimToken, {
        state: 'blocked_model_setup',
        finalResult: 'MODEL_SETUP_REQUIRED',
        detailCode: null,
      });
      return;
    }
    // Prospective permission: a started operation keeps its frozen snapshot;
    // a never-started one is re-judged now.
    let snapshot = operation.permissionSnapshot;
    if (snapshot === null) {
      const eligibility = this.dependencies.dataLifecycle.checkEligibility({
        useKind: 'COGNITION_MODEL_PROCESSING',
        scope: {
          userId: this.dependencies.userId(),
          agentRegistrationId: null,
          projectId,
          sourceId: null,
          operationId: null,
          processingLocation: model.processingLocation,
          providerId: model.profileId,
          profileGeneration: model.profileGeneration,
        },
      });
      if (!eligibility.eligible) {
        this.terminate(operation, claim.claimToken, {
          state: 'blocked_permission',
          finalResult: 'MODEL_PERMISSION_REQUIRED',
          detailCode: null,
        });
        return;
      }
      snapshot = {
        generation: eligibility.generation,
        matchedPermissionIds: eligibility.matchedPermissionIds,
        providerId: model.profileId,
        profileGeneration: model.profileGeneration,
        processingLocation: model.processingLocation,
      };
    }
    const round = operation.interpretationRounds + 1;
    const spansBundle = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      projectId,
      purpose:
        operation.triggerKind === 'AUTOMATIC_WINDOW' ? 'AUTOMATIC_COVERAGE' : 'EXPLICIT_COMMAND',
      evidenceSpanIds: [...operation.targetSpanRefs, ...operation.contextSpanRefs].map(
        (ref) => ref.evidenceSpanId,
      ),
    });
    if (spansBundle.spans.length !== operation.targetSpanRefs.length + operation.contextSpanRefs.length) {
      throw new CognitionStateCorrupt();
    }
    // F1-07: the scope-compatible current heads the model judges relations
    // against. The recall fails closed while the lexical watermark lags —
    // before the model call, so no round is burned on a stale index.
    let requestCandidates: CognitionModelCandidateRevision[];
    try {
      requestCandidates = this.recallRequestCandidates(command, operation, spansBundle, projectId);
    } catch (error) {
      if (error instanceof CognitionLexicalIndexStale) {
        this.deferInterpretForStaleLexicalIndex(operation, claim.claimToken);
        return;
      }
      throw error;
    }
    const request = this.buildModelRequest(command, operation, spansBundle, round, requestCandidates);
    this.dependencies.repository.transitionOperation(operation.operationId, claim.claimToken, {
      state: 'interpreting',
      interpretationRounds: round,
      permissionSnapshot: snapshot,
      lastErrorCode: null,
    });
    const startedAtMs = Date.now();
    const deadlineMs = startedAtMs + this.dependencies.modelTimeoutMs();
    // A work lease protects exclusive ownership; it is not the user-configured
    // HTTP deadline. Before outbound I/O, extend the exact held claim through
    // the configured model window and retain the original lease duration for
    // the post-response owner transaction. Without this CAS renewal, a valid
    // 120s model timeout is silently clipped by the normal 30s work lease.
    const settlementLeaseMs = Math.max(1, claim.leaseUntilMs - startedAtMs);
    if (!this.renewClaim(claim, deadlineMs + settlementLeaseMs)) {
      // Another owner/recovery path won the claim before model I/O. It owns
      // the next transition; never send a duplicated request under a stale
      // token.
      return;
    }
    try {
      const result = await model.adapter.interpret(request, { deadlineMs, signal });
      const batch = this.validateModelBatch(result.batch, request, result.httpAttempts);
      const latencyMs = Date.now() - startedAtMs;
      const modelCallId = randomUUID();
      // Claim-lost rollback: a delete sweep that landed mid-call wins; the
      // whole post-call write (model call record, interpretations, applying
      // transition) rolls back together.
      this.dependencies.repository.transact(() => {
        const transitioned = this.dependencies.repository.transitionOperation(
          operation.operationId,
          claim.claimToken,
          { state: 'applying' },
        );
        if (!transitioned) {
          throw new ClaimLostDuringModelCall();
        }
        this.dependencies.repository.insertModelCall({
          modelCallId,
          operationId: operation.operationId,
          roundNo: round,
          httpAttempts: result.httpAttempts,
          repairUsed: result.repairsUsed,
          latencyMs,
          status: 'SUCCEEDED',
          errorCode: null,
          createdAtMs: Date.now(),
        });
        for (const interpretation of batch.interpretations) {
          this.dependencies.repository.insertInterpretation({
            interpretationId: randomUUID(),
            operationId: operation.operationId,
            modelCallId,
            roundNo: round,
            statement: interpretation.statement,
            proposedType: interpretation.type,
            proposedScope: interpretation.scope,
            proposedAllowedInfluence: [...interpretation.allowedInfluence],
            persistence: interpretation.persistence,
            temporalValidity: interpretation.temporalValidity,
            uncertainty: interpretation.uncertainty,
            targetSpanIds: [...interpretation.targetSpanIds],
            sourceRevisionIds: [...interpretation.sourceRevisionIds],
            relationKind: interpretation.relation?.kind ?? null,
            relationRevisionId: interpretation.relation?.revisionId ?? null,
            createdAtMs: Date.now(),
          });
        }
      });
    } catch (error) {
      if (error instanceof ClaimLostDuringModelCall) {
        return;
      }
      const latencyMs = Date.now() - startedAtMs;
      if (error instanceof CognitionModelTransientFailure || error instanceof CognitionModelCallAborted) {
        const aborted = error instanceof CognitionModelCallAborted;
        this.dependencies.repository.transact(() => {
          this.dependencies.repository.insertModelCall({
            modelCallId: randomUUID(),
            operationId: operation.operationId,
            roundNo: round,
            httpAttempts: aborted ? 0 : error.attemptsUsed,
            repairUsed: 0,
            latencyMs,
            status: aborted ? 'ABORTED' : 'TRANSIENT_FAILURE',
            errorCode: error.code,
            createdAtMs: Date.now(),
          });
          this.dependencies.repository.transitionOperation(operation.operationId, claim.claimToken, {
            state: 'retry_pending',
            nextRunAtMs:
              Date.now() + this.dependencies.retryPolicy.delayMs(round, operation.operationId),
            lastErrorCode: error.code,
            releaseClaim: true,
          });
        });
        return;
      }
      if (error instanceof CognitionModelPermanentFailure) {
        this.dependencies.repository.transact(() => {
          this.dependencies.repository.insertModelCall({
            modelCallId: randomUUID(),
            operationId: operation.operationId,
            roundNo: round,
            httpAttempts: error.attemptsUsed,
            repairUsed: 0,
            latencyMs,
            status: 'PERMANENT_FAILURE',
            errorCode: error.code,
            createdAtMs: Date.now(),
          });
        });
        this.terminate(operation, claim.claimToken, {
          state: 'failed',
          finalResult: 'FAILED',
          detailCode: error.code,
        });
        this.dependencies.onTerminalFailure?.({
          operationId: operation.operationId,
          errorCode: error.code,
          attempts: operation.retryCount,
        });
        return;
      }
      throw error;
    }
  }

  /** applying → completed | discarded | failed (the commit transaction). */
  private applyPhase(claimToken: string, operation: CognitionOperationRecord): void {
    const command = this.requireCommand(operation.operationId);
    if (command.projectId === null) {
      throw new CognitionStateCorrupt();
    }
    const refs = operation.targetSpanRefs;
    const refsById = new Map(refs.map((ref) => [ref.evidenceSpanId, ref]));
    const rounds = this.dependencies.repository.listInterpretations(operation.operationId);
    const latestRound = Math.max(...rounds.map((entry) => entry.roundNo));
    const interpretations = rounds.filter((entry) => entry.roundNo === latestRound);
    if (interpretations.length === 0) {
      throw new CognitionStateCorrupt();
    }
    const spanRoles = new Map(
      this.dependencies.sourceEvidence
        .read({
          mode: 'EXACT_SPANS',
          projectId: command.projectId,
          purpose: 'EXPLICIT_COMMAND',
          evidenceSpanIds: refs.map((ref) => ref.evidenceSpanId),
        })
        .spans.map((span) => [span.evidenceSpanId, span.role] as const),
    );

    const admitted: AdmittedInterpretation[] = [];
    let skippedTaskLocal = 0;
    let skippedUncertain = 0;
    let skippedCapped = 0;
    for (const interpretation of interpretations) {
      if (interpretation.persistence !== 'DURABLE' || interpretation.proposedScope === 'TASK_LOCAL') {
        skippedTaskLocal += 1;
        continue;
      }
      if (interpretation.uncertainty !== 'LOW') {
        skippedUncertain += 1;
        continue;
      }
      const cited = interpretation.targetSpanIds.filter((spanId) => refsById.has(spanId));
      if (cited.length !== interpretation.targetSpanIds.length) {
        throw new CognitionStateCorrupt();
      }
      const citedRoles = new Set(
        cited.map((spanId) => {
          const role = spanRoles.get(spanId);
          if (role === undefined) {
            throw new CognitionStateCorrupt();
          }
          return role;
        }),
      );
      if (
        ![...citedRoles].every((role) => SOURCE_ROLE_ALLOWED_TYPES[role].includes(interpretation.proposedType))
      ) {
        skippedCapped += 1;
        continue;
      }
      const influence = interpretation.proposedAllowedInfluence.filter((entry) =>
        TYPE_ALLOWED_INFLUENCE[interpretation.proposedType].includes(entry),
      );
      if (influence.length === 0) {
        skippedCapped += 1;
        continue;
      }
      // The model proposes scope but never authorizes an expansion.  The same
      // UserControl authorizer used by CHANGE_SCOPE consumes the original
      // user command here; without a positive authorization it is narrowed.
      if (interpretation.proposedScope === 'USER_GLOBAL') {
        const authorizer = this.dependencies.scopeAuthorization;
        if (authorizer !== undefined) {
          try {
            const authorized = authorizer.authorizeCognitionScopeChange({
              projectId: command.projectId,
              requestedScope: 'USER_GLOBAL',
              scopeAgentRegistrationId: null,
              commandChannel: command.channel,
              commandText: command.commandText,
              commandId: command.commandId,
              authorizationBasis: 'COMMAND_TEXT',
            });
            admitted.push({
              interpretation,
              citedSpanIds: cited,
              citedRevisionIds: [...new Set(cited.map((spanId) => refsById.get(spanId)?.sourceRevisionId ?? ''))],
              influence,
              effectiveScope: authorized.effectiveScope,
              scopeAgentRegistrationId: authorized.scopeAgentRegistrationId,
              scopeAuthorization:
                authorized.authorizationBasis === null || authorized.authorizationCommandId === null
                  ? null
                  : { kind: authorized.authorizationBasis, commandId: authorized.authorizationCommandId },
              narrowed: false,
            });
            continue;
          } catch {
            // The user did not give an admissible explicit expansion; retain
            // the safe Project-local result and surface SAVED_WITH_LIMITS.
          }
        }
        admitted.push({
          interpretation,
          citedSpanIds: cited,
          citedRevisionIds: [...new Set(cited.map((spanId) => refsById.get(spanId)?.sourceRevisionId ?? ''))],
          influence,
          effectiveScope: 'PROJECT',
          scopeAgentRegistrationId: null,
          scopeAuthorization: null,
          narrowed: true,
        });
        continue;
      }
      if (interpretation.proposedScope === 'PROJECT_AGENT' && command.agentRegistrationId !== null) {
        admitted.push({
          interpretation,
          citedSpanIds: cited,
          citedRevisionIds: [...new Set(cited.map((spanId) => refsById.get(spanId)?.sourceRevisionId ?? ''))],
          influence,
          effectiveScope: 'PROJECT_AGENT',
          scopeAgentRegistrationId: command.agentRegistrationId,
          narrowed: false,
        });
        continue;
      }
      admitted.push({
        interpretation,
        citedSpanIds: cited,
        citedRevisionIds: [...new Set(cited.map((spanId) => refsById.get(spanId)?.sourceRevisionId ?? ''))],
        influence,
        effectiveScope: 'PROJECT',
        scopeAgentRegistrationId: null,
        narrowed: interpretation.proposedScope !== 'PROJECT',
      });
    }
    if (admitted.length === 0) {
      if (skippedTaskLocal > 0 && skippedUncertain === 0 && skippedCapped === 0) {
        this.terminate(operation, claimToken, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: 'TASK_LOCAL_ONLY',
        });
        return;
      }
      this.terminate(operation, claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'COGNITION_NO_ADMISSIBLE_INTERPRETATION',
      });
      this.dependencies.onTerminalFailure?.({
        operationId: operation.operationId,
        errorCode: 'COGNITION_NO_ADMISSIBLE_INTERPRETATION',
        attempts: operation.retryCount,
      });
      return;
    }
    const winner = admitted[0];
    if (winner === undefined) {
      throw new CognitionStateCorrupt();
    }
    const rest = admitted.slice(1);
    const now = Date.now();
    let finalized: 'LOST' | 'DONE';
    try {
      finalized = this.dependencies.repository.transact((): 'LOST' | 'DONE' => {
      const current = this.dependencies.repository.getOperation(operation.operationId);
      if (
        current === null ||
        current.claimToken !== claimToken ||
        current.state !== 'applying'
      ) {
        // A delete sweep won the race; it already finalized the command.
        return 'LOST';
      }
      // The commit re-checks: evidence still present and eligible, and the
      // deletion barrier has not advanced since the trigger observed it.
      const spansNow = this.dependencies.sourceEvidence.read({
        mode: 'EXACT_SPANS',
        projectId: command.projectId as string,
        purpose: 'EXPLICIT_COMMAND',
        evidenceSpanIds: [...winner.citedSpanIds],
      });
      const evidenceGone =
        spansNow.spans.length !== winner.citedSpanIds.length ||
        spansNow.spans.some((span) => !span.eligibleForCognition);
      if (this.deletionBarrierTripped(refs, current.observedDeletionGeneration)) {
        this.transitionTerminalLocked(current, claimToken, command.commandId, {
          state: 'discarded_deleted_generation',
          finalResult: 'REFUSED',
          detailCode: 'DISCARDED_DELETED_GENERATION',
        });
        return 'DONE';
      }
      if (evidenceGone) {
        this.transitionTerminalLocked(current, claimToken, command.commandId, {
          state: 'failed',
          finalResult: 'FAILED',
          detailCode: 'COGNITION_EVIDENCE_VANISHED',
        });
        return 'DONE';
      }
      const decision = this.decideProposalCommit(
        {
          operation,
          admitted: winner,
          scopeProjectId: command.projectId as string,
          assertion:
            winner.interpretation.proposedType === 'WorldClaim'
              ? 'SOURCE_ASSERTED_UNVERIFIED'
              : 'USER_CONFIRMED',
          refsById,
        },
        { byIdentity: new Map(), byDigest: new Map() },
      );
      const appliedRevisionId = this.applyProposalDecision(operation, decision, now, {
        spent: 0,
        max: this.dependencies.configuration.effective(COGNITION_SEMANTIC_REBASE_MAX_KEY),
      });
      const outcome: ProposalCommitOutcome =
        decision.outcome === 'NO_CHANGE'
          ? { outcome: 'NO_CHANGE', cognitionId: decision.cognitionId }
          : decision.outcome === 'REINFORCED'
            ? {
                outcome: 'REINFORCED',
                cognitionId: decision.cognitionId,
                revisionId: appliedRevisionId ?? decision.successorRevisionId,
              }
            : {
                outcome: 'COMMITTED_NEW',
                cognitionId: decision.cognitionId,
                revisionId: decision.revisionId,
              };
      if (outcome.outcome === 'NO_CHANGE') {
        // Exact idempotent convergence (command replay or a Hook/MCP race).
        this.transitionTerminalLocked(current, claimToken, command.commandId, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: 'NO_CHANGE_IDEMPOTENT',
          cognitionId: outcome.cognitionId,
        });
        return 'DONE';
      }
      // A handled explicit target is recorded as a non-contiguous EXPLICIT
      // segment; it never advances the AUTOMATIC cursor.
      this.recordExplicitSegments(
        winner.citedSpanIds.map((spanId) => {
          const ref = refsById.get(spanId);
          if (ref === undefined) {
            throw new CognitionStateCorrupt();
          }
          return ref;
        }),
        operation.operationId,
        now,
      );
      // Further admissible interpretations are recorded, never silently
      // merged or dropped without a trace.
      for (const deferred of rest) {
        const deferredIdentity = cognitionProposalIdentity({
          sourceRevisionIds: deferred.citedRevisionIds,
          evidenceSpanIds: deferred.citedSpanIds,
          statement: deferred.interpretation.statement,
          type: deferred.interpretation.proposedType,
          effectiveScope: deferred.effectiveScope,
          scopeProjectId: command.projectId as string,
          scopeAgentRegistrationId: deferred.scopeAgentRegistrationId,
          temporalValidity: deferred.interpretation.temporalValidity,
        });
        if (this.dependencies.repository.findProposalByIdentity(deferredIdentity) === null) {
          this.dependencies.repository.insertProposal({
            proposalId: randomUUID(),
            proposalIdentity: deferredIdentity,
            operationId: operation.operationId,
            canonicalStatement: deferred.interpretation.statement,
            statementDigest: deferredIdentity,
            type: deferred.interpretation.proposedType,
            effectiveScope: deferred.effectiveScope,
            scopeProjectId: command.projectId as string,
            scopeAgentRegistrationId: deferred.scopeAgentRegistrationId,
            effectiveAllowedInfluence: [...deferred.influence],
            temporalValidity: deferred.interpretation.temporalValidity,
            disposition: 'DEFERRED',
            cognitionId: null,
            createdAtMs: now,
          });
        }
      }
      this.transitionTerminalLocked(current, claimToken, command.commandId, {
        state: 'completed',
        finalResult:
          outcome.outcome === 'REINFORCED'
            ? 'SAVED'
            : winner.narrowed
              ? 'SAVED_WITH_LIMITS'
              : 'SAVED',
        detailCode:
          outcome.outcome === 'REINFORCED'
            ? 'REINFORCED_EXISTING_COGNITION'
            : winner.narrowed
              ? 'SCOPE_NARROWED_TO_PROJECT'
              : null,
        cognitionId: outcome.cognitionId,
        resultRevisionId: outcome.revisionId,
      });
      return 'DONE';
      });
    } catch (error) {
      if (error instanceof CognitionLexicalIndexStale) {
        // The lexical watermark lags: retry with a bound, never dedupe
        // against a stale index or a bare statement digest.
        this.deferForStaleLexicalIndex(operation, claimToken);
        return;
      }
      if (error instanceof CognitionHeadConflict) {
        this.terminate(operation, claimToken, {
          state: 'conflict',
          finalResult: 'CONFLICT_RETRY_REQUIRED',
          detailCode: null,
        });
        return;
      }
      throw error;
    }
    if (finalized === 'DONE') {
      return;
    }
    // 'LOST': the sweep owns the terminal transition now.
  }

  // ---- F1-06: automatic coverage phases ----

  /** received → target_resolved | completed (window planning; no model call). */
  private planWindowPhase(claimToken: string, operation: CognitionOperationRecord): void {
    const state = this.subjectOf(operation);
    const targetTokens = this.dependencies.distillation.effectiveTargetInputTokens();
    if (targetTokens === null) {
      // No active model: no input budget exists to plan against.
      this.terminate(operation, claimToken, {
        state: 'blocked_model_setup',
        finalResult: 'MODEL_SETUP_REQUIRED',
        detailCode: null,
      });
      return;
    }
    if (state.subjectKind === 'FILE_DISTILLATION') {
      this.planFileWindow(claimToken, operation, state, targetTokens);
      return;
    }
    this.planStreamWindow(claimToken, operation, state, targetTokens);
  }

  private planStreamWindow(
    claimToken: string,
    operation: CognitionOperationRecord,
    state: DistillationStateRecord,
    targetTokens: number,
  ): void {
    if (
      state.agentRegistrationId === null ||
      state.connectorInstallationId === null ||
      state.nativeSessionId === null
    ) {
      throw new CognitionStateCorrupt();
    }
    const window = this.dependencies.sourceEvidence.readConversationStreamWindow({
      projectId: state.projectId,
      agentRegistrationId: state.agentRegistrationId,
      connectorInstallationId: state.connectorInstallationId,
      nativeSessionId: state.nativeSessionId,
      afterAcceptanceSeq: state.contiguousCoveredThroughSeq,
      limit: STREAM_WINDOW_REVISION_READ_LIMIT,
    });
    const turns: CoverageTurnFacts[] = window.turns
      .filter((turn) => turn.complete)
      .map((turn) => ({
        sourceId: turn.sourceId,
        revisions: turn.revisions.map((revision) => this.canonicalUnitOf(revision)),
      }));
    const plan = planStreamWindow({
      turns,
      currentCursor: state.contiguousCoveredThroughSeq,
      partialThroughOrdinal: state.partialCoveredThroughOrdinal,
      targetTokens,
      maxSpans: DISTILLATION_WINDOW_MAX_SPANS,
      splitRevision: (unit) => this.paragraphUnitsOf(unit),
    });
    if (plan.kind === 'NO_WORK') {
      this.repository.transact(() => {
        this.recordOpenTailIfPresent(state, window, operation.operationId);
        this.transitionTerminalLocked(operation, claimToken, null, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: null,
        });
      });
      return;
    }
    if (plan.kind === 'STRUCTURAL_HOLE') {
      this.repository.transact(() => {
        this.recordStructuralHole(state, plan.unit, operation.operationId);
        this.transitionTerminalLocked(operation, claimToken, null, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: null,
        });
      });
      return;
    }
    const overlapRefs = this.overlapRefsFor(state);
    this.repository.transact(() => {
      this.repository.updateTriggerWindowPlan(
        operation.triggerId,
        plan.units.map((unit) => this.refOfUnit(unit)),
        overlapRefs,
        operation.observedDeletionGeneration,
        {
          coveredThroughSeq: plan.coveredThroughSeq,
          partialThroughOrdinal: plan.partialThroughOrdinal,
          lastTurnSourceId: plan.lastTurnSourceId,
          startSeq: plan.units[0]?.sequence ?? state.contiguousCoveredThroughSeq,
          endSeq: plan.units[plan.units.length - 1]?.sequence ?? state.contiguousCoveredThroughSeq,
        },
      );
      this.repository.transitionOperation(operation.operationId, claimToken, {
        state: 'target_resolved',
        nextRunAtMs: null,
        waitingDeadlineMs: null,
        lastErrorCode: null,
      });
    });
  }

  private planFileWindow(
    claimToken: string,
    operation: CognitionOperationRecord,
    state: DistillationStateRecord,
    targetTokens: number,
  ): void {
    if (state.sourceRevisionId === null) {
      throw new CognitionStateCorrupt();
    }
    const file = this.dependencies.sourceEvidence.readFileDistillationWindow({
      projectId: state.projectId,
      sourceRevisionId: state.sourceRevisionId,
    });
    if (file === null) {
      this.terminate(operation, claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'DISTILLATION_SUBJECT_MISSING',
      });
      this.dependencies.onTerminalFailure?.({
        operationId: operation.operationId,
        errorCode: 'DISTILLATION_SUBJECT_MISSING',
        attempts: operation.retryCount,
      });
      return;
    }
    const units = this.fileUnitsOf(file);
    const plan = planFileWindow({
      units: units.slice(state.contiguousCoveredThroughSeq),
      targetTokens,
      maxSpans: DISTILLATION_WINDOW_MAX_SPANS,
    });
    if (plan.kind === 'NO_WORK') {
      this.terminate(operation, claimToken, {
        state: 'completed',
        finalResult: 'NO_CHANGE',
        detailCode: null,
      });
      return;
    }
    if (plan.kind === 'STRUCTURAL_HOLE') {
      this.repository.transact(() => {
        this.recordStructuralHole(state, plan.unit, operation.operationId);
        this.transitionTerminalLocked(operation, claimToken, null, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: null,
        });
      });
      return;
    }
    this.repository.transact(() => {
      this.repository.updateTriggerWindowPlan(
        operation.triggerId,
        plan.units.map((unit) => this.refOfUnit(unit)),
        [],
        operation.observedDeletionGeneration,
        {
          coveredThroughSeq: state.contiguousCoveredThroughSeq + plan.coveredCount,
          partialThroughOrdinal: 0,
          lastTurnSourceId: null,
          startSeq: state.contiguousCoveredThroughSeq + 1,
          endSeq: state.contiguousCoveredThroughSeq + plan.coveredCount,
        },
      );
      this.repository.transitionOperation(operation.operationId, claimToken, {
        state: 'target_resolved',
        nextRunAtMs: null,
        waitingDeadlineMs: null,
        lastErrorCode: null,
      });
    });
  }

  /** applying → completed | conflict | discarded | failed (window + coverage commit). */
  private applyAutomaticPhase(claimToken: string, operation: CognitionOperationRecord): void {
    const state = this.subjectOf(operation);
    const plan = operation.windowPlan;
    if (plan === null) {
      throw new CognitionStateCorrupt();
    }
    const refs = operation.targetSpanRefs;
    const refsById = new Map(
      [...refs, ...operation.contextSpanRefs].map((ref) => [ref.evidenceSpanId, ref] as const),
    );
    const rounds = this.dependencies.repository.listInterpretations(operation.operationId);
    const latestRound = Math.max(...rounds.map((entry) => entry.roundNo));
    const interpretations = rounds.filter((entry) => entry.roundNo === latestRound);
    if (interpretations.length === 0) {
      throw new CognitionStateCorrupt();
    }
    const spanRoles = new Map(
      this.dependencies.sourceEvidence
        .read({
          mode: 'EXACT_SPANS',
          projectId: state.projectId,
          purpose: 'AUTOMATIC_COVERAGE',
          evidenceSpanIds: [...refsById.keys()],
        })
        .spans.map((span) => [span.evidenceSpanId, span.role] as const),
    );
    const { admitted, skipped } = this.admitAutomaticInterpretations(
      interpretations,
      refsById,
      spanRoles,
      state,
    );
    const now = Date.now();
    let finalized: 'LOST' | 'DONE';
    try {
      finalized = this.dependencies.repository.transact((): 'LOST' | 'DONE' => {
        const current = this.dependencies.repository.getOperation(operation.operationId);
        if (
          current === null ||
          current.claimToken !== claimToken ||
          current.state !== 'applying'
        ) {
          return 'LOST';
        }
        if (this.deletionBarrierTripped(refs, current.observedDeletionGeneration)) {
          this.transitionTerminalLocked(current, claimToken, null, {
            state: 'discarded_deleted_generation',
            finalResult: 'REFUSED',
            detailCode: 'DISCARDED_DELETED_GENERATION',
          });
          return 'DONE';
        }
        const committedIds: string[] = [];
        const reinforcedIds: string[] = [];
        let noChangeCount = 0;
        // Decide every candidate read first, then write: one window's own
        // lexical receipts never make a later candidate read look stale.
        const batch: ProposalDecisionBatch = { byIdentity: new Map(), byDigest: new Map() };
        const decisions = admitted.map((candidate) =>
          this.decideProposalCommit(
            {
              operation,
              admitted: candidate,
              scopeProjectId: state.projectId,
              assertion:
                candidate.interpretation.proposedType === 'WorldClaim'
                  ? 'SOURCE_ASSERTED_UNVERIFIED'
                  : 'AUTO_DERIVED',
              refsById,
            },
            batch,
          ),
        );
        // F1-07: one semantic rebase budget per operation commit; a window
        // batch mate that moved a head is rebased onto, never last-write-wins.
        const rebaseBudget = {
          spent: 0,
          max: this.dependencies.configuration.effective(COGNITION_SEMANTIC_REBASE_MAX_KEY),
        };
        for (const decision of decisions) {
          this.applyProposalDecision(operation, decision, now, rebaseBudget);
          if (decision.outcome === 'NO_CHANGE') {
            noChangeCount += 1;
          } else if (decision.outcome === 'REINFORCED') {
            reinforcedIds.push(decision.cognitionId);
          } else {
            committedIds.push(decision.cognitionId);
          }
        }
        // The window result, the WindowContentResult and the coverage cursor
        // commit in this one Cognition transaction.
        this.repository.insertCoverageSegment({
          segmentId: randomUUID(),
          subjectKey: state.subjectKey,
          channel: 'AUTOMATIC',
          kind: 'COVERED',
          startSeq: plan.startSeq,
          endSeq: plan.endSeq,
          sourceRevisionRefs: [...new Set(refs.map((ref) => ref.sourceRevisionId))],
          evidenceSpanRefs: refs.map((ref) => ref.evidenceSpanId),
          overlapRevisionRefs:
            operation.contextSpanRefs.length === 0
              ? null
              : [...new Set(operation.contextSpanRefs.map((ref) => ref.sourceRevisionId))],
          windowStatus:
            committedIds.length + reinforcedIds.length + noChangeCount > 0
              ? 'COVERED'
              : 'COVERED_NO_ADMISSIBLE',
          windowResult: {
            committedCognitionIds: committedIds,
            reinforcedCognitionIds: reinforcedIds,
            noChangeCount,
            deferredCount: skipped,
          },
          operationId: operation.operationId,
          createdAtMs: now,
        });
        this.repository.updateDistillationState(
          state.subjectKey,
          {
            contiguousCoveredThroughSeq: plan.coveredThroughSeq,
            partialCoveredThroughOrdinal: plan.partialThroughOrdinal,
            lastCoveredTurnSourceId: plan.lastTurnSourceId,
            openTailRevisionId: this.clearedOpenTail(state, plan.coveredThroughSeq),
          },
          now,
        );
        if (this.moreCoverageRemain(state, plan)) {
          this.insertAutomaticOperation(
            state.subjectKey,
            state.subjectKind === 'FILE_DISTILLATION'
              ? COGNITION_MANUAL_FILE_PRIORITY
              : COGNITION_AUTOMATIC_WINDOW_PRIORITY,
            state.sourceRevisionId,
          );
        }
        this.transitionTerminalLocked(current, claimToken, null, {
          state: 'completed',
          finalResult: 'NO_CHANGE',
          detailCode: null,
        });
        return 'DONE';
      });
    } catch (error) {
      if (error instanceof CognitionLexicalIndexStale) {
        this.deferForStaleLexicalIndex(operation, claimToken);
        return;
      }
      if (error instanceof CognitionHeadConflict) {
        // The semantic rebase budget is exhausted (or the moved head no longer
        // converges): the window did not commit and the cursor did not
        // advance; the explicit conflict state asks for a fresh retry.
        this.terminate(operation, claimToken, {
          state: 'conflict',
          finalResult: 'CONFLICT_RETRY_REQUIRED',
          detailCode: null,
        });
        return;
      }
      throw error;
    }
    if (finalized === 'DONE') {
      return;
    }
    // 'LOST': the sweep owns the terminal transition now.
  }

  // ---- F1-06: shared admission and the dedupe-close commit ----

  /**
   * Automatic-window admission (design §13.1): the explicit command's user
   * confirmation does not exist here, so user-typed cognition requires at
   * least one cited USER span; WorldClaim stays SOURCE_ASSERTED_UNVERIFIED
   * and the automatic path never creates USER_GLOBAL.
   */
  private admitAutomaticInterpretations(
    interpretations: readonly CognitionInterpretationRecord[],
    refsById: ReadonlyMap<string, CognitionTargetSpanRef>,
    spanRoles: ReadonlyMap<string, keyof typeof SOURCE_ROLE_ALLOWED_TYPES>,
    state: DistillationStateRecord,
  ): { admitted: AdmittedInterpretation[]; skipped: number } {
    const admitted: AdmittedInterpretation[] = [];
    let skipped = 0;
    for (const interpretation of interpretations) {
      if (interpretation.persistence !== 'DURABLE' || interpretation.proposedScope === 'TASK_LOCAL') {
        skipped += 1;
        continue;
      }
      if (interpretation.uncertainty !== 'LOW') {
        skipped += 1;
        continue;
      }
      const cited = interpretation.targetSpanIds.filter((spanId) => refsById.has(spanId));
      if (cited.length !== interpretation.targetSpanIds.length) {
        throw new CognitionStateCorrupt();
      }
      const citedRoles = new Set(
        cited.map((spanId) => {
          const role = spanRoles.get(spanId);
          if (role === undefined) {
            throw new CognitionStateCorrupt();
          }
          return role;
        }),
      );
      if (
        ![...citedRoles].every((role) =>
          SOURCE_ROLE_ALLOWED_TYPES[role].includes(interpretation.proposedType),
        )
      ) {
        skipped += 1;
        continue;
      }
      const influence = interpretation.proposedAllowedInfluence.filter((entry) =>
        TYPE_ALLOWED_INFLUENCE[interpretation.proposedType].includes(entry),
      );
      if (influence.length === 0) {
        skipped += 1;
        continue;
      }
      if (
        USER_CONFIRMATION_REQUIRED_TYPES.includes(interpretation.proposedType as never) &&
        ![...citedRoles].includes('USER')
      ) {
        // Agent-generated content becomes a user type only with an explicit
        // user confirmation; an automatic window is not one.
        skipped += 1;
        continue;
      }
      const scopeAgent =
        interpretation.proposedScope === 'PROJECT_AGENT' ? state.agentRegistrationId : null;
      admitted.push({
        interpretation,
        citedSpanIds: cited,
        citedRevisionIds: [
          ...new Set(cited.map((spanId) => refsById.get(spanId)?.sourceRevisionId ?? '')),
        ],
        influence,
        effectiveScope: scopeAgent === null ? 'PROJECT' : 'PROJECT_AGENT',
        scopeAgentRegistrationId: scopeAgent,
        narrowed: interpretation.proposedScope !== 'PROJECT' && scopeAgent === null,
      });
    }
    return { admitted, skipped };
  }

  /**
   * The dedupe-close decision (reads only): exact duplicate → NO_CHANGE;
   * semantic reinforcement → an immutable successor plan; otherwise a new
   * cognition plan. The candidate port throws CognitionLexicalIndexStale
   * while the watermark lags, and every candidate is re-judged against the
   * owner truth — the FTS row is only ever a bounded ref. Batching keeps one
   * window's own commits visible to each other before any write exists.
   */
  private decideProposalCommit(
    input: {
      readonly operation: CognitionOperationRecord;
      readonly admitted: AdmittedInterpretation;
      readonly scopeProjectId: string;
      readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
      readonly refsById: ReadonlyMap<string, CognitionTargetSpanRef>;
    },
    batch: ProposalDecisionBatch,
  ): ProposalDecision {
    const { admitted, scopeProjectId } = input;
    const identity = proposalIdentityOf(admitted, scopeProjectId);
    const batched = batch.byIdentity.get(identity);
    if (batched !== undefined) {
      return { outcome: 'NO_CHANGE', cognitionId: batched };
    }
    const existing = this.dependencies.repository.findProposalByIdentity(identity);
    if (existing !== null && existing.disposition === 'COMMITTED' && existing.cognitionId !== null) {
      return { outcome: 'NO_CHANGE', cognitionId: existing.cognitionId };
    }
    const statementDigest = digestOfStatement(admitted.interpretation.statement);
    const digestKey = [
      admitted.interpretation.proposedType,
      scopeProjectId,
      admitted.scopeAgentRegistrationId ?? '',
      statementDigest,
      JSON.stringify(canonicalTemporalValidity(admitted.interpretation.temporalValidity)),
    ].join(' ');
    const batchedNew = batch.byDigest.get(digestKey);
    if (batchedNew !== undefined) {
      // The same statement already lands in this window: merge the extra
      // evidence into the pending commit instead of duplicating the cognition.
      for (const spanId of admitted.citedSpanIds) {
        const ref = input.refsById.get(spanId);
        if (ref === undefined) {
          throw new CognitionStateCorrupt();
        }
        batchedNew.basisRefs.set(ref.evidenceSpanId, ref);
      }
      for (const revisionId of admitted.citedRevisionIds) {
        batchedNew.citedRevisionIds.add(revisionId);
      }
      return { outcome: 'NO_CHANGE', cognitionId: batchedNew.cognitionId };
    }
    const candidates = this.dependencies.relationCandidates.relationCandidates({
      statement: admitted.interpretation.statement,
      type: admitted.interpretation.proposedType,
      scopeProjectId,
      scopeAgentRegistrationId: admitted.scopeAgentRegistrationId,
      scopeMatch: 'EXACT',
      limit: COGNITION_RELATION_CANDIDATE_LIMIT,
    });
    for (const candidate of candidates) {
      const verified = this.verifiedCandidateHead(
        candidate.revisionId,
        admitted.interpretation.proposedType,
        scopeProjectId,
        admitted.scopeAgentRegistrationId,
        admitted.interpretation.temporalValidity,
        true,
      );
      if (verified === null) {
        continue;
      }
      if (digestOfStatement(verified.head.statement) !== statementDigest) {
        continue;
      }
      const decision = this.planReinforcement(
        verified.head,
        verified.basisRefs,
        input,
        identity,
        existing,
      );
      batch.byIdentity.set(identity, verified.head.cognitionId);
      return decision;
    }
    // F1-07: the model's relation judgment against a request candidate. The
    // owner verifies it against the canonical head; an unverifiable claim is
    // dropped and the candidate evaluates as a plain new cognition.
    const claim =
      admitted.interpretation.relationKind !== null &&
      admitted.interpretation.relationRevisionId !== null
        ? {
            kind: admitted.interpretation.relationKind,
            revisionId: admitted.interpretation.relationRevisionId,
          }
        : null;
    let claimRelation: {
      readonly kind: 'NARROWS' | 'CONTRADICTS';
      readonly relatedRevisionId: string;
    } | null = null;
    if (claim !== null) {
      const verified = this.verifiedCandidateHead(
        claim.revisionId,
        admitted.interpretation.proposedType,
        scopeProjectId,
        null,
        admitted.interpretation.temporalValidity,
        false,
      );
      if (verified !== null) {
        if (
          claim.kind === 'SAME' &&
          verified.head.scopeAgentRegistrationId === admitted.scopeAgentRegistrationId
        ) {
          // A model-judged duplicate converges to a reinforcement even when
          // the canonical statement digests differ.
          const decision = this.planReinforcement(
            verified.head,
            verified.basisRefs,
            input,
            identity,
            existing,
          );
          batch.byIdentity.set(identity, verified.head.cognitionId);
          return decision;
        }
        if (
          claim.kind === 'NARROWS' &&
          verified.head.scopeAgentRegistrationId === null &&
          admitted.scopeAgentRegistrationId !== null
        ) {
          claimRelation = { kind: 'NARROWS', relatedRevisionId: verified.head.revisionId };
        }
        if (
          claim.kind === 'CONTRADICTS' &&
          admitted.interpretation.proposedType === 'WorldClaim' &&
          verified.head.scopeAgentRegistrationId === admitted.scopeAgentRegistrationId
        ) {
          claimRelation = { kind: 'CONTRADICTS', relatedRevisionId: verified.head.revisionId };
        }
      }
    }
    const basisRefs = new Map<string, CognitionTargetSpanRef>();
    for (const spanId of admitted.citedSpanIds) {
      const ref = input.refsById.get(spanId);
      if (ref === undefined) {
        throw new CognitionStateCorrupt();
      }
      basisRefs.set(ref.evidenceSpanId, ref);
    }
    const decision: ProposalDecisionNew = {
      outcome: 'COMMITTED_NEW',
      cognitionId: randomUUID(),
      revisionId: randomUUID(),
      existingProposal: existing,
      admitted,
      scopeProjectId,
      assertion: input.assertion,
      basisRefs,
      citedRevisionIds: new Set(admitted.citedRevisionIds),
      relation: claimRelation,
    };
    batch.byIdentity.set(identity, decision.cognitionId);
    batch.byDigest.set(digestKey, decision);
    return decision;
  }

  /**
   * The owner re-judge of one candidate ref (FTS or model claim): current
   * head of an ACTIVE cognition, not deleted, type and Project exact, basis
   * resolvable and not behind a deletion barrier. With `scopeAgentExact` the
   * Agent scope must match in both directions (the dedupe close); the claim
   * path passes no Agent so each relation kind applies its own scope rule.
   * Returns the head with its resolved basis refs.
   */
  private verifiedCandidateHead(
    revisionId: string,
    type: CognitionType,
    scopeProjectId: string,
    scopeAgentRegistrationId: string | null,
    temporalValidity: TemporalValidity,
    scopeAgentExact: boolean,
  ): {
    readonly head: CognitionRevisionHeadRecord;
    readonly basisRefs: readonly CognitionTargetSpanRef[];
  } | null {
    const head = this.dependencies.repository.getRevisionHead(revisionId);
    if (
      head === null ||
      !head.isCurrentHead ||
      head.lifecycle !== 'ACTIVE' ||
      head.deleted ||
      head.type !== type ||
      head.scopeProjectId !== scopeProjectId ||
      !temporalValidityEquals(head.temporalValidity, temporalValidity)
    ) {
      return null;
    }
    if (scopeAgentExact && head.scopeAgentRegistrationId !== scopeAgentRegistrationId) {
      return null;
    }
    if (
      scopeAgentRegistrationId !== null &&
      head.scopeAgentRegistrationId !== scopeAgentRegistrationId
    ) {
      return null;
    }
    const basis = this.dependencies.repository.listRevisionBasisRefs(head.revisionId);
    const refs = this.resolveRefSources(scopeProjectId, basis);
    if (refs.length !== basis.length || this.deletionBarrierTripped(refs, 0)) {
      return null;
    }
    return { head, basisRefs: refs };
  }

  /** One immutable successor plan onto a verified head (merged BASIS union). */
  private planReinforcement(
    head: CognitionRevisionHeadRecord,
    headBasisRefs: readonly CognitionTargetSpanRef[],
    input: {
      readonly admitted: AdmittedInterpretation;
      readonly scopeProjectId: string;
      readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
      readonly refsById: ReadonlyMap<string, CognitionTargetSpanRef>;
    },
    identity: string,
    existing: CognitionProposalRecord | null,
  ): ProposalDecisionReinforced {
    const merged = new Map<string, CognitionTargetSpanRef>();
    for (const ref of headBasisRefs) {
      merged.set(ref.evidenceSpanId, ref);
    }
    for (const spanId of input.admitted.citedSpanIds) {
      const ref = input.refsById.get(spanId);
      if (ref === undefined) {
        throw new CognitionStateCorrupt();
      }
      merged.set(ref.evidenceSpanId, ref);
    }
    return {
      outcome: 'REINFORCED',
      cognitionId: head.cognitionId,
      successorRevisionId: randomUUID(),
      identity,
      existingProposal: existing,
      admitted: input.admitted,
      scopeProjectId: input.scopeProjectId,
      head,
      mergedBasisRefs: [...merged.values()],
      inputAssertion: input.assertion,
    };
  }

  /**
   * Applies one decision inside the caller's transaction: the canonical
   * revision truth, the COMMITTED proposal and the content-free lexical
   * receipt commit together; the head moves by CAS only. Returns the applied
   * revision id (null for a NO_CHANGE convergence).
   */
  private applyProposalDecision(
    operation: CognitionOperationRecord,
    decision: ProposalDecision,
    nowMs: number,
    rebaseBudget: { spent: number; max: number },
  ): string | null {
    if (decision.outcome === 'NO_CHANGE') {
      return null;
    }
    if (decision.outcome === 'REINFORCED') {
      return this.applyReinforcementDecision(operation, decision, nowMs, rebaseBudget);
    }
    const basisRefs = [...decision.basisRefs.values()];
    const identity = cognitionProposalIdentity({
      sourceRevisionIds: [...decision.citedRevisionIds],
      evidenceSpanIds: basisRefs.map((ref) => ref.evidenceSpanId),
      statement: decision.admitted.interpretation.statement,
      type: decision.admitted.interpretation.proposedType,
      effectiveScope: decision.admitted.effectiveScope,
      scopeProjectId: decision.scopeProjectId,
      scopeAgentRegistrationId: decision.admitted.scopeAgentRegistrationId,
      temporalValidity: decision.admitted.interpretation.temporalValidity,
    });
    this.dependencies.repository.insertCognitionWithFirstRevision({
      cognitionId: decision.cognitionId,
      revisionId: decision.revisionId,
      statement: decision.admitted.interpretation.statement,
      type: decision.admitted.interpretation.proposedType,
      effectiveScope: decision.admitted.effectiveScope,
      scopeProjectId: decision.scopeProjectId,
      scopeAgentRegistrationId: decision.admitted.scopeAgentRegistrationId,
      allowedInfluence: [...decision.admitted.influence],
      temporalValidity: decision.admitted.interpretation.temporalValidity,
      uncertainty: decision.admitted.interpretation.uncertainty,
      assertion: decision.assertion,
      createdByOperationId: operation.operationId,
      scopeAuthorization: decision.admitted.effectiveScope === 'USER_GLOBAL'
        ? (decision.admitted.scopeAuthorization ?? null)
        : null,
      basisSpanRefs: basisRefs.map((ref, ordinal) => ({ ...ref, ordinal })),
      createdAtMs: nowMs,
    });
    this.insertCommittedProposalRow(identity, decision.existingProposal, decision.admitted, decision.scopeProjectId, operation.operationId, decision.cognitionId, nowMs);
    // F1-07: a verified scoped variant or obvious WorldClaim contradiction
    // lands as a relation row alongside the new cognition — never a merge.
    if (decision.relation !== null) {
      this.dependencies.repository.insertSemanticRelation({
        relationId: randomUUID(),
        revisionId: decision.revisionId,
        relatedRevisionId: decision.relation.relatedRevisionId,
        relation: decision.relation.kind,
        createdByOperationId: operation.operationId,
        createdAtMs: nowMs,
      });
    }
    this.dependencies.lexicalReceipts.recordProjectionWork({
      revisionId: decision.revisionId,
      cognitionId: decision.cognitionId,
      supersedesRevisionId: null,
      createdAtMs: nowMs,
    });
    return decision.revisionId;
  }

  /**
   * Applies a reinforcement with the F1-07 semantic rebase (design §13.4):
   * when the head moved underneath this transaction (a window batch mate
   * reinforced the same cognition), the successor is re-planned onto the
   * moved head — re-reading it, re-checking that the statement still
   * converges and re-verifying the basis — at most
   * `cognition.semantic_rebase.max` times per operation; exhaustion (or a
   * head that no longer converges) lands the operation in the explicit
   * conflict state instead of a last-write-wins.
   */
  private applyReinforcementDecision(
    operation: CognitionOperationRecord,
    decision: ProposalDecisionReinforced,
    nowMs: number,
    rebaseBudget: { spent: number; max: number },
  ): string {
    const expectedStatementDigest = digestOfStatement(decision.head.statement);
    let head = decision.head;
    let mergedBasisRefs = decision.mergedBasisRefs;
    let successorRevisionId = decision.successorRevisionId;
    for (;;) {
      const current = this.dependencies.repository.getCurrentHead(decision.cognitionId);
      if (current !== null && current.revisionId === head.revisionId) {
        this.dependencies.repository.insertRevisionSuccessor({
          revisionId: successorRevisionId,
          cognitionId: head.cognitionId,
          revisionNo: head.revisionNo + 1,
          statement: head.statement,
          type: head.type,
          effectiveScope: head.effectiveScope,
          scopeProjectId: head.scopeProjectId,
          scopeAgentRegistrationId: head.scopeAgentRegistrationId,
          scopeAuthorization: head.scopeAuthorization,
          allowedInfluence: head.allowedInfluence,
          temporalValidity: head.temporalValidity,
          uncertainty: head.uncertainty,
          // An explicit confirmation upgrades an auto-derived head to a
          // confirmation revision on the same cognition; anything else keeps
          // the head's own assertion.
          assertion:
            decision.inputAssertion === 'USER_CONFIRMED' && head.assertion === 'AUTO_DERIVED'
              ? 'USER_CONFIRMED'
              : head.assertion,
          createdByOperationId: operation.operationId,
          parentRevisionId: head.revisionId,
          basisSpanRefs: mergedBasisRefs.map((ref, ordinal) => ({ ...ref, ordinal })),
          createdAtMs: nowMs,
        });
        if (
          !this.dependencies.repository.compareAndSwapHead(
            decision.cognitionId,
            head.revisionId,
            successorRevisionId,
          )
        ) {
          // Unreachable inside one transaction (the probe above read the same
          // head); kept as the honest guard against a moved head.
          throw new CognitionHeadConflict();
        }
        this.insertCommittedProposalRow(decision.identity, decision.existingProposal, decision.admitted, decision.scopeProjectId, operation.operationId, decision.cognitionId, nowMs);
        this.dependencies.lexicalReceipts.recordProjectionWork({
          revisionId: successorRevisionId,
          cognitionId: decision.cognitionId,
          supersedesRevisionId: head.revisionId,
          createdAtMs: nowMs,
        });
        return successorRevisionId;
      }
      // The head moved: rebase semantically or conflict out.
      if (rebaseBudget.spent >= rebaseBudget.max) {
        throw new CognitionHeadConflict();
      }
      rebaseBudget.spent += 1;
      if (
        current === null ||
        current.lifecycle !== 'ACTIVE' ||
        current.deleted ||
        digestOfStatement(current.statement) !== expectedStatementDigest ||
        !temporalValidityEquals(
          current.temporalValidity,
          decision.admitted.interpretation.temporalValidity,
        )
      ) {
        throw new CognitionHeadConflict();
      }
      const currentBasis = this.dependencies.repository.listRevisionBasisRefs(
        current.revisionId,
      );
      const currentRefs = this.resolveRefSources(decision.scopeProjectId, currentBasis);
      if (
        currentRefs.length !== currentBasis.length ||
        this.deletionBarrierTripped(currentRefs, 0)
      ) {
        throw new CognitionHeadConflict();
      }
      const merged = new Map<string, CognitionTargetSpanRef>();
      for (const ref of currentRefs) {
        merged.set(ref.evidenceSpanId, ref);
      }
      for (const spanId of decision.admitted.citedSpanIds) {
        const ref = merged.get(spanId);
        if (ref === undefined) {
          const source = decision.mergedBasisRefs.find(
            (candidate) => candidate.evidenceSpanId === spanId,
          );
          if (source === undefined) {
            throw new CognitionStateCorrupt();
          }
          merged.set(spanId, source);
        }
      }
      head = current;
      mergedBasisRefs = [...merged.values()];
      successorRevisionId = randomUUID();
    }
  }

  /** The COMMITTED proposal row: a fresh identity inserts; a DEFERRED-held identity converges. */
  private insertCommittedProposalRow(
    identity: string,
    existing: CognitionProposalRecord | null,
    admitted: AdmittedInterpretation,
    scopeProjectId: string,
    operationId: string,
    cognitionId: string,
    nowMs: number,
  ): void {
    if (existing !== null) {
      // The identity is durably owned already; converge it to the commit.
      this.dependencies.repository.commitExistingProposal(existing.proposalId, cognitionId);
      return;
    }
    this.dependencies.repository.insertProposal({
      proposalId: randomUUID(),
      proposalIdentity: identity,
      operationId,
      canonicalStatement: admitted.interpretation.statement,
      statementDigest: identity,
      type: admitted.interpretation.proposedType,
      effectiveScope: admitted.effectiveScope,
      scopeProjectId,
      scopeAgentRegistrationId: admitted.scopeAgentRegistrationId,
      effectiveAllowedInfluence: [...admitted.influence],
      temporalValidity: admitted.interpretation.temporalValidity,
      disposition: 'COMMITTED',
      cognitionId,
      createdAtMs: nowMs,
    });
  }


  /**
   * EXPLICIT segments: the handled target is recorded per durable subject as
   * a non-contiguous segment. The AUTOMATIC cursor never moves here, and the
   * later automatic window converges through the same proposal identity.
   */
  private recordExplicitSegments(
    refs: readonly CognitionTargetSpanRef[],
    operationId: string,
    nowMs: number,
  ): void {
    interface Group {
      readonly ref: DistillationSubjectRef;
      readonly spans: string[];
      readonly revisions: Set<string>;
      readonly seqs: number[];
    }
    const groups = new Map<string, Group>();
    for (const ref of refs) {
      const context = this.dependencies.sourceEvidence.distillationSubjectForRevision(
        ref.sourceRevisionId,
      );
      if (context === null) {
        continue;
      }
      const subjectRef: DistillationSubjectRef =
        context.sourceKind === 'AGENT_CONVERSATION'
          ? {
              kind: 'CONVERSATION_STREAM',
              agentRegistrationId: context.agentRegistrationId,
              connectorInstallationId: context.connectorInstallationId,
              nativeSessionId: context.nativeSessionId,
              projectId: context.projectId,
            }
          : {
              kind: 'FILE_DISTILLATION',
              sourceRevisionId: ref.sourceRevisionId,
              projectId: context.projectId,
            };
      const key = distillationSubjectKey(subjectRef);
      const group = groups.get(key) ?? {
        ref: subjectRef,
        spans: [],
        revisions: new Set<string>(),
        seqs: [],
      };
      group.spans.push(ref.evidenceSpanId);
      group.revisions.add(ref.sourceRevisionId);
      group.seqs.push(context.acceptanceSeq);
      groups.set(key, group);
    }
    for (const [subjectKey, group] of groups) {
      this.ensureSubject(group.ref);
      this.repository.insertCoverageSegment({
        segmentId: randomUUID(),
        subjectKey,
        channel: 'EXPLICIT',
        kind: 'COVERED',
        startSeq: Math.min(...group.seqs),
        endSeq: Math.max(...group.seqs),
        sourceRevisionRefs: [...group.revisions],
        evidenceSpanRefs: group.spans,
        overlapRevisionRefs: null,
        windowStatus: 'EXPLICIT_TARGET',
        windowResult: null,
        operationId,
        createdAtMs: nowMs,
      });
    }
  }

  // ---- F1-06: window planning helpers ----

  /** The canonical full-body unit of one stream revision. */
  private canonicalUnitOf(revision: {
    readonly sourceRevisionId: string;
    readonly sourceId: string;
    readonly acceptanceSeq: number;
    readonly revisionKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED' | 'MANUAL_FILE_IMPORTED';
    readonly spans: readonly EvidenceSpanView[];
  }): CoverageUnitFacts {
    const canonical = revision.spans
      .filter((span) => span.startUtf8Byte === 0)
      .sort((left, right) => right.endUtf8Byte - left.endUtf8Byte)[0];
    if (canonical === undefined) {
      throw new CognitionStateCorrupt();
    }
    return {
      spanId: canonical.evidenceSpanId,
      sourceRevisionId: revision.sourceRevisionId,
      sourceId: revision.sourceId,
      sequence: revision.acceptanceSeq,
      role: revision.revisionKind === 'USER_PROMPT_SUBMITTED' ? 'USER' : 'AGENT_GENERATED',
      estimatedTokens: estimateSpanTokens(Buffer.byteLength(canonical.quote, 'utf8')),
    };
  }

  /** Paragraph units of one oversized revision (existing span boundaries only). */
  private paragraphUnitsOf(unit: CoverageUnitFacts): readonly CoverageUnitFacts[] {
    return this.dependencies.sourceEvidence
      .ensureParagraphSpans(unit.sourceRevisionId)
      .map((span) => ({
        spanId: span.evidenceSpanId,
        sourceRevisionId: unit.sourceRevisionId,
        sourceId: unit.sourceId,
        sequence: unit.sequence,
        role: unit.role,
        estimatedTokens: estimateSpanTokens(Buffer.byteLength(span.quote, 'utf8')),
      }));
  }

  /** A file's chunk units: paragraph spans in order, or the whole small file. */
  private fileUnitsOf(file: FileDistillationWindow): readonly CoverageUnitFacts[] {
    const paragraphs = file.spans.filter(
      (span) => !(span.startUtf8Byte === 0 && span.endUtf8Byte === file.canonicalByteLength),
    );
    const units = paragraphs.length > 0 ? paragraphs : file.spans.slice(0, 1);
    return units.map((span, index) => ({
      spanId: span.evidenceSpanId,
      sourceRevisionId: file.sourceRevisionId,
      sourceId: file.sourceId,
      sequence: index + 1,
      role: 'DOCUMENT' as const,
      estimatedTokens: estimateSpanTokens(Buffer.byteLength(span.quote, 'utf8')),
    }));
  }

  /** The context-only overlap: the previous window's last complete turn. */
  private overlapRefsFor(state: DistillationStateRecord): readonly CognitionTargetSpanRef[] {
    if (state.lastCoveredTurnSourceId === null) {
      return [];
    }
    const overlapTokens = this.dependencies.distillation.effectiveOverlapTokens() ?? 0;
    if (overlapTokens === 0) {
      return [];
    }
    const bundle = this.dependencies.sourceEvidence.read({
      mode: 'AFTER_COVERAGE',
      projectId: state.projectId,
      purpose: 'AUTOMATIC_COVERAGE',
      sourceId: state.lastCoveredTurnSourceId,
      afterRevisionSeq: 0,
      limit: DISTILLATION_WINDOW_MAX_SPANS,
    });
    const byRevision = new Map<string, EvidenceSpanView[]>();
    for (const span of bundle.spans) {
      const list = byRevision.get(span.sourceRevisionId) ?? [];
      list.push(span);
      byRevision.set(span.sourceRevisionId, list);
    }
    const units = [...byRevision.entries()]
      .sort((left, right) => (left[1][0]?.revisionSeq ?? 0) - (right[1][0]?.revisionSeq ?? 0))
      .map(([sourceRevisionId, spans]) => {
        const canonical = spans
          .filter((span) => span.startUtf8Byte === 0)
          .sort((left, right) => right.endUtf8Byte - left.endUtf8Byte)[0];
        if (canonical === undefined) {
          throw new CognitionStateCorrupt();
        }
        return {
          spanId: canonical.evidenceSpanId,
          sourceRevisionId,
          sourceId: canonical.sourceId,
          sequence: canonical.revisionSeq,
          role: canonical.role === 'USER' ? ('USER' as const) : ('AGENT_GENERATED' as const),
          estimatedTokens: estimateSpanTokens(Buffer.byteLength(canonical.quote, 'utf8')),
        };
      });
    return packOverlapUnits(units, overlapTokens).map((unit) => this.refOfUnit(unit));
  }

  private refOfUnit(unit: CoverageUnitFacts): CognitionTargetSpanRef {
    return {
      evidenceSpanId: unit.spanId,
      sourceRevisionId: unit.sourceRevisionId,
      sourceId: unit.sourceId,
    };
  }

  /** Records the stream's open tail once (a prompt without its Stop). */
  private recordOpenTailIfPresent(
    state: DistillationStateRecord,
    window: ConversationStreamWindow,
    operationId: string,
  ): void {
    const latest = window.latestRevision;
    if (
      latest === null ||
      latest.kind !== 'USER_PROMPT_SUBMITTED' ||
      state.openTailRevisionId === latest.sourceRevisionId
    ) {
      return;
    }
    const tailTurn = window.turns.find(
      (turn) =>
        !turn.complete &&
        turn.revisions.some((revision) => revision.sourceRevisionId === latest.sourceRevisionId),
    );
    this.repository.insertCoverageSegment({
      segmentId: randomUUID(),
      subjectKey: state.subjectKey,
      channel: 'AUTOMATIC',
      kind: 'OPEN_TAIL',
      startSeq: latest.acceptanceSeq,
      endSeq: latest.acceptanceSeq,
      sourceRevisionRefs: [latest.sourceRevisionId],
      evidenceSpanRefs:
        tailTurn?.revisions
          .find((revision) => revision.sourceRevisionId === latest.sourceRevisionId)
          ?.spans.map((span) => span.evidenceSpanId) ?? [],
      overlapRevisionRefs: null,
      windowStatus: 'OPEN_TAIL',
      windowResult: null,
      operationId,
      createdAtMs: Date.now(),
    });
    this.repository.updateDistillationState(
      state.subjectKey,
      { openTailRevisionId: latest.sourceRevisionId },
      Date.now(),
    );
  }

  /**
   * A bounded-retry-exhausted automatic window becomes a HOLE (design §11:
   * model/structural failure forms a HOLE or WAITING and never advances the
   * contiguous cursor). Unplanned work has no window, so nothing is recorded.
   */
  private recordModelFailureHole(operation: CognitionOperationRecord): void {
    if (
      operation.triggerKind !== 'AUTOMATIC_WINDOW' ||
      operation.subjectKey === null ||
      operation.windowPlan === null ||
      operation.targetSpanRefs.length === 0
    ) {
      return;
    }
    if (
      this.repository.hasCoverageSegment(
        operation.subjectKey,
        'HOLE',
        'MODEL_FAILED',
        operation.windowPlan.startSeq,
      )
    ) {
      return;
    }
    this.repository.insertCoverageSegment({
      segmentId: randomUUID(),
      subjectKey: operation.subjectKey,
      channel: 'AUTOMATIC',
      kind: 'HOLE',
      startSeq: operation.windowPlan.startSeq,
      endSeq: operation.windowPlan.endSeq,
      sourceRevisionRefs: [...new Set(operation.targetSpanRefs.map((ref) => ref.sourceRevisionId))],
      evidenceSpanRefs: operation.targetSpanRefs.map((ref) => ref.evidenceSpanId),
      overlapRevisionRefs: null,
      windowStatus: 'MODEL_FAILED',
      windowResult: null,
      operationId: operation.operationId,
      createdAtMs: Date.now(),
    });
  }

  /** A permanent structural hole (an unsplittable oversized unit), recorded once. */
  private recordStructuralHole(
    state: DistillationStateRecord,
    unit: CoverageUnitFacts,
    operationId: string,
  ): void {
    if (
      this.repository.hasCoverageSegment(
        state.subjectKey,
        'HOLE',
        'CHUNK_EXCEEDS_BUDGET',
        unit.sequence,
      )
    ) {
      return;
    }
    this.repository.insertCoverageSegment({
      segmentId: randomUUID(),
      subjectKey: state.subjectKey,
      channel: 'AUTOMATIC',
      kind: 'HOLE',
      startSeq: unit.sequence,
      endSeq: unit.sequence,
      sourceRevisionRefs: [unit.sourceRevisionId],
      evidenceSpanRefs: [unit.spanId],
      overlapRevisionRefs: null,
      windowStatus: 'CHUNK_EXCEEDS_BUDGET',
      windowResult: null,
      operationId,
      createdAtMs: Date.now(),
    });
  }

  /** The tail is cleared once the contiguous cursor covers its prompt revision. */
  private clearedOpenTail(
    state: DistillationStateRecord,
    coveredThroughSeq: number,
  ): string | null | undefined {
    if (state.openTailRevisionId === null) {
      return undefined;
    }
    const context = this.dependencies.sourceEvidence.distillationSubjectForRevision(
      state.openTailRevisionId,
    );
    if (context !== null && context.acceptanceSeq <= coveredThroughSeq) {
      return null;
    }
    return undefined;
  }

  /** Whether uncovered content remains after this window (the chained wake). */
  private moreCoverageRemain(state: DistillationStateRecord, plan: WindowPlanFacts): boolean {
    if (state.subjectKind === 'FILE_DISTILLATION') {
      if (state.sourceRevisionId === null) {
        throw new CognitionStateCorrupt();
      }
      const file = this.dependencies.sourceEvidence.readFileDistillationWindow({
        projectId: state.projectId,
        sourceRevisionId: state.sourceRevisionId,
      });
      return file !== null && plan.coveredThroughSeq < this.fileUnitsOf(file).length;
    }
    if (
      state.agentRegistrationId === null ||
      state.connectorInstallationId === null ||
      state.nativeSessionId === null
    ) {
      throw new CognitionStateCorrupt();
    }
    const window = this.dependencies.sourceEvidence.readConversationStreamWindow({
      projectId: state.projectId,
      agentRegistrationId: state.agentRegistrationId,
      connectorInstallationId: state.connectorInstallationId,
      nativeSessionId: state.nativeSessionId,
      afterAcceptanceSeq: plan.coveredThroughSeq,
      limit: 1,
    });
    return (
      window.latestRevision !== null &&
      window.latestRevision.acceptanceSeq > plan.coveredThroughSeq
    );
  }

  /** Stale lexical index: bounded retry in place; never a model re-call. */
  private deferForStaleLexicalIndex(
    operation: CognitionOperationRecord,
    claimToken: string,
  ): void {
    const attempts = operation.retryCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.terminate(operation, claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'COGNITION_LEXICAL_INDEX_STALE',
      });
      this.dependencies.onTerminalFailure?.({
        operationId: operation.operationId,
        errorCode: 'COGNITION_LEXICAL_INDEX_STALE',
        attempts,
      });
      return;
    }
    this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
      state: 'applying',
      nextRunAtMs:
        Date.now() + this.dependencies.retryPolicy.delayMs(attempts, operation.operationId),
      retryCount: attempts,
      lastErrorCode: 'COGNITION_LEXICAL_INDEX_STALE',
      releaseClaim: true,
    });
  }

  // ---- shared helpers ----

  /** A USER_GLOBAL head keeps its provenance Project but is visible to every Project. */
  private headVisibleInProject(
    head: CognitionRevisionHeadRecord,
    projectId: string,
  ): boolean {
    return (
      !this.dependencies.repository.isSourceChangeSuspended(head.cognitionId) &&
      (head.effectiveScope === 'USER_GLOBAL' || head.scopeProjectId === projectId)
    );
  }

  /**
   * The F1-07 request-time recall (design §9.3, plan §11 F1-07): the bounded,
   * scope-compatible current heads the model may judge relations against. The
   * FTS returns bounded refs only; every candidate is re-judged against the
   * owner truth (current head, ACTIVE, not deleted, basis not behind a
   * deletion barrier, scope compatibility) before it enters the request.
   */
  private recallRequestCandidates(
    command: CognitionCommandRecord | null,
    operation: CognitionOperationRecord,
    bundle: EvidenceBundle,
    projectId: string,
  ): CognitionModelCandidateRevision[] {
    const agentRegistrationId =
      command === null
        ? this.subjectOf(operation).agentRegistrationId
        : command.agentRegistrationId;
    const targetSpanIds = new Set(operation.targetSpanRefs.map((ref) => ref.evidenceSpanId));
    const seen = new Set<string>();
    const candidates: CognitionModelCandidateRevision[] = [];
    for (const span of bundle.spans) {
      if (!targetSpanIds.has(span.evidenceSpanId)) {
        continue;
      }
      if (candidates.length >= COGNITION_RELATION_CANDIDATE_LIMIT) {
        break;
      }
      const recalled = this.dependencies.relationCandidates.relationCandidates({
        statement: span.quote,
        type: null,
        scopeProjectId: projectId,
        scopeAgentRegistrationId: agentRegistrationId,
        scopeMatch: 'COMPATIBLE',
        limit: COGNITION_RELATION_CANDIDATE_LIMIT,
      });
      for (const candidate of recalled) {
        if (seen.has(candidate.revisionId)) {
          continue;
        }
        seen.add(candidate.revisionId);
        if (candidates.length >= COGNITION_RELATION_CANDIDATE_LIMIT) {
          break;
        }
        // The owner re-judge: an FTS row is only ever a bounded ref.
        const projection = this.readLexicalProjection(candidate.revisionId);
        if (
          projection === null ||
          (projection.effectiveScope !== 'USER_GLOBAL' && projection.scopeProjectId !== projectId)
        ) {
          continue;
        }
        if (
          agentRegistrationId === null
            ? projection.scopeAgentRegistrationId !== null
            : projection.scopeAgentRegistrationId !== null &&
              projection.scopeAgentRegistrationId !== agentRegistrationId
        ) {
          continue;
        }
        candidates.push({
          revisionId: candidate.revisionId,
          statement: projection.statement,
          temporalValidity: projection.temporalValidity,
        });
      }
    }
    return candidates;
  }

  /** Stale lexical index before the model call: bounded retry, no burned round. */
  private deferInterpretForStaleLexicalIndex(
    operation: CognitionOperationRecord,
    claimToken: string,
  ): void {
    const attempts = operation.retryCount + 1;
    if (attempts >= this.dependencies.retryPolicy.maxAttempts) {
      this.terminate(operation, claimToken, {
        state: 'failed',
        finalResult: 'FAILED',
        detailCode: 'COGNITION_LEXICAL_INDEX_STALE',
      });
      this.dependencies.onTerminalFailure?.({
        operationId: operation.operationId,
        errorCode: 'COGNITION_LEXICAL_INDEX_STALE',
        attempts,
      });
      return;
    }
    this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
      state: 'retry_pending',
      retryCount: attempts,
      nextRunAtMs:
        Date.now() + this.dependencies.retryPolicy.delayMs(attempts, operation.operationId),
      lastErrorCode: 'COGNITION_LEXICAL_INDEX_STALE',
      releaseClaim: true,
    });
  }

  /**
   * Every model port is an untrusted producer, including a future local or
   * vendor-specific implementation that bypasses the OpenAI adapter. Validate
   * the complete portable contract at the Cognition owner before recording a
   * model call or any `cg_*` fact; the adapter's earlier validation is a
   * latency optimisation, never the authority boundary.
   */
  private validateModelBatch(
    rawBatch: unknown,
    request: CognitionModelRequest,
    attemptsUsed: number,
  ): CognitionInterpretationBatch {
    const parsed = CognitionInterpretationBatchSchema.safeParse(rawBatch);
    if (!parsed.success) {
      throw new CognitionModelPermanentFailure(
        'MODEL_OUTPUT_INVALID',
        'the model port returned an invalid interpretation batch',
        null,
        attemptsUsed,
      );
    }
    const spanWindow = new Set(request.spans.map((span) => span.spanId));
    const revisionWindow = new Set([
      ...request.spans.map((span) => span.sourceRevisionId),
      ...request.candidateRevisions.map((candidate) => candidate.revisionId),
    ]);
    const candidateWindow = new Set(
      request.candidateRevisions.map((candidate) => candidate.revisionId),
    );
    const typeWindow = new Set(request.allowedTypes);
    for (const interpretation of parsed.data.interpretations) {
      if (
        !typeWindow.has(interpretation.type) ||
        interpretation.targetSpanIds.some((spanId) => !spanWindow.has(spanId)) ||
        interpretation.sourceRevisionIds.some((revisionId) => !revisionWindow.has(revisionId)) ||
        (interpretation.relation !== null && !candidateWindow.has(interpretation.relation.revisionId))
      ) {
        throw new CognitionModelPermanentFailure(
          'MODEL_OUTPUT_INVALID',
          'the model port referenced a value outside its authorized request window',
          null,
          attemptsUsed,
        );
      }
    }
    return parsed.data;
  }

  private buildModelRequest(
    command: CognitionCommandRecord | null,
    operation: CognitionOperationRecord,
    bundle: EvidenceBundle,
    round: number,
    candidates: readonly CognitionModelCandidateRevision[],
  ): CognitionModelRequest {
    const allowedTypes = [
      ...new Set(
        bundle.spans.flatMap((span) => [...SOURCE_ROLE_ALLOWED_TYPES[span.role]]),
      ),
    ];
    return {
      requestId: `${operation.operationId}:${round}`,
      referenceTimeMs: operation.createdAtMs,
      triggerKind: operation.triggerKind === 'AUTOMATIC_WINDOW' ? 'AUTOMATIC_WINDOW' : 'EXPLICIT_COMMAND',
      spans: bundle.spans.map((span) => {
        const role = this.modelRoleFor(span.role);
        if (role === null) {
          // Resolution already rejects these spans; reaching this is corrupt.
          throw new CognitionStateCorrupt();
        }
        const evidenceTime = CognitionModelEvidenceTimeSchema.safeParse({
          occurredAtMs: span.occurredAtMs,
          capturedAtMs: span.capturedAtMs,
          receivedAtMs: span.receivedAtMs,
        });
        if (!evidenceTime.success) {
          throw new CognitionStateCorrupt();
        }
        return {
          spanId: span.evidenceSpanId,
          sourceRevisionId: span.sourceRevisionId,
          role,
          evidenceTime: evidenceTime.data,
          bodyText: span.quote,
        };
      }),
      candidateRevisions: [...candidates],
      allowedTypes,
      allowedInfluenceCaps: TYPE_ALLOWED_INFLUENCE,
      explicitCommand:
        command === null
          ? undefined
          : {
              operation: command.kind as 'REMEMBER' | 'DISTILL',
              commandText: command.commandText,
            },
    };
  }

  /** The durable subject of an automatic trigger (corrupt for explicit work). */
  private subjectOf(operation: CognitionOperationRecord): DistillationStateRecord {
    if (operation.subjectKey === null) {
      throw new CognitionStateCorrupt();
    }
    const state = this.dependencies.repository.getDistillationState(operation.subjectKey);
    if (state === null) {
      throw new CognitionStateCorrupt();
    }
    return state;
  }

  private modelRoleFor(role: keyof typeof SOURCE_ROLE_ALLOWED_TYPES): CognitionModelSpanRole | null {
    return role === 'VERIFIED_OBSERVATION' ? null : role;
  }

  /** Unconditional: any barrier newer than the trigger observation trips. */
  private deletionBarrierTripped(
    refs: readonly CognitionTargetSpanRef[],
    observedDeletionGeneration: number,
  ): boolean {
    for (const sourceId of new Set(refs.map((ref) => ref.sourceId))) {
      const target = this.dependencies.sourceEvidence.findSourceDeletionTarget(sourceId);
      if (target === null) {
        // The source no longer resolves at all: fail closed.
        return true;
      }
      const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
        'source',
        sourceDeletionBarrierKey(target),
      );
      if (barrier !== null && barrier.generation > observedDeletionGeneration) {
        return true;
      }
    }
    return false;
  }

  private requireCommand(operationId: string): CognitionCommandRecord {
    const command = this.dependencies.repository.findCommandByOperationId(operationId);
    if (command === null) {
      throw new CognitionStateCorrupt();
    }
    return command;
  }

  /** Terminal transition + command finalization in the caller's transaction. */
  private transitionTerminalLocked(
    operation: CognitionOperationRecord,
    claimToken: string,
    commandId: string | null,
    finalization: TerminalFinalization,
  ): void {
    const now = Date.now();
    this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
      state: finalization.state,
      failureCode: finalization.state === 'failed' ? finalization.detailCode : null,
      resultRevisionId: finalization.resultRevisionId ?? null,
      terminalAtMs: now,
      nextRunAtMs: null,
      waitingDeadlineMs: null,
      releaseClaim: true,
    });
    // Automatic coverage work has no explicit command to finalize.
    if (commandId !== null) {
      this.dependencies.repository.finalizeCommand(commandId, {
        finalResult: finalization.finalResult,
        finalCognitionId: finalization.cognitionId ?? null,
        finalDetailCode: finalization.detailCode,
        finalizedAtMs: now,
      });
    }
  }

  private terminate(
    operation: CognitionOperationRecord,
    claimToken: string,
    finalization: TerminalFinalization,
  ): void {
    this.dependencies.repository.transact(() => {
      if (finalization.state === 'failed') {
        // A model/structural failure of a planned window becomes a HOLE; the
        // contiguous cursor never advances past it.
        this.recordModelFailureHole(operation);
      }
      const command = this.dependencies.repository.findCommandByOperationId(
        operation.operationId,
      );
      this.transitionTerminalLocked(
        operation,
        claimToken,
        command?.commandId ?? null,
        finalization,
      );
    });
  }
}

/**
 * Separate lifecycle receipt for the durable suspended state. It is a thin
 * Cognition-owned adapter, not a second state owner: all facts stay in the
 * Cognition repository and the following `Cognition` participant performs
 * the successor/retraction transaction.
 */
export class CognitionSourceChangeSuspender implements LifecycleParticipant {
  readonly participantId = 'cognition-source-change-suspender';

  constructor(private readonly cognition: Cognition) {}

  supports(operation: LifecycleOperation): boolean {
    return this.cognition.supports(operation);
  }

  apply(operation: LifecycleOperation): ParticipantResult {
    return this.cognition.suspendSourceChange(operation);
  }
}

/** The post-call commit lost its claim to a delete sweep; roll back quietly. */
class ClaimLostDuringModelCall extends Error {}
