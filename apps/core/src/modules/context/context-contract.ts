import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { CurrentCognitionRevision } from '../cognition/cognition-contract.js';
import type { AllowedInfluence, CognitionType } from '../cognition/cognition-domain-contract.js';
import type { ModelAttemptObserver } from '../cognition/cognition-model-port.js';
import type { JudgmentStandardView } from '../cognition/judgment-standard-view.js';
import type { EvidenceSpanView } from '../source-evidence/source-evidence-contract.js';
import type { ContextModelCallStore } from './context-model-call-observer.js';
import type { ContextQueryBinding } from './context-query-binding-contract.js';
import type { DecisionSituation } from './decision-situation.js';
import type { DecisionSupportExplanation } from './decision-support-receipt.js';
import type { DecisionSupportBlock, DecisionSupportSelection } from './decision-support-selection.js';
import type {
  EvaluationQaQualificationCaseInput,
  EvaluationQaQualificationPlan,
  EvaluationQaQualificationSaveInput,
  EvidenceAnswer,
  EvidenceAnswerModelIdentityKind,
  EvidenceQaQualificationStatus,
} from './evidence-answer-contract.js';

export const CONTEXT_RENDERER_VERSION = 'global-context-v5';
export const CONTEXT_HARD_TIMEOUT_MS_DEFAULT = 1500;
export const CONTEXT_OUTPUT_BUDGET_CHARS_DEFAULT = 2200;
export const CONTEXT_MAX_ITEMS_DEFAULT = 20;
export const CONTEXT_PACK_RECEIPT_RETENTION_DAYS_DEFAULT = 30;

export const CONTEXT_HARD_TIMEOUT_MS_KEY = 'context.hard_timeout_ms';
export const CONTEXT_OUTPUT_BUDGET_CHARS_KEY = 'context.output_budget_chars';
export const CONTEXT_MAX_ITEMS_KEY = 'context.max_items';
export const CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY = 'context.pack_receipt_retention_days';

export interface ContextSelectionPolicy {
  readonly weightMode: 'EQUAL' | 'LEXICAL_HEAVY' | 'VECTOR_HEAVY';
  readonly route: 'CURRENT' | 'LEXICAL_ONLY' | 'HYBRID_NO_RERANK';
  readonly optionalBudgetPercent: 100 | 75 | 50;
}

export type ContextEvaluationInputRef =
  | { readonly kind: 'EXACT_SOURCE'; readonly packId: string }
  | {
      readonly kind: 'CONTROLLED_NEW';
      readonly sourceId: string;
      readonly sourceRevisionId: string;
      readonly evidenceSpanId: string;
      readonly agentRegistrationId: string;
      readonly maxItems: number;
      readonly outputBudgetChars: number;
      readonly expiresAtMs: number;
    };

export type ContextReasonCode =
  | 'INCLUDED_APPLICABILITY_MATCH'
  | 'INCLUDED_TEMPORAL_MATCH'
  | 'INCLUDED_TASK_RELEVANT'
  | 'INCLUDED_USER_DIRECTIVE_PRIORITY'
  | 'INCLUDED_JUDGMENT_SUPPORT'
  | 'EXCLUDED_APPLICABILITY_MISMATCH'
  | 'EXCLUDED_NOT_YET_EFFECTIVE'
  | 'EXCLUDED_TEMPORALLY_EXPIRED'
  | 'EXCLUDED_RETRACTED'
  | 'EXCLUDED_DATA_INELIGIBLE'
  | 'EXCLUDED_SOURCE_DELETED'
  | 'EXCLUDED_INFLUENCE_NOT_APPLICABLE'
  | 'EXCLUDED_LOW_RELEVANCE'
  | 'EXCLUDED_TRUNCATED_BY_BUDGET'
  | 'EXCLUDED_PROTECTED_BUDGET'
  | 'TYPE_CAP_APPLIED'
  | 'DUPLICATE_REINFORCED'
  | 'SOURCE_ROLE_LIMIT_APPLIED'
  | 'EXCLUDED_JUDGMENT_LANE'
  | 'QUERY_TRUNCATED';

