import {
  COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS,
  COGNITION_COMMAND_TARGET_REFS_MAX,
  COGNITION_COMMAND_TEXT_MAX_CHARS,
  type CognitionCommandKind,
  CognitionCommandKindSchema,
  refineCognitionCommandIntent,
} from '@sapilume/contracts/cognition-command-contract';
import { z } from 'zod';
import type { DataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { EvidenceRole } from '../source-evidence/source-evidence-contract.js';
import { SourceHookConversationCutSchema } from '../source-evidence/source-hook-conversation-cut-contract.js';
import type { AllowedInfluence, ApplicabilityProfile, CognitionType, ProposedCognitionType, TemporalValidity } from './cognition-domain-contract.js';

export { TYPE_ALLOWED_INFLUENCE } from './cognition-domain-contract.js';

/**
 * Cognition domain contract (F1-05, detailed design §9/§10/§12/§13). The
 * explicit command pipeline — browser route and Agent-adapter detected intent —
 * enters through the one `Cognition.submit`; channel and request ids never enter
 * the proposal identity, so concurrent adapter channels converge instead of
 * duplicating a cognition.
 */

export const CognitionChannelSchema = z.enum(['BROWSER', 'MCP', 'HOOK']);
export type CognitionChannel = z.infer<typeof CognitionChannelSchema>;

export { type CognitionCommandKind, CognitionCommandKindSchema };

/** The global cognition operation state machine. */
export const CognitionOperationStateSchema = z.enum([
  'received',
  'waiting_for_evidence',
  'target_resolved',
  'interpreting',
  'retry_pending',
  'applying',
  'completed',
  'needs_target',
  'blocked_model_setup',
  'blocked_permission',
  'conflict',
  'failed',
  'discarded_deleted_generation',
  'discarded_by_restore',
]);
export type CognitionOperationState = z.infer<typeof CognitionOperationStateSchema>;

export const COGNITION_TERMINAL_STATES = [
  'completed',
  'needs_target',
  'blocked_model_setup',
  'blocked_permission',
  'conflict',
  'failed',
  'discarded_deleted_generation',
  'discarded_by_restore',
] as const;
export type CognitionTerminalState = (typeof COGNITION_TERMINAL_STATES)[number];

/** The fixed final ExplicitCommandResult set (detailed design §10.2). */
export const ExplicitCommandResultSchema = z.enum([
  'SAVED',
  'SAVED_WITH_LIMITS',
  'NO_CHANGE',
  'NEEDS_TARGET',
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
  blocked_model_setup: 'MODEL_SETUP_REQUIRED',
  blocked_permission: 'MODEL_PERMISSION_REQUIRED',
  conflict: 'CONFLICT_RETRY_REQUIRED',
  discarded_deleted_generation: 'REFUSED',
  discarded_by_restore: 'REFUSED',
  failed: 'FAILED',
} as const satisfies Record<Exclude<CognitionTerminalState, 'completed'>, ExplicitCommandResult>;

/** The version stamped on every trigger this processor produces. */
export const COGNITION_PROCESSOR_VERSION = 'global-explicit-cognition-v1';

/** The version stamped on automatic coverage work (F1-06). */
export const COGNITION_AUTOMATIC_PROCESSOR_VERSION = 'global-automatic-coverage-v1';

/** Explicit commands outrank every later lane user (F1-06 file/automatic). */
export const COGNITION_EXPLICIT_COMMAND_PRIORITY = 100;

/** The fixed MODEL priority ladder (detailed design §16.2): explicit command
 * > manual file > automatic conversation. Higher priority never preempts a
 * started request; it only decides the next claim. */
export const COGNITION_MANUAL_FILE_PRIORITY = 50;
export const COGNITION_AUTOMATIC_WINDOW_PRIORITY = 10;
/** Closed-episode consolidation is bounded background work below live coverage. */
export const COGNITION_CONSOLIDATION_PRIORITY = 5;

/** `WAITING_FOR_EVIDENCE` is bounded at 30 seconds (implementation plan §11 F1-05). */
export const COGNITION_EVIDENCE_WAIT_MAX_MS = 30_000;

export const COGNITION_INTERPRETATION_MODEL_PURPOSE = 'COGNITION_INTERPRETATION' as const;
export const COGNITION_CONSOLIDATION_MODEL_PURPOSE = 'COGNITION_CONSOLIDATION' as const;
export const JUDGMENT_STANDARD_EXTRACTION_MODEL_PURPOSE = 'JUDGMENT_STANDARD_EXTRACTION' as const;
export const CognitionOperationKindSchema = z.enum(['INTERPRETATION', 'CONSOLIDATION']);
export type CognitionOperationKind = z.infer<typeof CognitionOperationKindSchema>;
export const CognitionModelPurposeSchema = z.enum([
  COGNITION_INTERPRETATION_MODEL_PURPOSE,
  COGNITION_CONSOLIDATION_MODEL_PURPOSE,
  JUDGMENT_STANDARD_EXTRACTION_MODEL_PURPOSE,
]);
export type CognitionModelPurpose = z.infer<typeof CognitionModelPurposeSchema>;

/** Wire/domain bounds of one explicit command. */
export { COGNITION_COMMAND_TEXT_MAX_CHARS };
export const COGNITION_EXACT_QUOTE_MAX_CHARS = COGNITION_COMMAND_TEXT_MAX_CHARS;
export const COGNITION_TARGET_REFS_MAX = COGNITION_COMMAND_TARGET_REFS_MAX;
export const COGNITION_CALLER_IDEMPOTENCY_KEY_MAX_CHARS = COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS;

/** The trigger kinds of Cognition work (detailed design §9.1). */
export const CognitionTriggerKindSchema = z.enum(['EXPLICIT_COMMAND', 'AUTOMATIC_WINDOW', 'USER_REVISION']);
export type CognitionTriggerKind = z.infer<typeof CognitionTriggerKindSchema>;

export const CognitionAssertionSchema = z.enum(['USER_CONFIRMED', 'AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED']);
/**
 * The type cap of one Evidence role (detailed design §13.1). An explicit
 * user command is the user confirmation that lets USER and AGENT_GENERATED
 * evidence reach user types; file content stays DOCUMENT data and can never
 * become a UserDirective, and F1 has no verified-observation chain, so
 * OperationalLearning is unreachable.
 */
export const SOURCE_ROLE_ALLOWED_TYPES: Readonly<Record<EvidenceRole, readonly ProposedCognitionType[]>> = {
  USER: ['UserPreference', 'UserDirective', 'UserDecision', 'UserBelief', 'WorldClaim', 'ProcedureHypothesis'],
  AGENT_GENERATED: ['UserPreference', 'UserDirective', 'UserDecision', 'UserBelief', 'WorldClaim', 'ProcedureHypothesis'],
  DOCUMENT: ['WorldClaim', 'ProcedureHypothesis'],
  OBSERVATION: ['OperationalLearning'],
  COMMAND: ['UserPreference', 'UserDirective', 'UserDecision', 'UserBelief', 'WorldClaim', 'OperationalLearning', 'ProcedureHypothesis'],
};

/** The target of one explicit command, in the fixed priority order. */
export const CognitionTargetHintSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('HOOK_CONVERSATION_CUT'), cut: SourceHookConversationCutSchema }).strict(),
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
       * never a statement search or a guessed evidence span. An explicit
       * expectedRevisionId is preserved; only its omission on first submission
       * captures the current visible head. Replay uses the accepted target.
       */
      kind: z.literal('COGNITION_ID'),
      cognitionId: z.string().min(1),
      expectedRevisionId: z.string().min(1).optional(),
    })
    .strict(),
]);
export type CognitionTargetHint = z.infer<typeof CognitionTargetHintSchema>;

