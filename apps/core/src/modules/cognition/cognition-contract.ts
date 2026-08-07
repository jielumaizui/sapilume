import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AllowedInfluence, CognitionType } from './cognition-model-port.js';
import type { EvidenceRole } from '../source-evidence/source-evidence-contract.js';
import {
  EffectiveCognitionScopeSchema,
  type EffectiveCognitionScope,
} from './cognition-scope-contract.js';

export {
  EffectiveCognitionScopeSchema,
  type EffectiveCognitionScope,
} from './cognition-scope-contract.js';

/**
 * Cognition domain contract (F1-05, detailed design §9/§10/§12/§13). The
 * explicit command pipeline — browser route, Codex MCP and (F1-06) the
 * Hook-detected explicit intent — enters through the one `Cognition.submit`;
 * channel and request ids never enter the proposal identity, so a Hook/MCP
 * race converges instead of duplicating a cognition.
 */

export const CognitionChannelSchema = z.enum(['BROWSER', 'MCP', 'HOOK']);
export type CognitionChannel = z.infer<typeof CognitionChannelSchema>;

export const CognitionCommandKindSchema = z.enum([
  'REMEMBER',
  'DISTILL',
  'CORRECT',
  'FORGET',
  'CHANGE_SCOPE',
]);
export type CognitionCommandKind = z.infer<typeof CognitionCommandKindSchema>;

/** The fixed operation state machine (implementation plan §11 F1-05). */
export const CognitionOperationStateSchema = z.enum([
  'received',
  'waiting_for_evidence',
  'target_resolved',
  'interpreting',
  'retry_pending',
  'applying',
  'completed',
  'needs_target',
  'needs_scope',
  'blocked_model_setup',
  'blocked_permission',
  'conflict',
  'failed',
  'discarded_deleted_generation',
]);
export type CognitionOperationState = z.infer<typeof CognitionOperationStateSchema>;

export const COGNITION_TERMINAL_STATES = [
  'completed',
  'needs_target',
  'needs_scope',
  'blocked_model_setup',
  'blocked_permission',
  'conflict',
  'failed',
  'discarded_deleted_generation',
] as const;
export type CognitionTerminalState = (typeof COGNITION_TERMINAL_STATES)[number];

/** The fixed final ExplicitCommandResult set (detailed design §10.2). */
export const ExplicitCommandResultSchema = z.enum([
  'SAVED',
  'SAVED_WITH_LIMITS',
  'NO_CHANGE',
  'NEEDS_TARGET',
  'NEEDS_SCOPE',
  'MODEL_SETUP_REQUIRED',
  'MODEL_PERMISSION_REQUIRED',
  'CONFLICT_RETRY_REQUIRED',
  'REFUSED',
  'FAILED',
]);
export type ExplicitCommandResult = z.infer<typeof ExplicitCommandResultSchema>;

/** Terminal operation state → final result; none of these is a success. */
export const TERMINAL_STATE_TO_FINAL_RESULT = {
  needs_target: 'NEEDS_TARGET',
  needs_scope: 'NEEDS_SCOPE',
  blocked_model_setup: 'MODEL_SETUP_REQUIRED',
  blocked_permission: 'MODEL_PERMISSION_REQUIRED',
  conflict: 'CONFLICT_RETRY_REQUIRED',
  discarded_deleted_generation: 'REFUSED',
  failed: 'FAILED',
} as const satisfies Record<Exclude<CognitionTerminalState, 'completed'>, ExplicitCommandResult>;

/** The version stamped on every trigger this processor produces. */
export const COGNITION_PROCESSOR_VERSION = 'f1-explicit-cognition-v1';

/** The version stamped on automatic coverage work (F1-06). */
export const COGNITION_AUTOMATIC_PROCESSOR_VERSION = 'f1-automatic-coverage-v1';

/** Explicit commands outrank every later lane user (F1-06 file/automatic). */
export const COGNITION_EXPLICIT_COMMAND_PRIORITY = 100;