export interface ContextRequest {
  readonly runId: string;
  readonly exposureId: string;
  readonly userId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly agentSessionGeneration: number;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  /** Transient working-directory hint; never persisted. */
  readonly currentCwd: string | null;
  /** Exists only while prepare is running; never enters PreparedContextPack. */
  readonly taskText: string;
  /** Absolute monotonic deadline; transient and excluded from pack identity. */
  readonly deadlineMs: number;
  /** Request-scoped cancellation identity; transient and never persisted. */
  readonly signal: AbortSignal;
  readonly contextPermissionGeneration: number;
  readonly deletionGenerationObserved: number;
  /** Frozen at Run creation; later NEXT_RUN configuration changes do not alter this attempt. */
  readonly maxItems: number;
  readonly outputBudgetChars: number;
  readonly optionalBudgetPercent?: 100 | 75 | 50;
  readonly weightMode?: ContextSelectionPolicy['weightMode'];
  readonly route?: ContextSelectionPolicy['route'];
  /** The Run-frozen policy binding; omitted only for the baseline policy. */
  readonly policyPayloadDigest?: string;
}

export interface WorkshopContextRequest {
  readonly executionNodeId: number;
  readonly executionStepAttempt: number;
  readonly userId: string;
  readonly commandId: string;
  readonly problemId: string;
  readonly executionId: string;
  readonly inputCutDigest: string;
  readonly permissionId: string;
  readonly permissionGeneration: number;
  readonly goalSourceRevisionId: string;
  readonly goalEvidenceSpanId: string;
  readonly inputEvidenceSpanIds: readonly string[];
  readonly taskText: string;
  readonly maxItems: number;
  readonly outputBudgetChars: number;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
}

export interface WorkshopContextPack {
  readonly packId: string;
  readonly packIdentity: string;
  readonly requestIdentity: string;
  readonly request: WorkshopContextRequest;
  readonly evaluatedAtMs: number;
  readonly cognitionWatermark: string;
  readonly contextWatermark: number;
  readonly retrievalTrace: LiveRetrievalTrace;
  readonly evidenceAnswer: Extract<EvidenceAnswer, { kind: 'EVIDENCE_LIST_ONLY' }>;
  readonly rendererVersion: string;
  readonly items: readonly ContextPackItem[];
  readonly decisions: readonly PreparedContextPack['decisions'][number][];
  readonly renderedContent: string;
  readonly truncated: boolean;
  readonly queryBinding: Extract<ContextQueryBinding, { kind: 'WORKSHOP_EXACT_SOURCE' }>;
}

export interface ContextCandidateSelection {
  readonly cognitionWatermark: string;
  readonly contextWatermark: number;
  readonly candidateRefs: readonly { readonly revisionId: string; readonly cognitionId: string }[];
  /** Leading refs reserved by the Context-only protection rule; Search has zero. */
  readonly protectedCount: number;
  readonly candidateRanks?: readonly {
    readonly revisionId: string;
    readonly lexical: number | null;
    readonly vector: number | null;
    readonly relation: number | null;
    readonly continuous: number | null;
  }[];
  readonly retrievalTrace: LiveRetrievalTrace;
}

export interface PreRerankCandidateSelection extends Omit<ContextCandidateSelection, 'retrievalTrace'> {
  readonly retrievalTrace: PreRerankRetrievalTrace;
}

export type RetrievalVectorState =
  | 'USED'
  | 'DISABLED_EMPTY_QUERY'
  | 'DISABLED_PERMISSION'
  | 'DISABLED_INDEX'
  | 'DISABLED_FAILURE'
  | 'DISABLED_STALE'
  | 'DISABLED_CAPACITY'
  | 'DISABLED_POLICY'
  | 'UNAVAILABLE_HISTORICAL';
export type LiveRetrievalVectorState = Exclude<RetrievalVectorState, 'UNAVAILABLE_HISTORICAL'>;

export type RetrievalLexicalState = 'USED' | 'NOT_USED_EMPTY_QUERY' | 'UNAVAILABLE_HISTORICAL';

export type RetrievalRelationState = 'USED' | 'NOT_USED_NO_SEEDS' | 'NOT_USED_NO_MATCHES' | 'UNAVAILABLE_HISTORICAL';

export type RetrievalRerankState =
  | 'USED'
  | 'NOT_USED_NO_CANDIDATES'
  | 'NOT_USED_EMPTY_QUERY'
  | 'DISABLED_PROFILE'
  | 'DISABLED_PERMISSION'
  | 'DISABLED_PROVENANCE'
  | 'DISABLED_DEADLINE'
  | 'DISABLED_POLICY'
  | 'DISABLED_FAILURE'
  | 'DISABLED_STALE'
  | 'UNAVAILABLE_HISTORICAL';

