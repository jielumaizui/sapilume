import type { AllowedInfluence, CognitionType } from '../cognition/cognition-model-port.js';
import type { CognitionReadPort } from '../cognition/cognition-contract.js';

export const CONTEXT_RENDERER_VERSION = 'f1-context-v1';
export const CONTEXT_HARD_TIMEOUT_MS_DEFAULT = 1500;
export const CONTEXT_OUTPUT_BUDGET_CHARS_DEFAULT = 2200;
export const CONTEXT_MAX_ITEMS_DEFAULT = 20;
export const CONTEXT_PACK_RECEIPT_RETENTION_DAYS_DEFAULT = 30;

export const CONTEXT_HARD_TIMEOUT_MS_KEY = 'context.hard_timeout_ms';
export const CONTEXT_OUTPUT_BUDGET_CHARS_KEY = 'context.output_budget_chars';
export const CONTEXT_MAX_ITEMS_KEY = 'context.max_items';
export const CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY = 'context.pack_receipt_retention_days';

export type ContextReasonCode =
  | 'INCLUDED_SCOPE_MATCH'
  | 'INCLUDED_TEMPORAL_MATCH'
  | 'INCLUDED_TASK_RELEVANT'
  | 'INCLUDED_USER_DIRECTIVE_PRIORITY'
  | 'EXCLUDED_SCOPE_MISMATCH'
  | 'EXCLUDED_NOT_YET_EFFECTIVE'
  | 'EXCLUDED_TEMPORALLY_EXPIRED'
  | 'EXCLUDED_RETRACTED'
  | 'EXCLUDED_DATA_INELIGIBLE'
  | 'EXCLUDED_SOURCE_DELETED'
  | 'EXCLUDED_INFLUENCE_NOT_APPLICABLE'
  | 'EXCLUDED_LOW_RELEVANCE'
  | 'EXCLUDED_TRUNCATED_BY_BUDGET'
  | 'TYPE_CAP_APPLIED'
  | 'SCOPE_CEILING_APPLIED'
  | 'DUPLICATE_REINFORCED'
  | 'SOURCE_ROLE_LIMIT_APPLIED'
  | 'QUERY_TRUNCATED';

export interface ContextRequest {
  readonly runId: string;
  readonly userId: string;
  readonly projectId: string;
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly agentSessionGeneration: number;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  /** Project resolution input, transient like taskText and never persisted. */
  readonly currentCwd: string | null;
  /** Exists only while prepare is running; never enters PreparedContextPack. */
  readonly taskText: string;
  /** Absolute monotonic deadline; transient and excluded from pack identity. */
  readonly deadlineMs: number;
  readonly contextPermissionGeneration: number;
  readonly deletionGenerationObserved: number;
}

export interface ContextLexicalCandidatePort {
  contextCandidates(input: {
    readonly terms: readonly string[];
    readonly projectId: string;
    readonly agentRegistrationId: string;
    readonly limit: number;
  }): readonly { readonly revisionId: string; readonly cognitionId: string }[];
  appliedWatermark(): string;
}

/** The Support FTS cannot safely serve a Context candidate read yet. */
export class ContextLexicalCandidateStale extends Error {
  readonly code = 'CONTEXT_LEXICAL_CANDIDATES_STALE';

  constructor() {
    super('The Context lexical candidate projection is not current');
    this.name = 'ContextLexicalCandidateStale';
  }
}

export interface ContextPackItem {
  readonly cognitionId: string;
  readonly revisionId: string;
  readonly type: CognitionType;
  readonly effectiveScope: string;
  readonly statement: string;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly sourceIds: readonly string[];
  readonly inclusionCodes: readonly ContextReasonCode[];
}

export interface PreparedContextPack {
  readonly packId: string;
  readonly packIdentity: string;
  /** Stable identity of this frozen request; deliberately excludes taskText. */
  readonly requestIdentity: string;
  readonly runId: string;
  readonly request: Omit<ContextRequest, 'taskText' | 'currentCwd' | 'deadlineMs'>;
  /** One frozen domain-time coordinate used for every eligibility decision. */
  readonly evaluatedAtMs: number;
  /** Transient build deadline; repository adapters must never persist it. */
  readonly deadlineMs: number;
  readonly cognitionWatermark: string;
  readonly rendererVersion: string;
  readonly items: readonly ContextPackItem[];
  readonly decisions: readonly {
    readonly cognitionId: string | null;
    readonly revisionId: string | null;
    readonly outcome: 'INCLUDED' | 'EXCLUDED';
    readonly reasonCodes: readonly ContextReasonCode[];
  }[];
  readonly renderedContent: string;
  readonly truncated: boolean;
}

export interface ContextPackSnapshot {
  readonly packIdentity: string;
  readonly content: string;
  readonly truncated: boolean;
}

export interface ContextExplanationSummary {
  readonly includedCount: number;
  readonly excludedCount: number;
  readonly truncated: boolean;
  readonly reasonCodes: string[];
}

/** Full, local-browser explanation of a frozen Context decision. This stays
 * inside Context; the v11 connector surface remains a bounded summary. */
export interface ContextExplanationDecision {
  readonly cognitionId: string | null;
  readonly revisionId: string | null;
  readonly outcome: 'INCLUDED' | 'EXCLUDED';
  readonly reasonCodes: readonly ContextReasonCode[];
  readonly item: ContextPackItem | null;
}

export interface ContextPackExplanation {
  readonly packId: string;
  readonly packIdentity: string;
  readonly runId: string;
  readonly nativeTurnId: string;
  readonly projectId: string;
  readonly evaluatedAtMs: number;
  readonly status: 'FROZEN' | 'ON_DEMAND' | 'HISTORICAL_DECISION_UNAVAILABLE';
  readonly truncated: boolean;
  readonly decisions: readonly ContextExplanationDecision[];
  /** Internal evaluator input; never crosses the Browser boundary. */
  readonly agentRegistrationId: string;
}

export interface ContextRepository {
  transact<T>(operation: () => T): T;
  persist(prepared: PreparedContextPack): void;
  readFrozen(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextPackSnapshot | null;
  explanationSummary(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextExplanationSummary | null;
  readExplanation(input: { packId: string; projectId: string }): ContextPackExplanation | null;
  findLatestPackForCognition(input: { projectId: string; cognitionId: string }): string | null;
  invalidateSource(sourceId: string, nowMs: number): number;
  purgeExpired(cutoffMs: number): number;
}

/** Context's narrow public port. Production uses Context; tests may use an
 * explicit deterministic implementation without reintroducing an empty owner. */
export interface ContextPort {
  prepare(request: ContextRequest): PreparedContextPack | Promise<PreparedContextPack>;
  commit<T>(prepared: PreparedContextPack, committer: (prepared: PreparedContextPack) => T): T;
  readFrozen(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextPackSnapshot | null;
  explanationSummary(input: { runId: string; nativeTurnId: string; packIdentity: string }): ContextExplanationSummary | null;
  explain(input: {
    packId: string;
    projectId: string;
    cognitionId?: string | undefined;
    revisionId?: string | undefined;
  }): ContextPackExplanation | null;
  latestPackForCognition(input: { projectId: string; cognitionId: string }): string | null;
}

export interface ContextDependencies {
  readonly repository: ContextRepository;
  readonly lexicalCandidates: ContextLexicalCandidatePort;
  readonly cognition: CognitionReadPort;
  readonly outputBudgetChars: () => number;
  readonly maxItems: () => number;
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