/** An internal durable Hook cut cannot be supplied as a browser or MCP target. */
export function cognitionHookTargetAllowed(request: {
  readonly kind: CognitionCommandKind;
  readonly channel: CognitionChannel;
  readonly agentRegistrationId: string | null;
  readonly targetHint: CognitionTargetHint | null;
}): boolean {
  return (
    request.targetHint?.kind !== 'HOOK_CONVERSATION_CUT' ||
    (request.channel === 'HOOK' &&
      (request.kind === 'REMEMBER' || request.kind === 'DISTILL') &&
      request.agentRegistrationId === request.targetHint.cut.agentRegistrationId)
  );
}

function refineCognitionSubmitRequest(
  request: {
    readonly kind: CognitionCommandKind;
    readonly channel: CognitionChannel;
    readonly agentRegistrationId: string | null;
    readonly targetHint: CognitionTargetHint | null;
    readonly useForEvolution: boolean;
    readonly modelPurpose: CognitionModelPurpose;
  },
  context: z.RefinementCtx,
): void {
  const target = request.targetHint;
  if (!cognitionHookTargetAllowed(request)) {
    context.addIssue({ code: 'custom', path: ['targetHint'], message: 'conversation cuts require the matching native Hook REMEMBER or DISTILL command' });
  }
  refineCognitionCommandIntent(
    {
      operation: request.kind,
      evidenceRefs: target?.kind === 'EVIDENCE_REFS' ? target.evidenceSpanIds : null,
      exactQuote: target?.kind === 'EXACT_QUOTE' ? target.quote : null,
      cognitionId: target?.kind === 'COGNITION_ID' ? target.cognitionId : null,
    },
    context,
  );
  if ((request.channel === 'BROWSER') !== (request.agentRegistrationId === null)) {
    context.addIssue({
      code: 'custom',
      path: ['agentRegistrationId'],
      message: 'browser commands carry no agent identity; connector commands require one',
    });
  }
  if (request.useForEvolution && (request.kind !== 'CORRECT' || request.channel !== 'BROWSER')) {
    context.addIssue({ code: 'custom', path: ['useForEvolution'], message: 'only an explicit browser correction may enter an improvement cut' });
  }
  if (
    request.modelPurpose === JUDGMENT_STANDARD_EXTRACTION_MODEL_PURPOSE &&
    (request.channel !== 'BROWSER' || request.kind !== 'DISTILL' || request.targetHint?.kind !== 'EVIDENCE_REFS')
  ) {
    context.addIssue({
      code: 'custom',
      path: ['modelPurpose'],
      message: 'judgment-standard extraction requires a browser DISTILL command with exact evidence refs',
    });
  }
  if (request.modelPurpose === COGNITION_CONSOLIDATION_MODEL_PURPOSE) {
    context.addIssue({ code: 'custom', path: ['modelPurpose'], message: 'explicit commands cannot request consolidation' });
  }
}