/** The fixed MODEL priority ladder (detailed design §16.2): explicit command
 * > manual file > automatic conversation. Higher priority never preempts a
 * started request; it only decides the next claim. */
export const COGNITION_MANUAL_FILE_PRIORITY = 50;
export const COGNITION_AUTOMATIC_WINDOW_PRIORITY = 10;

/** `WAITING_FOR_EVIDENCE` is bounded at 30 seconds (implementation plan §11 F1-05). */
export const COGNITION_EVIDENCE_WAIT_MAX_MS = 30_000;

/** Wire/domain bounds of one explicit command. */
export const COGNITION_COMMAND_TEXT_MAX_CHARS = 2000;
export const COGNITION_EXACT_QUOTE_MAX_CHARS = 2000;
export const COGNITION_TARGET_REFS_MAX = 16;
export const COGNITION_CALLER_IDEMPOTENCY_KEY_MAX_CHARS = 200;

/** The trigger kinds of Cognition work (detailed design §9.1). */
export const CognitionTriggerKindSchema = z.enum([
  'EXPLICIT_COMMAND',
  'AUTOMATIC_WINDOW',
  'USER_REVISION',
]);
export type CognitionTriggerKind = z.infer<typeof CognitionTriggerKindSchema>;

export const CognitionAssertionSchema = z.enum([
  'USER_CONFIRMED',
  'AUTO_DERIVED',
  'SOURCE_ASSERTED_UNVERIFIED',
]);
export type CognitionAssertion = z.infer<typeof CognitionAssertionSchema>;

/**
 * The type cap of one Evidence role (detailed design §13.1). An explicit
 * user command is the user confirmation that lets USER and AGENT_GENERATED
 * evidence reach user types; file content stays DOCUMENT data and can never
 * become a UserDirective, and F1 has no verified-observation chain, so
 * OperationalLearning is unreachable.
 */
export const SOURCE_ROLE_ALLOWED_TYPES: Readonly<Record<EvidenceRole, readonly CognitionType[]>> = {
  USER: [
    'UserPreference',
    'UserDirective',
    'ProjectDecision',
    'UserBelief',
    'WorldClaim',
    'ProcedureHypothesis',
  ],
  AGENT_GENERATED: [
    'UserPreference',
    'UserDirective',
    'ProjectDecision',
    'UserBelief',
    'WorldClaim',
    'ProcedureHypothesis',
  ],
  DOCUMENT: ['WorldClaim', 'ProcedureHypothesis'],
  VERIFIED_OBSERVATION: ['OperationalLearning'],
};

/** The F1 AllowedInfluence ceiling of each type (detailed design §12.3). */
export const TYPE_ALLOWED_INFLUENCE: Readonly<Record<CognitionType, readonly AllowedInfluence[]>> = {
  UserPreference: ['RETRIEVAL', 'EXPRESSION'],
  UserDirective: ['RETRIEVAL', 'EXPRESSION', 'PLANNING'],
  ProjectDecision: ['RETRIEVAL', 'REASONING', 'PLANNING'],
  UserBelief: ['RETRIEVAL', 'REASONING'],
  WorldClaim: ['RETRIEVAL', 'REASONING'],
  OperationalLearning: ['RETRIEVAL', 'REASONING', 'PLANNING', 'EVOLUTION_INPUT'],
  ProcedureHypothesis: ['EVOLUTION_INPUT'],
};