export interface RetrievalRerankReceipt {
  readonly inputPermissions?: readonly import('../data-lifecycle/model-input-permission.js').ModelInputPermission[] | undefined;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly permissionId: string;
  readonly permissionGeneration: number;
  readonly destinationFingerprint: string;
  readonly capabilityFingerprint: string;
  readonly candidateDigest: string;
}

export interface RetrievalVectorReceipt {
  readonly inputPermissions?: readonly import('../data-lifecycle/model-input-permission.js').ModelInputPermission[] | undefined;
  readonly generationId: string;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly modelId: string;
  readonly dimension: number;
  readonly destinationFingerprint: string;
  readonly capabilityFingerprint: string;
  readonly indexPermissionId: string;
  readonly indexPermissionGeneration: number;
  readonly queryPermissionId: string;
  readonly queryPermissionGeneration: number;
}

export interface RetrievalEligibilityRejectionCounts {
  readonly DELIVERY_DENIED: number;
  readonly INFLUENCE_NOT_RETRIEVAL: number;
  readonly NOT_YET_EFFECTIVE: number;
  readonly TEMPORALLY_EXPIRED: number;
}

/** Content-free facts from the one filter-first selector. Search returns this
 * directly; Context freezes it with the pack so historical explanations never
 * infer a past lane decision from current configuration. */
export interface RetrievalTrace {
  readonly evaluatedAtMs: number;
  readonly cognitionWatermark: string;
  readonly contextWatermark: number;
  /** Null exists only on pre-P2-04A frozen historical packs. */
  readonly eligibilityDigest: string | null;
  /** Null exists only on pre-P2-04A frozen historical packs. */
  readonly deletionGeneration: number | null;
  readonly eligibleCount: number;
  /** Null exists only on pre-P2-04A frozen historical packs. */
  readonly rejectionCounts: RetrievalEligibilityRejectionCounts | null;
  readonly lexicalCandidateCount: number;
  readonly lexicalState: RetrievalLexicalState;
  readonly vectorCandidateCount: number;
  readonly vectorState: RetrievalVectorState;
  /** Null whenever the vector lane was not actually used, and on historical
   * traces that predate the P2-04D execution binding. */
  readonly vectorReceipt: RetrievalVectorReceipt | null;
  readonly relationCandidateCount: number;
  readonly relationState: RetrievalRelationState;
  readonly rerankCandidateCount: number;
  readonly rerankState: RetrievalRerankState;
  readonly rerankReceipt: RetrievalRerankReceipt | null;
}

export function retrievalVectorReceiptMatchesState(trace: Pick<RetrievalTrace, 'vectorState' | 'vectorReceipt'>): boolean {
  return (trace.vectorState === 'USED') === (trace.vectorReceipt !== null);
}

export function retrievalRerankReceiptMatchesState(trace: Pick<RetrievalTrace, 'rerankState' | 'rerankReceipt'>): boolean {
  return (trace.rerankState === 'USED') === (trace.rerankReceipt !== null);
}

export function retrievalExecutionReceiptsAreConsistent(
  trace: Pick<RetrievalTrace, 'vectorState' | 'vectorReceipt' | 'rerankState' | 'rerankReceipt'>,
): boolean {
  return retrievalVectorReceiptMatchesState(trace) && retrievalRerankReceiptMatchesState(trace);
}

export interface LiveRetrievalTrace
  extends Omit<RetrievalTrace, 'eligibilityDigest' | 'deletionGeneration' | 'rejectionCounts' | 'lexicalState' | 'vectorState' | 'relationState'> {
  readonly eligibilityDigest: string;
  readonly deletionGeneration: number;
  readonly rejectionCounts: RetrievalEligibilityRejectionCounts;
  readonly lexicalState: Exclude<RetrievalLexicalState, 'UNAVAILABLE_HISTORICAL'>;
  readonly vectorState: LiveRetrievalVectorState;
  readonly relationState: Exclude<RetrievalRelationState, 'UNAVAILABLE_HISTORICAL'>;
  readonly rerankState: Exclude<RetrievalRerankState, 'UNAVAILABLE_HISTORICAL'>;
}