/**
 * The one global domain submit input. Applicability is interpreted by
 * Cognition and cannot create a permission or a second cognition space.
 */
export const CognitionSubmitRequestSchema = z
  .object({
    kind: CognitionCommandKindSchema,
    channel: CognitionChannelSchema,
    commandText: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS),
    callerIdempotencyKey: z.string().min(1).max(COGNITION_CALLER_IDEMPOTENCY_KEY_MAX_CHARS),
    agentRegistrationId: z.string().min(1).nullable(),
    targetHint: CognitionTargetHintSchema.nullable(),
    useForEvolution: z.boolean().default(false),
    modelPurpose: CognitionModelPurposeSchema.default(COGNITION_INTERPRETATION_MODEL_PURPOSE),
  })
  .strict()
  .superRefine(refineCognitionSubmitRequest);
export type CognitionSubmitRequest = z.input<typeof CognitionSubmitRequestSchema>;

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

/**
 * The frozen permission and destination facts of a started operation. New
 * work is REMOTE-only and binds the exact model capability that received the
 * grant. LOCAL remains readable solely as an immutable pre-P2 historical
 * fact; migration 0014 terminalizes every non-terminal LOCAL operation.
 */
export type CognitionPermissionSnapshot =
  | {
      readonly contractVersion: 2 | 3;
      readonly inputPermissions?: readonly import('../data-lifecycle/model-input-permission.js').ModelInputPermission[] | undefined;
      readonly permissionId: string;
      readonly permissionGeneration: number;
      readonly permissionScope: DataUseScope;
      readonly modelRole: 'LLM';
      readonly modelPurpose: CognitionModelPurpose;
      readonly providerId: string;
      readonly profileGeneration: number;
      readonly processingLocation: 'REMOTE';
      readonly destinationFingerprint: string;
      readonly capabilityFingerprint: string;
    }
  | {
      /** Immutable pre-0015 REMOTE history; non-terminal rows are migrated closed. */
      readonly generation: number;
      readonly matchedPermissionIds: readonly string[];
      readonly providerId: string;
      readonly profileGeneration: number;
      readonly processingLocation: 'REMOTE';
      readonly destinationFingerprint: string;
      readonly capabilityFingerprint: string;
    }
  | {
      readonly generation: number;
      readonly matchedPermissionIds: readonly string[];
      readonly providerId: string;
      readonly profileGeneration: number;
      readonly processingLocation: 'LOCAL';
    };

/** Statement text is NFC-normalized and whitespace-collapsed before digesting. */
export function normalizeStatementText(statement: string): string {
  return statement.normalize('NFC').trim().replaceAll(/\s+/gu, ' ');
}

// ---------------------------------------------------------------------------
// F1-06: durable distillation subjects, the relation candidate port and the
// lexical projection seam (implementation plan §11 F1-06, design §11/§13.3).
// ---------------------------------------------------------------------------

/**
 * The durable subject identity of automatic coverage. A conversation stream
 * is exactly agent + installation + native session — any member
 * change opens a new stream; a file subject is exactly one source revision.
 */
export interface ConversationStreamRef {
  readonly kind: 'CONVERSATION_STREAM';
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly nativeSessionId: string;
}

export interface FileDistillationRef {
  readonly kind: 'FILE_DISTILLATION';
  readonly sourceRevisionId: string;
}

export type DistillationSubjectRef = ConversationStreamRef | FileDistillationRef;