/** The target of one explicit command, in the fixed priority order. */
export const CognitionTargetHintSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('EVIDENCE_REFS'),
      evidenceSpanIds: z.array(z.string().min(1)).min(1).max(COGNITION_TARGET_REFS_MAX),
    })
    .strict(),
  z
    .object({
      kind: z.literal('EXACT_QUOTE'),
      quote: z.string().min(1).max(COGNITION_EXACT_QUOTE_MAX_CHARS),
    })
    .strict(),
  z
    .object({
      /**
       * F1-10 direct cognition actions target one immutable current head,
       * never a statement search or a guessed evidence span. The owner fills
       * expectedRevisionId at submit time so a concurrent head move becomes
       * an explicit CAS conflict rather than a silent rebase.
       */
      kind: z.literal('COGNITION_ID'),
      cognitionId: z.string().min(1),
      requestedScope: EffectiveCognitionScopeSchema.optional(),
      scopeAgentRegistrationId: z.string().min(1).nullable().optional(),
      /** Minted only by the browser's confirmed scope dialog. */
      scopeAuthorizationBasis: z.enum(['BROWSER_SCOPE_DIALOG']).optional(),
      expectedRevisionId: z.string().min(1).optional(),
    })
    .strict(),
]);
export type CognitionTargetHint = z.infer<typeof CognitionTargetHintSchema>;

/**
 * The one domain submit input. The project is already resolved by the
 * caller (browser body or the Core-resolved cwd hint); a null project can
 * only terminate as NEEDS_SCOPE.
 */
export const CognitionSubmitRequestSchema = z
  .object({
    kind: CognitionCommandKindSchema,
    channel: CognitionChannelSchema,
    commandText: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS),
    projectId: z.string().min(1).nullable(),
    callerIdempotencyKey: z.string().min(1).max(COGNITION_CALLER_IDEMPOTENCY_KEY_MAX_CHARS),
    agentRegistrationId: z.string().min(1).nullable(),
    targetHint: CognitionTargetHintSchema.nullable(),
  })
  .strict()
  .superRefine((request, context) => {
    if ((request.channel === 'BROWSER') !== (request.agentRegistrationId === null)) {
      context.addIssue({
        code: 'custom',
        path: ['agentRegistrationId'],
        message: 'browser commands carry no agent identity; connector commands require one',
      });
    }
    const direct =
      request.kind === 'CORRECT' ||
      request.kind === 'FORGET' ||
      request.kind === 'CHANGE_SCOPE';
    if (direct && request.targetHint?.kind !== 'COGNITION_ID') {
      context.addIssue({
        code: 'custom',
        path: ['targetHint'],
        message: 'direct cognition commands require a cognition id target',
      });
    }
    if (
      request.kind === 'CHANGE_SCOPE' &&
      (request.targetHint?.kind !== 'COGNITION_ID' || request.targetHint.requestedScope === undefined)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['targetHint', 'requestedScope'],
        message: 'a scope change requires the requested effective scope',
      });
    }
    if (
      request.kind !== 'CHANGE_SCOPE' &&
      request.targetHint?.kind === 'COGNITION_ID' &&
      (request.targetHint.requestedScope !== undefined ||
        request.targetHint.scopeAgentRegistrationId !== undefined ||
        request.targetHint.scopeAuthorizationBasis !== undefined)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['targetHint', 'requestedScope'],
        message: 'only a scope change carries an effective scope',
      });
    }
    if (
      request.targetHint?.kind === 'COGNITION_ID' &&
      request.targetHint.requestedScope === 'PROJECT_AGENT' &&
      (request.targetHint.scopeAgentRegistrationId === undefined ||
        request.targetHint.scopeAgentRegistrationId === null)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['targetHint', 'scopeAgentRegistrationId'],
        message: 'a project-agent scope requires an agent registration',
      });
    }
    if (
      request.targetHint?.kind === 'COGNITION_ID' &&
      request.targetHint.requestedScope !== undefined &&
      request.targetHint.requestedScope !== 'PROJECT_AGENT' &&
      request.targetHint.scopeAgentRegistrationId !== undefined &&
      request.targetHint.scopeAgentRegistrationId !== null
    ) {
      context.addIssue({
        code: 'custom',
        path: ['targetHint', 'scopeAgentRegistrationId'],
        message: 'only a project-agent scope carries an agent registration',
      });
    }
    if (!direct && request.targetHint?.kind === 'COGNITION_ID') {
      context.addIssue({
        code: 'custom',
        path: ['targetHint'],
        message: 'evidence commands cannot target a cognition id',
      });
    }
    if (
      request.targetHint?.kind === 'COGNITION_ID' &&
      request.targetHint.scopeAuthorizationBasis !== undefined &&
      (request.channel !== 'BROWSER' || request.targetHint.requestedScope !== 'USER_GLOBAL')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['targetHint', 'scopeAuthorizationBasis'],
        message: 'only a browser-confirmed user-global scope may carry a scope authorization basis',
      });
    }
  });