export type PreRerankRetrievalTrace = Omit<LiveRetrievalTrace, 'rerankCandidateCount' | 'rerankState' | 'rerankReceipt'>;

export interface ContextCandidateSelectorPort {
  selectWorkshop(input: {
    readonly userId: string;
    readonly executionId: string;
    readonly inputCutDigest: string;
    readonly permissionId: string;
    readonly permissionGeneration: number;
    readonly queryText: string;
    readonly terms: readonly string[];
    readonly evaluatedAtMs: number;
    readonly limit: number;
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
  }): Promise<ContextCandidateSelection>;
  select(input: {
    readonly userId: string;
    readonly agentRegistrationId: string;
    readonly contextPermissionGeneration: number;
    /** Transient query content. Outbound embedding or reranking requires the
     * corresponding exact EMBEDDING_QUERY or RERANK grant. Never sent to the readonly child or stored. */
    readonly queryText: string;
    readonly sourceIds?: readonly string[];
    readonly taskQuery?: import('./task-query.js').TaskQuery;
    readonly terms: readonly string[];
    readonly evaluatedAtMs: number;
    readonly limit: number;
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
    readonly weightMode?: ContextSelectionPolicy['weightMode'];
    readonly route?: ContextSelectionPolicy['route'];
    readonly embeddingAttempt?: ModelAttemptObserver;
    readonly rerankAttempt?: ModelAttemptObserver;
  }): Promise<ContextCandidateSelection>;
  selectPair(input: {
    readonly userId: string;
    readonly agentRegistrationId: string;
    readonly contextPermissionGeneration: number;
    readonly queryText: string;
    readonly sourceIds?: readonly string[];
    readonly taskQuery?: import('./task-query.js').TaskQuery;
    readonly terms: readonly string[];
    readonly limit: number;
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
    readonly purpose: 'EVOLUTION_EVALUATION';
    readonly embeddingAttempt: ModelAttemptObserver;
    readonly arms: readonly [ContextSelectionPolicy, ContextSelectionPolicy];
  }): Promise<readonly [PreRerankCandidateSelection, PreRerankCandidateSelection]>;
  rerankEvaluationArm(input: {
    readonly userId: string;
    readonly agentRegistrationId: string;
    readonly contextPermissionGeneration: number;
    readonly queryText: string;
    readonly sourceIds?: readonly string[];
    readonly selection: PreRerankCandidateSelection;
    readonly route: ContextSelectionPolicy['route'];
    readonly deadlineMs: number;
    readonly signal: AbortSignal;
    readonly attempt: ModelAttemptObserver;
  }): Promise<ContextCandidateSelection>;
  close(): Promise<void>;
}

export interface ContextPackItem {
  readonly cognitionId: string;
  readonly revisionId: string;
  readonly type: CognitionType;
  readonly applicabilitySummary: string;
  readonly statement: string;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalSummary: string;
  readonly uncertainty: number;
  readonly conflictNotice: string | null;
  readonly provenanceHealth: 'HEALTHY' | 'DEGRADED' | 'MISSING';
  readonly evidenceState: 'PACKAGED' | 'UNAVAILABLE_HISTORICAL';
  /** Frozen exact identities and coordinates; SourceEvidence remains the
   * quote/content owner and Context never persists a copy of the quote. */
  readonly evidenceSpans: readonly ContextEvidenceSpan[];
  readonly inclusionCodes: readonly ContextReasonCode[];
}

export interface ContextEvidenceSpan {
  readonly evidenceSpanId: string;
  readonly sourceRevisionId: string;
  readonly sourceId: string;
  readonly revisionSeq: number;
  readonly fragmentOrdinal: number;
  readonly role: EvidenceSpanView['role'];
  readonly linkRole: CurrentCognitionRevision['evidenceRefs'][number]['linkRole'];
  readonly linkOrdinal: number;
  readonly startUtf8Byte: number;
  readonly endUtf8Byte: number;
  readonly quoteSha256: string;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
}

export interface PackagedContextCandidate {
  readonly revision: CurrentCognitionRevision;
  readonly evidenceSpans: readonly ContextEvidenceSpan[];
  /** Transient exact quotes from the same SourceEvidence read. Never persisted
   * in Context receipts or returned by the browser Search contract. */
  readonly evidenceContents: readonly {
    readonly evidenceSpanId: string;
    readonly quoteSha256: string;
    readonly quote: string;
  }[];
}