/** The opaque durable key cg_distillation_states binds (never content). */
export function distillationSubjectKey(ref: DistillationSubjectRef): string {
  return ref.kind === 'CONVERSATION_STREAM'
    ? ['stream', ref.agentRegistrationId, ref.connectorInstallationId, ref.nativeSessionId].join('\u0000')
    : ['file', ref.sourceRevisionId].join('\u0000');
}

/** Semantic dedupe candidates: at most this many, after the owner prefilter. */
export const COGNITION_RELATION_CANDIDATE_LIMIT = 8;

/**
 * One candidate query: the owner prefilter facts plus the match text.
 *
 * Global lexical recall has no visibility scope. Concrete type narrows the
 * dedupe close; a null type supports request-time recall before the model has
 * judged one. Every candidate is re-judged against owner truth before it
 * enters the model request.
 * Temporal compatibility is structural equality: a candidate with a
 * different validity interval is never a semantic-reinforcement target.
 */
export interface CognitionLexicalCandidateQuery {
  readonly statement: string;
  readonly type: CognitionType | null;
  readonly limit: number;
}

/** A bounded lexical candidate ref; eligibility is re-judged by the owner. */
export interface CognitionLexicalCandidateRef {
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
export interface CognitionLexicalCandidatePort {
  relationCandidates(query: CognitionLexicalCandidateQuery): readonly CognitionLexicalCandidateRef[];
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
  readonly applicability: ApplicabilityProfile;
  readonly temporalValidity: TemporalValidity;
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
}

/**
 * The projection receipt sink written inside the canonical Cognition commit
 * transaction (the transactional handoff of design §16.4): content-free ids
 * only, implemented by the Support lexical store.
 */
export interface CognitionLexicalProjectionWork {
  readonly revisionId: string;
  readonly cognitionId: string;
  readonly supersedesRevisionId: string | null;
  readonly createdAtMs: number;
}

export interface CognitionLexicalReceiptSink {
  recordProjectionWork(input: CognitionLexicalProjectionWork): void;
  /** One cascade commit removes many old rows but advances the Cognition owner exactly once. */
  recordRetractionBatch(input: { readonly operationId: string; readonly previousRevisionIds: readonly string[]; readonly createdAtMs: number }): void;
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
  readonly applicability: ApplicabilityProfile;
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly temporalValidity: TemporalValidity;
  readonly uncertainty: number;
  readonly assertion: 'USER_CONFIRMED' | 'AUTO_DERIVED' | 'SOURCE_ASSERTED_UNVERIFIED';
  readonly provenanceHealth: 'HEALTHY' | 'DEGRADED' | 'MISSING';
  readonly conflictNotice: 'CONFLICTING_CURRENT_COGNITION' | null;
  /** Immutable revision timestamp; Context uses it only as a stable rank tie-breaker. */
  readonly revisionCreatedAtMs: number;
  /** Source ids are Context invalidation facts, not a second provenance store. */
  readonly sourceIds: readonly string[];
  /** Immutable Cognition-owned links. SourceEvidence remains the owner of the
   * referenced span, coordinates, quote and current readability. */
  readonly evidenceRefs: readonly {
    readonly evidenceSpanId: string;
    readonly sourceRevisionId: string;
    readonly linkRole: 'BASIS' | 'COMMENT' | 'CONTEXT' | 'RELATION';
    readonly ordinal: number;
  }[];
}

/**
 * Context's bulk current-head read for retrieval and explanation, without
 * direct cg_* or se_* SQL. `cg_cognitions.current_revision_id` is the
 * only current-head truth — there is no current projection table — and every
 * requested revision is re-judged here: a revision that is not the current
 * head of an ACTIVE cognition, is deleted, or whose basis sits behind a
 * deletion barrier simply does not come back.
 */
export interface CognitionReadPort {
  readCurrent(revisionIds: readonly string[]): readonly CurrentCognitionRevision[];
}

export class CognitionCommandInvalid extends Error {
  readonly code = 'COGNITION_COMMAND_INVALID';

  constructor(detail: string) {
    super(`The cognition command is invalid: ${detail}`);
    this.name = 'CognitionCommandInvalid';
  }
}

export class CognitionCommandReplayConflict extends Error {
  readonly code = 'COGNITION_COMMAND_IDEMPOTENCY_CONFLICT';

  constructor() {
    super('The caller or input changed for this cognition command idempotency key');
    this.name = 'CognitionCommandReplayConflict';
  }
}

export class CognitionTargetBusy extends Error {
  readonly code = 'COGNITION_TARGET_BUSY';

  constructor(readonly cognitionId: string) {
    super(`Cognition ${cognitionId} already has a non-terminal direct command`);
    this.name = 'CognitionTargetBusy';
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