export type CognitionSubmitRequest = z.infer<typeof CognitionSubmitRequestSchema>;

export interface CognitionSubmitReceipt {
  readonly commandId: string;
  readonly operationId: string;
  /** True when the idempotency key already owned a command: nothing was written. */
  readonly replayed: boolean;
}

/** The content-free command status projection (no command text on this wire). */
export interface CognitionCommandView {
  readonly commandId: string;
  readonly operationId: string;
  readonly channel: CognitionChannel;
  readonly kind: CognitionCommandKind;
  readonly state: CognitionOperationState;
  readonly projectId: string | null;
  readonly finalResult: ExplicitCommandResult | null;
  readonly finalCognitionId: string | null;
  readonly finalDetailCode: string | null;
  readonly notificationDelivered: boolean;
  readonly createdAtMs: number;
  readonly finalizedAtMs: number | null;
}

/** One resolved target span as persisted on the trigger (ids only). */
export interface CognitionTargetSpanRef {
  readonly evidenceSpanId: string;
  readonly sourceRevisionId: string;
  readonly sourceId: string;
}

/** The frozen permission facts of a started operation (no grant copies). */
export interface CognitionPermissionSnapshot {
  readonly generation: number;
  readonly matchedPermissionIds: readonly string[];
  readonly providerId: string;
  readonly profileGeneration: number;
  readonly processingLocation: 'LOCAL' | 'REMOTE';
}

/** Statement text is NFC-normalized and whitespace-collapsed before digesting. */
export function normalizeStatementText(statement: string): string {
  return statement.normalize('NFC').trim().replaceAll(/\s+/gu, ' ');
}

/**
 * The channel-independent Proposal identity (detailed design §13.2): source
 * revision + normalized span set + statement digest + type + effective scope
 * + temporal validity. Never a channel, request id or model call id.
 */