export interface ContextEvidencePackagerPort {
  package(candidateRefs: readonly { readonly revisionId: string; readonly cognitionId: string }[]): readonly PackagedContextCandidate[];
}

export interface DecisionSupportDeliveryPolicySnapshot {
  readonly cadence: 'QUIET' | 'NORMAL';
  readonly expressionDepth: 'COMPACT' | 'EXPANDED';
  readonly candidateId: string | null;
  readonly evaluationId: string | null;
  readonly policyRevision: number;
  readonly bundleDigest: string | null;
  readonly targetDigest: string;
}

export interface PreparedContextPack {
  readonly packId: string;
  readonly packIdentity: string;
  /** Query and dependency digests, with no copied task text or cwd. */
  readonly requestIdentity: string;
  readonly runId: string;
  readonly request: Omit<ContextRequest, 'taskText' | 'currentCwd' | 'deadlineMs' | 'signal'>;
  /** One frozen domain-time coordinate used for every eligibility decision. */
  readonly evaluatedAtMs: number;
  /** Transient build deadline; repository adapters must never persist it. */
  readonly deadlineMs: number;
  readonly cognitionWatermark: string;
  readonly contextWatermark: number;
  readonly retrievalTrace: LiveRetrievalTrace;
  readonly evidenceAnswer: EvidenceAnswer;
  readonly rendererVersion: string;
  readonly items: readonly ContextPackItem[];
  readonly decisions: readonly {
    readonly cognitionId: string | null;
    readonly revisionId: string | null;
    readonly outcome: 'INCLUDED' | 'EXCLUDED';
    readonly reasonCodes: readonly ContextReasonCode[];
  }[];
  readonly selectionFrame?: {
    readonly candidates: readonly {
      readonly cognitionId: string;
      readonly revisionId: string;
      readonly rank: number;
      readonly lexicalRank: number | null;
      readonly vectorRank: number | null;
      readonly relationRank: number | null;
      readonly continuousRank: number | null;
      readonly lineChars: number;
      readonly protected: boolean;
      readonly selected: boolean;
      readonly renderedLine: boolean;
      readonly usedForQa: boolean;
      readonly reasonCodes: readonly ContextReasonCode[];
    }[];
    readonly queryBinding: ContextQueryBinding;
    readonly maxItems: number;
    readonly outputBudgetChars: number;
    readonly evaluatedAtMs: number;
    readonly cognitionWatermark: string;
    readonly contextWatermark: number;
    readonly rendererVersion: string;
    readonly qaListOnlyByUserChoice: boolean;
  };
  readonly renderedContent: string;
  readonly truncated: boolean;
  readonly decisionSupport?: {
    readonly situation: Omit<DecisionSituation, 'subject'>;
    readonly reason: DecisionSupportSelection['reason'] | 'DISABLED_BY_USER' | 'P5_UNAVAILABLE' | 'POLICY_CHANGED' | 'STANDARD_STALE' | 'BUDGET_EXHAUSTED';
    readonly block: DecisionSupportBlock | null;
    readonly shortlistRevisionIds: readonly string[];
    readonly budgetChars: number;
    readonly p5Revision: number;
    readonly decisionSupportRevision: number;
    readonly deliveryPolicy: DecisionSupportDeliveryPolicySnapshot | null;
    readonly blockStart: number | null;
    readonly blockLength: number | null;
  };
  /** Request-local ordinary fallback, never persisted as a second Pack. */
  readonly ordinaryFallback?: PreparedContextPack;
}

export interface ContextPackSnapshot {
  readonly packIdentity: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly policyPayloadDigest?: string;
}

export interface ContextExplanationSummary {
  readonly packId: string;
  readonly includedCount: number;
  readonly excludedCount: number;
  readonly truncated: boolean;
  readonly reasonCodes: string[];
}

export interface ContextSuggestionEvidenceIssue {
  readonly packId: string;
  readonly detailCode: string;
}

/** Full, local-browser explanation of a frozen Context decision. This stays
 * inside Context; the connector surface remains a bounded summary. */
export interface ContextExplanationDecision {
  readonly cognitionId: string | null;
  readonly revisionId: string | null;
  readonly outcome: 'INCLUDED' | 'EXCLUDED';
  readonly reasonCodes: readonly ContextReasonCode[];
  readonly item: ContextPackItem | null;
  readonly delivery?: { readonly renderedLine: boolean; readonly usedForQa: boolean } | null;
}