export function cognitionProposalIdentity(input: {
  readonly sourceRevisionIds: readonly string[];
  readonly evidenceSpanIds: readonly string[];
  readonly statement: string;
  readonly type: CognitionType;
  readonly effectiveScope: EffectiveCognitionScope;
  readonly scopeProjectId: string;
  readonly scopeAgentRegistrationId: string | null;
  readonly temporalValidity: 'STANDING';
}): string {
  const canonical = {
    evidenceSpanIds: [...new Set(input.evidenceSpanIds)].sort(),
    sourceRevisionIds: [...new Set(input.sourceRevisionIds)].sort(),
    statementDigest: `sha256:${createHash('sha256')
      .update(normalizeStatementText(input.statement), 'utf8')
      .digest('hex')}`,
    type: input.type,
    effectiveScope: input.effectiveScope,
    scopeProjectId: input.scopeProjectId,
    scopeAgentRegistrationId: input.scopeAgentRegistrationId,
    temporalValidity: input.temporalValidity,
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')}`;
}

// ---------------------------------------------------------------------------
// F1-06: durable distillation subjects, the relation candidate port and the
// lexical projection seam (implementation plan §11 F1-06, design §11/§13.3).
// ---------------------------------------------------------------------------

/**
 * The durable subject identity of automatic coverage. A conversation stream
 * is exactly agent + installation + native session + Project — any member
 * change opens a new stream; a file subject is exactly one source revision.
 */
export interface ConversationStreamRef {
  readonly kind: 'CONVERSATION_STREAM';
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly nativeSessionId: string;
  readonly projectId: string;
}

export interface FileDistillationRef {
  readonly kind: 'FILE_DISTILLATION';
  readonly sourceRevisionId: string;
  readonly projectId: string;
}

export type DistillationSubjectRef = ConversationStreamRef | FileDistillationRef;

/** The opaque durable key cg_distillation_states binds (never content). */
export function distillationSubjectKey(ref: DistillationSubjectRef): string {
  return ref.kind === 'CONVERSATION_STREAM'
    ? [
        'stream',
        ref.agentRegistrationId,
        ref.connectorInstallationId,
        ref.nativeSessionId,
        ref.projectId,
      ].join('\u0000')
    : ['file', ref.sourceRevisionId].join('\u0000');
}

/** Semantic dedupe candidates: at most this many, after the owner prefilter. */
export const COGNITION_RELATION_CANDIDATE_LIMIT = 8;

/**
 * One candidate query: the owner prefilter facts plus the match text.
 *
 * Two fixed modes (implementation plan §11 F1-07):
 * - the dedupe close (`scopeMatch: 'EXACT'`, concrete type): an Agent-scoped
 *   query sees only that Agent's rows, so a reinforcement target is always
 *   scope-exact at the FTS layer too;
 * - the request-time recall (`scopeMatch: 'COMPATIBLE'`, `type: null` because
 *   the model has not judged one yet): an Agent-scoped query sees that
 *   Agent's rows plus the project-wide rows, so a scoped variant (NARROWS)
 *   target is discoverable. Every recalled candidate is re-judged against
 *   the owner truth before it enters the model request.
 * A null query Agent only ever sees project-wide rows in both modes.
 * Temporal compatibility is vacuous in F1: every revision is STANDING.
 */
export interface CognitionRelationCandidateQuery {
  readonly statement: string;
  readonly type: CognitionType | null;
  readonly scopeProjectId: string;
  readonly scopeAgentRegistrationId: string | null;
  readonly scopeMatch: 'EXACT' | 'COMPATIBLE';
  readonly limit: number;
}

/** A bounded lexical candidate ref; eligibility is re-judged by the owner. */
export interface CognitionRelationCandidate {
  readonly revisionId: string;
  readonly cognitionId: string;
}

/**
 * The Cognition-owned relation candidate port (plan §5.9): implemented by the
 * Support lexical adapter, shared by the explicit and automatic paths. It
 * throws CognitionLexicalIndexStale while the projection watermark lags —
 * candidates never read a stale index, and a statement digest is never used
 * to fake semantic dedupe.
 */
export interface CognitionRelationCandidatePort {
  relationCandidates(
    query: CognitionRelationCandidateQuery,
  ): readonly CognitionRelationCandidate[];
}

/** The lexical projection lags or is broken: retry or fail closed. */
export class CognitionLexicalIndexStale extends Error {
  readonly code = 'COGNITION_LEXICAL_INDEX_STALE';

  constructor() {
    super('The cognition lexical projection is behind its watermark');
    this.name = 'CognitionLexicalIndexStale';
  }
}

/** What the Support lexical worker may index for one current revision. */
export interface CognitionLexicalProjection {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly statement: string;
  readonly type: CognitionType;
  readonly effectiveScope: EffectiveCognitionScope;
  readonly scopeProjectId: string;
  readonly scopeAgentRegistrationId: string | null;
}

/**
 * The narrow owner read the Support lexical projection consumes. A revision
 * whose basis is tombstoned, withdrawn or deleted reads as null, so a rebuild
 * never resurrects excluded content.
 */
export interface CognitionLexicalProjectionPort {
  readLexicalProjection(revisionId: string): CognitionLexicalProjection | null;
  /** Every current-head revision ref (the rebuild source). */
  listCurrentRevisionRefs(): readonly {
    readonly revisionId: string;
    readonly cognitionId: string;
  }[];
  /** Revisions whose BASIS or SUPPORT evidence belongs to one Source. */
  revisionIdsWithEvidenceInSource(sourceId: string): readonly string[];
}

/**
 * The projection receipt sink written inside the canonical Cognition commit
 * transaction (the transactional handoff of design §16.4): content-free ids
 * only, implemented by the Support lexical store.
 */
export interface CognitionLexicalReceiptSink {
  recordProjectionWork(input: {
    readonly revisionId: string;
    readonly cognitionId: string;
    readonly supersedesRevisionId: string | null;
    readonly createdAtMs: number;
  }): void;
  /**
   * The highest receipt sequence the canonical commits have written (0 when
   * none). The owner read port exposes it as the owner watermark; a Context
   * build compares it with the projection's applied watermark and fails
   * closed while the projection lags.
   */
  writtenWatermark(): number;
}

// ---------------------------------------------------------------------------
// F1-07: the CognitionReadPort (implementation plan §11 F1-07, design §9.2).
// ---------------------------------------------------------------------------

/** One current head as the read port reports it (eligibility already judged). */
export interface CurrentCognitionRevision {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly statement: string;
  readonly type: CognitionType;
  readonly effectiveScope: EffectiveCognitionScope;
  readonly scopeProjectId: string;
  readonly scopeAgentRegistrationId: string | null;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly uncertainty: 'LOW' | 'MEDIUM' | 'HIGH';
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  /** Immutable revision timestamp; Context uses it only as a stable rank tie-breaker. */
  readonly revisionCreatedAtMs: number;
  /** Source ids are Context invalidation facts, not a second provenance store. */
  readonly sourceIds: readonly string[];
}

/** Context's narrow explanation read. It receives the same current-head and
 * tombstone judgment as Context build, never direct cg_* or se_* SQL. */
export type ContextCandidateInspection =
  | { readonly kind: 'CURRENT'; readonly revision: CurrentCognitionRevision }
  | {
      readonly kind: 'EXCLUDED';
      readonly cognitionId: string;
      readonly revisionId: string | null;
      readonly reasonCode: 'EXCLUDED_RETRACTED' | 'EXCLUDED_SOURCE_DELETED';
    };

/**
 * The narrow bulk read Context (F1-08) uses to confirm current heads after
 * the lexical candidate query. `cg_cognitions.current_revision_id` is the
 * only current-head truth — there is no current projection table — and every
 * requested revision is re-judged here: a revision that is not the current
 * head of an ACTIVE cognition, is deleted, or whose basis sits behind a
 * deletion barrier simply does not come back.
 */
export interface CognitionReadPort {
  readCurrent(revisionIds: readonly string[]): readonly CurrentCognitionRevision[];
  inspectContextCandidate(revisionId: string): ContextCandidateInspection | null;
  inspectContextCognition(cognitionId: string): ContextCandidateInspection | null;
  /** The owner's commit watermark (opaque; compared with the FTS watermark). */
  currentWatermark(): string;
}

export class CognitionCommandInvalid extends Error {
  readonly code = 'COGNITION_COMMAND_INVALID';

  constructor(detail: string) {
    super(`The cognition command is invalid: ${detail}`);
    this.name = 'CognitionCommandInvalid';
  }
}

export class CognitionOperationUnknown extends Error {
  readonly code = 'COGNITION_OPERATION_UNKNOWN';

  constructor(readonly operationId: string) {
    super(`No cognition operation with id ${operationId}`);
    this.name = 'CognitionOperationUnknown';
  }
}

export class CognitionStateCorrupt extends Error {
  readonly code = 'COGNITION_STATE_CORRUPT';

  constructor() {
    super('The authoritative Cognition state is missing or invalid');
    this.name = 'CognitionStateCorrupt';
  }
}

/** executeClaim returned successfully but the owner row still holds the claim. */
export class CognitionWorkInvariantViolation extends Error {
  readonly code = 'OWNER_WORK_INVARIANT_VIOLATION';

  constructor(workId: string) {
    super(`claimed cognition operation ${workId} returned without releasing its claim`);
    this.name = 'CognitionWorkInvariantViolation';
  }
}