interface ContextPackExplanationDetails {
  readonly packId: string;
  readonly packIdentity: string;
  readonly evaluatedAtMs: number;
  readonly status: 'FROZEN' | 'HISTORICAL_DECISION_UNAVAILABLE';
  readonly truncated: boolean;
  readonly retrievalTrace: RetrievalTrace;
  readonly evidenceAnswer: EvidenceAnswer | { readonly kind: 'UNAVAILABLE_HISTORICAL' };
  /** Optional single-cognition projection; decisions remains the complete
   * frozen pack evidence set required to validate pack-level answers. */
  readonly selectedDecision: ContextExplanationDecision | null;
  readonly decisions: readonly ContextExplanationDecision[];
  readonly decisionSupport?: DecisionSupportExplanation;
}

export type ContextPackExplanation = ContextPackExplanationDetails &
  (
    | {
        readonly consumerKind: 'AGENT_RUN';
        readonly runId: string;
        readonly nativeTurnId: string;
        readonly commandId: null;
        readonly problemId: null;
        readonly executionId: null;
      }
    | {
        readonly consumerKind: 'WORKSHOP_ANALYSIS';
        readonly runId: null;
        readonly nativeTurnId: null;
        readonly commandId: string;
        readonly problemId: string;
        readonly executionId: string;
      }
  );

export interface ContextRepository extends ContextModelCallStore {
  persistWorkshop(prepared: WorkshopContextPack, retentionDays: number): void;
  workshopContent(packId: string, executionId: string, nowMs: number): string | null;
  recordDecisionRender(input: {
    readonly packId: string;
    readonly blockId: string;
    readonly rendererGeneration: number;
    readonly renderedAtMs: number;
  }): 'RECORDED' | 'ALREADY_RECORDED' | 'NOT_CURRENT';
  recoverInterruptedModelCalls(nowMs: number): number;
  recoverInterruptedRoutePrepares(): number;
  beginModelRoutePrepare(exposureId: string, profileId: string, generation: number, nowMs: number): void;
  endModelRoutePrepare(exposureId: string): void;
  transact<T>(operation: () => T): T;
  cacheBinding(): string;
  listEvaluationQaFrames(
    nowMs: number,
    limit: number,
  ): readonly {
    readonly packId: string;
    readonly runId: string;
    readonly expiresAtMs: number;
    readonly createdAtMs: number;
  }[];
  bindLiveQuery(input: { runId: string; nativeTurnId: string; taskText: string; currentCwd: string | null }): ContextQueryBinding;
  validateFeedbackItems(input: {
    runIds: readonly string[];
    items: readonly { packId: string | null; cognitiveRevisionId: string; judgment: string }[];
  }): boolean;
  readSamePoolFrame(
    packId: string,
    nowMs: number,
  ): {
    readonly runId: string;
    readonly expiresAtMs: number;
    readonly evidenceAnswerKind: string;
    readonly evidenceAnswerReasonCode: string | null;
    readonly qaListOnlyByUserChoice: boolean;
    readonly vectorState: LiveRetrievalTrace['vectorState'];
    readonly rerankState: LiveRetrievalTrace['rerankState'];
    readonly renderedContent: string;
    readonly evidenceSources: readonly { readonly sourceId: string; readonly sourceRevisionId: string }[];
    readonly candidates: readonly {
      readonly cognitionId: string;
      readonly revisionId: string;
      readonly lineChars: number;
      readonly protected: boolean;
      readonly selected: boolean;
    }[];
    readonly maxItems: number;
    readonly outputBudgetChars: number;
  } | null;
  readEvaluationQuery(
    packId: string,
    nowMs: number,
  ): {
    readonly taskText: string;
    readonly taskQuery?: import('./task-query.js').TaskQuery;
    readonly cwd: string;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly runId: string;
    readonly exposureId: string;
    readonly userId: string;
    readonly agentRegistrationId: string;
    readonly contextPermissionGeneration: number;
    readonly maxItems: number;
    readonly outputBudgetChars: number;
    readonly evaluatedAtMs: number;
    readonly expiresAtMs: number;
  } | null;
  readControlledEvaluationQuery(
    input: Extract<ContextEvaluationInputRef, { kind: 'CONTROLLED_NEW' }>,
    nowMs: number,
  ): {
    readonly taskText: string;
    readonly taskQuery?: import('./task-query.js').TaskQuery;
    readonly cwd: string;
    readonly sourceId: string;
    readonly sourceRevisionId: string;
    readonly userId: string;
    readonly agentRegistrationId: string;
    readonly contextPermissionGeneration: number;
    readonly maxItems: number;
    readonly outputBudgetChars: number;
    readonly evaluatedAtMs: number;
    readonly expiresAtMs: number;
  } | null;
  packIdForIdentity(packIdentity: string, runId: string): string | null;
  finalRecheck(prepared: PreparedContextPack, committedAtMs: number): 'OK' | 'INDEX_STALE' | 'REJECTED';
  persist(prepared: PreparedContextPack, retentionDays: number): void;
  readFrozen(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextPackSnapshot | null;
  explanationSummary(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextExplanationSummary | null;
  suggestionEvidenceIssue(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextSuggestionEvidenceIssue | null;
  readExplanation(packId: string): ContextPackExplanation | null;
  findLatestPackForCognition(cognitionId: string): string | null;
  countPacksForRun(runId: string): number;
  deletePacksForRunBatch(runId: string, limit: number): { readonly deleted: number; readonly complete: boolean };
  invalidateSource(sourceId: string, nowMs: number): number;
  purgeExpired(cutoffMs: number): number;
  claimDuePackExpiry(nowMs: number, limit: number): readonly OwnerWorkClaim[];
  recoverPackExpiryClaims(nowMs: number): number;
  renewPackExpiry(claim: OwnerWorkClaim, leaseUntilMs: number): boolean;
  completePackExpiry(claim: OwnerWorkClaim): void;
  failPackExpiry(claim: OwnerWorkClaim, errorCode: string): void;
}

/** Context's narrow public port. Production uses Context; tests may use an
 * explicit deterministic implementation without reintroducing an empty owner. */
export interface ContextPort {
  prepare(request: ContextRequest): Promise<PreparedContextPack>;
  releasePrepared?(exposureId: string): void;
  commit<T>(prepared: PreparedContextPack, committer: (prepared: PreparedContextPack) => T, policyPayloadDigest?: string): T;
  readFrozen(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextPackSnapshot | null;
  explanationSummary(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextExplanationSummary | null;
  explain(input: { packId: string; cognitionId?: string | undefined }): ContextPackExplanation | null;
  latestPackForCognition(cognitionId: string): string | null;
  qualifyEvidenceAnswer(input: {
    readonly modelIdentityKind: EvidenceAnswerModelIdentityKind;
    readonly signal: AbortSignal;
    readonly policyPayloadDigest?: string;
  }): Promise<EvidenceQaQualificationStatus>;
  evidenceAnswerQualificationStatus(): EvidenceQaQualificationStatus;
  close(): Promise<void>;
}

/** The feedback command only needs Context's exact frozen-item membership check. */
export interface ContextFeedbackItemsPort {
  validateFeedbackItems(input: {
    runIds: readonly string[];
    items: readonly { packId: string | null; cognitiveRevisionId: string; judgment: string }[];
  }): boolean;
}

export interface ContextDependencies {
  readonly querySourceIds?: (binding: ContextQueryBinding) => readonly string[];
  readonly queryInterpreter?: import('./task-query-model.js').TaskQueryInterpreter;
  readonly queryInterpretationAvailable?: (exposureId: string) => boolean;
  readonly repository: ContextRepository;
  readonly interventionBudget: {
    reserve(input: {
      readonly userId: string;
      readonly agentRegistrationId: string;
      readonly connectorInstallationId: string;
      readonly agentSessionGeneration: number;
      readonly nativeSessionId: string;
      readonly packId: string;
      readonly blockId: string;
      readonly nowMs: number;
    }): boolean;
  };
  readonly p5Settings: {
    read(): {
      readonly p5Enabled: boolean;
      readonly p5Revision: number;
      readonly decisionSupportEnabled: boolean;
      readonly decisionSupportRevision: number;
    };
  };
  readonly decisionSupportDeliveryPolicy: (nowMs: number) => DecisionSupportDeliveryPolicySnapshot;
  readonly judgmentStandards: {
    isStructuredRevision(revisionId: string): boolean;
    read(cognitionId: string): JudgmentStandardView | null;
    currentEvidenceRelations(revisionId: string): readonly {
      readonly relationId: string;
      readonly kind: 'SUPPORT' | 'CHALLENGE';
      readonly targetRevisionId: string;
      readonly otherCognitionId: string;
      readonly otherRevisionId: string;
    }[];
    currentCounterexamples(revisionId: string): readonly {
      readonly signalId: string;
      readonly evidenceSpanId: string;
      readonly sourceId: string;
      readonly sourceRevisionId: string;
      readonly totalCount: number;
    }[];
  };
  readonly judgmentSignals: { presentationHold(revisionId: string): boolean };
  readonly activeLlmProfile?: (() => { readonly profileId: string; readonly generation: number } | null) | undefined;
  readonly selector: ContextCandidateSelectorPort;
  readonly evidencePackager: ContextEvidencePackagerPort;
  readonly evidenceAnswer: {
    answer(input: {
      readonly question: string;
      readonly sourceIds?: readonly string[];
      readonly retrievalTrace: LiveRetrievalTrace;
      readonly candidates: readonly PackagedContextCandidate[];
      readonly deadlineMs: number;
      readonly signal: AbortSignal;
      readonly recheck: () => Promise<boolean>;
      readonly attempt?: ModelAttemptObserver;
      readonly policyPayloadDigest?: string;
    }): Promise<EvidenceAnswer>;
    previewAnswer(input: {
      readonly question: string;
      readonly sourceIds?: readonly string[];
      readonly retrievalTrace: LiveRetrievalTrace;
      readonly candidates: readonly PackagedContextCandidate[];
      readonly deadlineMs: number;
      readonly signal: AbortSignal;
      readonly recheck: () => Promise<boolean>;
      readonly attempt: ModelAttemptObserver;
      readonly policyPayloadDigest: string;
      readonly profileRef: { readonly profileId: string; readonly generation: number };
    }): Promise<EvidenceAnswer>;
    evaluationQualificationPlan(input: {
      readonly mode: import('./evidence-answer-contract.js').EvidenceAnswerRetrievalMode;
      readonly policyPayloadDigest: string;
      readonly profileRef?: { readonly profileId: string; readonly generation: number };
      readonly modelIdentityKind?: EvidenceAnswerModelIdentityKind;
    }): EvaluationQaQualificationPlan;
    runEvaluationQualificationCase(input: EvaluationQaQualificationCaseInput): Promise<string | null>;
    saveEvaluationQualification(input: EvaluationQaQualificationSaveInput): void;
    qualify(input: {
      readonly modelIdentityKind: EvidenceAnswerModelIdentityKind;
      readonly signal: AbortSignal;
      readonly policyPayloadDigest?: string;
    }): Promise<void>;
    status(): EvidenceQaQualificationStatus;
    isCurrent(answer: EvidenceAnswer, policyPayloadDigest?: string): boolean;
    listOnlyByUserChoice(sourceIds?: readonly string[]): boolean;
  };
  readonly retentionDays: () => number;
  /** Context evaluates time once per newly prepared pack; frozen packs never re-evaluate it. */
  readonly nowMs: () => number;
  /** Monotonic clock in the same coordinate system as ContextRequest.deadlineMs. */
  readonly deadlineNowMs: () => number;
}

/** Cooperative Context deadline crossed before a Pack could be committed. */
export class ContextDeadlineExceeded extends Error {
  readonly code = 'CONTEXT_DEADLINE_EXCEEDED';

  constructor() {
    super('The Context build exceeded its absolute deadline');
    this.name = 'ContextDeadlineExceeded';
  }
}

export class ContextIndexStale extends Error {
  readonly code = 'CONTEXT_INDEX_STALE';
  constructor() {
    super('The Context index is behind the Cognition owner watermark');
    this.name = 'ContextIndexStale';
  }
}

export class ContextSelectionRejected extends Error {
  readonly code = 'CONTEXT_SELECTION_REJECTED';
  constructor() {
    super('The receiving Agent no longer has an exact Context delivery grant');
    this.name = 'ContextSelectionRejected';
  }
}

export class ContextSelectionUnavailable extends Error {
  readonly code = 'CONTEXT_SELECTION_UNAVAILABLE';
  constructor(cause?: unknown) {
    super('The Context child-process selector is unavailable', { cause });
    this.name = 'ContextSelectionUnavailable';
  }
}
