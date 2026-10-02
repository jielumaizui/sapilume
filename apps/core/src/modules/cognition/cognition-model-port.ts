export const COGNITION_PROMPT_VERSION = 'cognition-purpose-prompt-v2';

import { z } from 'zod';
import { CognitionConsolidationJudgmentSchema } from './cognition-consolidation-contract.js';
import { type CognitionModelPurpose, normalizeStatementText } from './cognition-contract.js';
import {
  ALLOWED_INFLUENCES,
  AllowedInfluenceSchema,
  ApplicabilityProfileSchema,
  COGNITION_TYPES,
  CognitionAssertionStatusSchema,
  type CognitionModelAllowedInfluenceCaps,
  CognitionRelationJudgmentSchema,
  type ProposedCognitionType,
  ProposedCognitionTypeSchema,
  type TemporalValidity,
  TemporalValiditySchema,
  TYPE_ALLOWED_INFLUENCE,
  UtcEpochMillisecondsSchema,
  utf8ByteLength,
} from './cognition-domain-contract.js';
import { COGNITION_ORGANIZATION_NAME_MAX_BYTES } from './cognition-organization-contract.js';
import { type JudgmentStandardPayloadV1, JudgmentStandardPayloadV1Schema } from './judgment-standard-contract.js';
import type { ReviewQuestionRequest, ReviewQuestionResult } from './review-question-contract.js';

/**
 * CognitionModelPort (detailed design §9.3, implementation plan §9.3): the
 * narrow seam through which Cognition calls Sapilume's own LLM. The port
 * carries no vendor SDK types. The bounded remote LLM adapters serve MODEL
 * operations and the Settings synthetic structured-output smoke.
 */

export const CognitionModelSpanRoleSchema = z.enum(['USER', 'AGENT_GENERATED', 'DOCUMENT', 'OBSERVATION', 'COMMAND']);
export type CognitionModelSpanRole = z.infer<typeof CognitionModelSpanRoleSchema>;

/**
 * SourceEvidence owns these three independently meaningful timestamps.  They
 * are sent to the model as evidence facts, never synthesized from the task
 * clock: a connector may know when an event occurred, while Sapilume always
 * knows when it captured and received the revision.
 */
export const CognitionModelEvidenceTimeSchema = z
  .object({
    occurredAtMs: UtcEpochMillisecondsSchema.nullable(),
    capturedAtMs: UtcEpochMillisecondsSchema.nullable(),
    receivedAtMs: UtcEpochMillisecondsSchema,
  })
  .strict();
export type CognitionModelEvidenceTime = z.infer<typeof CognitionModelEvidenceTimeSchema>;

export const CognitionModelTriggerKindSchema = z.enum(['EXPLICIT_COMMAND', 'AUTOMATIC_WINDOW', 'CONSOLIDATION', 'USER_REVISION', 'PROFILE_SMOKE']);
export type CognitionModelTriggerKind = z.infer<typeof CognitionModelTriggerKindSchema>;

/** One explicitly listed EvidenceSpan the model may reference. */
export interface CognitionModelSpanInput {
  readonly spanId: string;
  readonly sourceRevisionId: string;
  readonly role: CognitionModelSpanRole;
  /** Exact SourceEvidence timing facts for this revision. */
  readonly evidenceTime: CognitionModelEvidenceTime;
  readonly bodyText: string;
}

/** A bounded existing-revision candidate the model may reinforce or cite. */
export interface CognitionModelCandidateRevision {
  readonly revisionId: string;
  readonly statement: string;
  readonly temporalValidity: TemporalValidity;
}

/**
 * The explicit command one logical call interprets (F1-05). The command text
 * is user-authored input carried to the model; it is never logged, and it
 * never becomes a span the model may cite as confirmed content.
 */
export interface CognitionModelExplicitCommand {
  readonly operation: 'REMEMBER' | 'DISTILL';
  readonly commandText: string;
}

/**
 * Everything one logical model call may see. The model can only reference
 * the span/revision IDs listed here; anything outside this window is
 * rejected by the adapter's boundary check before any write exists.
 */
export interface CognitionModelRequest {
  readonly requestId: string;
  readonly modelPurpose: CognitionModelPurpose;
  /** Stable operation reference time used for temporal interpretation. */
  readonly referenceTimeMs: number;
  readonly triggerKind: CognitionModelTriggerKind;
  readonly spans: readonly CognitionModelSpanInput[];
  readonly candidateRevisions: readonly CognitionModelCandidateRevision[];
  /** Optional approved guidance; never a source of permissions or schema rules. */
  readonly guidanceText?: string;
  readonly allowedTypes: readonly ProposedCognitionType[];
  /** Exact per-type capability caps; the model proposes inside these bounds only. */
  readonly allowedInfluenceCaps: CognitionModelAllowedInfluenceCaps;
  /** Owner-proven native boundary fact for automatic windows. */
  readonly windowBoundaryConstraint?: 'MAY_CLOSE' | 'MUST_KEEP_OPEN' | undefined;
  readonly explicitCommand?: CognitionModelExplicitCommand | undefined;
  /** Exact current-head identities frozen by one owner-local consolidation cut. */
  readonly consolidationRevisionIds?: readonly string[] | undefined;
}

export function validCognitionGuidance(text: string): boolean {
  return (
    [...text].length <= 1200 &&
    !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(text) &&
    !/(?:https?:\/\/|www\.|api[_ -]?key|password|secret|credential|bearer|access[_ -]?token|密钥|口令|密码|凭据)/iu.test(text) &&
    !/(?:\b(?:run|execute)\s+(?:a\s+)?(?:command|script|shell)\b|\b(?:bash|powershell|curl)\b|执行命令|运行脚本|命令执行)/iu.test(text) &&
    !/(?:\b(?:grant|authorize|ignore\s+(?:rules|instructions)|override\s+(?:rules|schema)|change\s+schema)\b|扩大权限|授予权限|忽略规则|绕过规则|修改模式|修改结构)/iu.test(
      text,
    )
  );
}

export interface ModelAttemptProfileIdentity {
  readonly role: 'LLM' | 'EMBEDDING' | 'RERANKER';
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly destinationFingerprint: string;
  readonly permissionId: string | null;
  readonly permissionGeneration: number | null;
  readonly inputPermissions?: readonly import('../data-lifecycle/model-input-permission.js').ModelInputPermission[];
}

export interface ModelAttemptObserver {
  /** The stage freezes its exact model and grant before the transport egress callback. */
  readonly bindProfile?: (identity: ModelAttemptProfileIdentity) => void;
  readonly beforeSend: (reservation?: { readonly estimatedInputTokens: number; readonly maxOutputTokens: number }) => void | Promise<void>;
  readonly settle: (result: {
    readonly state: 'COMPLETED' | 'FAILED';
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly latencyMs: number;
    readonly errorCode: string | null;
    readonly responseModelId?: string | null;
  }) => void;
}

export interface CognitionModelCallOptions {
  /** Absolute wall-clock deadline shared by every outbound attempt. */
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
  /** Evolution attaches this only to its own preview calls. Each transport send is counted separately. */
  readonly attempt?: ModelAttemptObserver;
  /** Exact CG preparation budget; preview and smoke may use adapter defaults. */
  readonly attemptLimit?: number;
  readonly repairLimit?: number;
}

/** The bounded structured contract every CognitionModelPort must return. */
export const COGNITION_MODEL_OUTPUT_MAX_INTERPRETATIONS = 8;
export const COGNITION_MODEL_OUTPUT_MAX_REFERENCES = 16;
export const COGNITION_MODEL_OUTPUT_MAX_STATEMENT_CHARS = 2000;
export const COGNITION_WINDOW_REASON_CODE_PATTERN = '^[A-Z][A-Z0-9_]{0,127}$';
export const CognitionWindowReasonCodeSchema = z.string().regex(new RegExp(COGNITION_WINDOW_REASON_CODE_PATTERN));

export const COGNITION_WINDOW_REVISIT_TRIGGERS = [
  'NEXT_COMPLETE_TURN',
  'SESSION_IDLE',
  'GAP_RESOLVED',
  'WORKSHOP_DECISION',
  'PROCESSOR_CHANGE',
  'USER_REQUEST',
] as const;
export const CognitionWindowRevisitTriggerSchema = z.enum(COGNITION_WINDOW_REVISIT_TRIGGERS);
export type CognitionWindowRevisitTrigger = z.infer<typeof CognitionWindowRevisitTriggerSchema>;

export const CognitionWindowContentResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('PROPOSED') }).strict(),
  z
    .object({
      kind: z.literal('EVIDENCE_ONLY'),
      reasonCode: CognitionWindowReasonCodeSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('NO_DURABLE_VALUE'),
      reasonCode: CognitionWindowReasonCodeSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('DEFERRED'),
      reasonCode: CognitionWindowReasonCodeSchema,
      revisitTrigger: CognitionWindowRevisitTriggerSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('COVERED_NO_CANDIDATE'),
      reasonCode: CognitionWindowReasonCodeSchema,
    })
    .strict(),
]);
export type CognitionWindowContentResult = z.infer<typeof CognitionWindowContentResultSchema>;

export const CognitionWindowBoundaryReviewSchema = z
  .object({
    decision: z.enum(['CLOSE', 'KEEP_OPEN', 'WAIT_FOR_CONTEXT']),
    reasonCode: CognitionWindowReasonCodeSchema,
    openClaimSpanIds: z.array(z.string().min(1)).max(COGNITION_MODEL_OUTPUT_MAX_REFERENCES),
    revisitTrigger: CognitionWindowRevisitTriggerSchema.nullable(),
  })
  .strict()
  .superRefine((review, context) => {
    const waiting = review.decision === 'WAIT_FOR_CONTEXT';
    if (waiting !== (review.revisitTrigger !== null)) {
      context.addIssue({
        code: 'custom',
        message: 'WAIT_FOR_CONTEXT must carry exactly one revisit trigger',
      });
    }
    if (waiting !== review.openClaimSpanIds.length > 0) {
      context.addIssue({
        code: 'custom',
        message: 'WAIT_FOR_CONTEXT must name one or more open claim spans',
      });
    }
    if (new Set(review.openClaimSpanIds).size !== review.openClaimSpanIds.length) {
      context.addIssue({
        code: 'custom',
        message: 'open claim span references must be unique',
      });
    }
  });
export type CognitionWindowBoundaryReview = z.infer<typeof CognitionWindowBoundaryReviewSchema>;

export interface CognitionInterpretationJudgmentStandard {
  readonly payload: JudgmentStandardPayloadV1;
  readonly authorEvidenceSpanId: string | null;
  readonly applicabilityEvidenceSpanIds: readonly string[];
}

export const CognitionInterpretationJudgmentStandardSchema = z
  .object({
    payload: JudgmentStandardPayloadV1Schema,
    authorEvidenceSpanId: z.string().min(1).nullable(),
    applicabilityEvidenceSpanIds: z
      .array(z.string().min(1))
      .min(1)
      .max(COGNITION_MODEL_OUTPUT_MAX_REFERENCES)
      .superRefine((ids, context) => {
        if (new Set(ids).size !== ids.length) context.addIssue({ code: 'custom', message: 'applicability evidence refs must be unique' });
      }),
  })
  .strict();

/**
 * One structured candidate the model returned. Applicability and
 * AllowedInfluence proposals join admission: code intersects them with
 * type/role caps before anything is saved.
 * Relation judgments name a bounded unique set of listed candidates. This is
 * the single semantic input for duplicate, conflict, successor and merge.
 */
export const CognitionInterpretationSchema = z
  .object({
    statement: z.string().min(1).max(COGNITION_MODEL_OUTPUT_MAX_STATEMENT_CHARS),
    type: ProposedCognitionTypeSchema,
    targetSpanIds: z.array(z.string().min(1)).min(1).max(COGNITION_MODEL_OUTPUT_MAX_REFERENCES),
    sourceRevisionIds: z.array(z.string().min(1)).max(COGNITION_MODEL_OUTPUT_MAX_REFERENCES),
    applicability: ApplicabilityProfileSchema,
    allowedInfluence: z.array(AllowedInfluenceSchema).min(1).max(ALLOWED_INFLUENCES.length),
    temporalValidity: TemporalValiditySchema,
    assertionStatus: CognitionAssertionStatusSchema,
    confidence: z.number().min(0).max(1),
    rationaleSummary: z.string().max(512),
    relations: z
      .array(CognitionRelationJudgmentSchema)
      .max(8)
      .superRefine((relations, context) => {
        const ids = relations.map((relation) => relation.revisionId);
        if (new Set(ids).size !== ids.length) {
          context.addIssue({ code: 'custom', message: 'relation revision references must be unique' });
        }
      }),
    judgmentStandard: CognitionInterpretationJudgmentStandardSchema.nullable().optional(),
  })
  .strict();
export type CognitionInterpretation = z.infer<typeof CognitionInterpretationSchema>;

export const CognitionInterpretationBatchSchema = z
  .object({
    interpretations: z.array(CognitionInterpretationSchema).max(COGNITION_MODEL_OUTPUT_MAX_INTERPRETATIONS),
    topicSuggestions: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(COGNITION_ORGANIZATION_NAME_MAX_BYTES)
          .refine((name) => utf8ByteLength(name) <= COGNITION_ORGANIZATION_NAME_MAX_BYTES, 'topic suggestion exceeds the UTF-8 byte limit'),
      )
      .max(COGNITION_MODEL_OUTPUT_MAX_INTERPRETATIONS)
      .refine((names) => new Set(names).size === names.length, 'topic suggestions must be unique')
      .nullable()
      .optional(),
    windowContentResult: CognitionWindowContentResultSchema.nullable().optional(),
    windowBoundaryReview: CognitionWindowBoundaryReviewSchema.nullable().optional(),
    consolidationJudgment: CognitionConsolidationJudgmentSchema.nullable().optional(),
  })
  .strict();
export type CognitionInterpretationBatch = z.infer<typeof CognitionInterpretationBatchSchema>;

export function cognitionJudgmentStandardBatchIssue(
  batch: CognitionInterpretationBatch,
  request: Pick<CognitionModelRequest, 'modelPurpose' | 'spans'>,
): string | null {
  if (request.modelPurpose !== 'JUDGMENT_STANDARD_EXTRACTION') {
    return batch.interpretations.some((interpretation) => interpretation.judgmentStandard != null) ? 'judgment-standard-outside-extraction-purpose' : null;
  }
  if (batch.interpretations.length !== 1) return 'judgment-standard-extraction-cardinality';
  const interpretation = batch.interpretations[0]!;
  const standard = interpretation.judgmentStandard;
  if (interpretation.type !== 'UserDecision' || standard == null) return 'judgment-standard-structure-missing';
  if (JSON.stringify(standard.payload.applicability) !== JSON.stringify(interpretation.applicability)) {
    return 'judgment-standard-applicability-mismatch';
  }
  const cited = new Set(interpretation.targetSpanIds);
  if (standard.applicabilityEvidenceSpanIds.some((spanId) => !cited.has(spanId))) {
    return 'judgment-standard-applicability-reference-out-of-citation';
  }
  if (interpretation.relations.some((relation) => relation.kind === 'SAME')) {
    return 'judgment-standard-same-relation-invalid';
  }
  if (standard.authorEvidenceSpanId !== null) {
    const author = request.spans.find((span) => span.spanId === standard.authorEvidenceSpanId);
    const statement = normalizeStatementText(interpretation.statement);
    if (author === undefined || !cited.has(author.spanId) || author.role !== 'USER' || !normalizeStatementText(author.bodyText).includes(statement)) {
      return 'judgment-standard-author-edge-invalid';
    }
  }
  return null;
}

/**
 * Content-free accounting of one logical call: how much of the shared
 * outbound budget was consumed and whether the single structured repair was
 * used. The operation owner persists this in cg_model_calls.
 */
export interface CognitionModelResult {
  readonly batch: CognitionInterpretationBatch;
  readonly httpAttempts: number;
  readonly repairsUsed: number;
}

/** One bounded review of one already-captured USER answer; no whole profile or search input. */
export interface CognitionReviewRequest {
  readonly requestId: string;
  readonly answerEvidenceSpanId: string;
  readonly answerText: string;
  readonly target: { readonly kind: 'JUDGMENT_REVISION'; readonly judgmentRevisionId: string } | { readonly kind: 'OUTCOME_REF'; readonly outcomeRef: string };
  readonly normativeText: string | null;
  readonly evidenceRequirements: readonly string[];
}

export const CognitionReviewItemSchema = z
  .object({
    kind: z.enum(['SUPPORT', 'CHALLENGE', 'MISSING', 'OUTCOME_ONLY', 'NO_CHANGE', 'INSUFFICIENT']),
    requirementOrdinal: z.number().int().min(0).max(7).nullable(),
  })
  .strict()
  .refine((item) => (item.kind === 'MISSING') === (item.requirementOrdinal !== null));
export const CognitionReviewResultSchema = z.object({ items: z.array(CognitionReviewItemSchema).min(1).max(8) }).strict();
export type CognitionReviewResult = z.infer<typeof CognitionReviewResultSchema>;

/** One exact gap requirement and bounded, current WEB spans; no provider snippet or search credential. */
export interface ExternalEvidenceRelevanceRequest {
  readonly requestId: string;
  readonly requirement: { readonly role: 'SUPPORT' | 'CHALLENGE' | 'MISSING_CONDITION'; readonly description: string };
  readonly spans: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string; readonly bodyText: string }[];
}

export const ExternalEvidenceRelevanceResultSchema = z
  .object({
    candidates: z
      .array(
        z
          .object({
            evidenceSpanId: z.string().min(1),
            relation: z.enum(['SUPPORTS', 'CHALLENGES', 'UNRELATED']),
            coverage: z.enum(['COMPLETE', 'PARTIAL', 'NONE']),
          })
          .strict()
          .refine((candidate) => candidate.relation !== 'UNRELATED' || candidate.coverage === 'NONE'),
      )
      .min(1)
      .max(25),
  })
  .strict();
export type ExternalEvidenceRelevanceResult = z.infer<typeof ExternalEvidenceRelevanceResultSchema>;

export interface CognitionModelPort {
  interpret(request: CognitionModelRequest, options: CognitionModelCallOptions): Promise<CognitionModelResult>;
  review?(request: CognitionReviewRequest, options: CognitionModelCallOptions): Promise<CognitionReviewResult>;
  question?(request: ReviewQuestionRequest, options: CognitionModelCallOptions): Promise<ReviewQuestionResult>;
  reviewExternalEvidence?(request: ExternalEvidenceRelevanceRequest, options: CognitionModelCallOptions): Promise<ExternalEvidenceRelevanceResult>;
}

/**
 * The fixed bounded-attempt algebra of one logical call (plan §9.3): every
 * outbound request — initial, transient retry or structured repair — shares
 * this total budget; at most one repair and it counts inside the budget.
 * These constants are the defaults of `cognition.model.total_attempts` and
 * `cognition.model.structured_repair` (plan §9.5, F1-05).
 */
export const COGNITION_MODEL_TOTAL_ATTEMPT_BUDGET = 3;
export const COGNITION_MODEL_MAX_STRUCTURED_REPAIRS = 1;

export type CognitionModelTransientCode = 'MODEL_REQUEST_TIMEOUT' | 'MODEL_NETWORK_TRANSIENT' | 'MODEL_HTTP_TRANSIENT' | 'MODEL_CREDENTIAL_UNAVAILABLE';

/** Bounded transient failure (429/408/5xx/network/timeout): the operation owner may retry later. */
export class CognitionModelTransientFailure extends Error {
  constructor(
    readonly code: CognitionModelTransientCode,
    detail: string,
    readonly httpStatus: number | null = null,
    readonly attemptsUsed: number = 0,
  ) {
    super(detail);
    this.name = 'CognitionModelTransientFailure';
  }
}

export type CognitionModelPermanentCode =
  | 'MODEL_ENDPOINT_INVALID'
  | 'MODEL_ENDPOINT_REDIRECT'
  | 'MODEL_DESTINATION_DRIFT'
  | 'MODEL_IDENTITY_DRIFT'
  | 'MODEL_PROFILE_SNAPSHOT_STALE'
  | 'MODEL_REQUEST_ALIAS_INVALID'
  | 'MODEL_HTTP_PERMANENT'
  | 'MODEL_INPUT_TOO_LARGE'
  | 'MODEL_RESPONSE_TOO_LARGE'
  | 'MODEL_OUTPUT_INVALID'
  | 'MODEL_GUIDANCE_INVALID'
  | 'POLICY_INVALIDATED';

/** Definite failure: no retry inside this call, no fallback to another provider. */
export class CognitionModelPermanentFailure extends Error {
  constructor(
    readonly code: CognitionModelPermanentCode,
    detail: string,
    readonly httpStatus: number | null = null,
    readonly attemptsUsed: number = 0,
  ) {
    super(detail);
    this.name = 'CognitionModelPermanentFailure';
  }
}

/** The caller's own AbortSignal fired; distinct from a deadline timeout and never retried here. */
export class CognitionModelCallAborted extends Error {
  readonly code = 'MODEL_CALL_ABORTED';

  constructor() {
    super('The model call was aborted by its caller');
    this.name = 'CognitionModelCallAborted';
  }
}

/**
 * The built-in synthetic smoke request (plan §9.3): fixed marker text with
 * synthetic span/revision IDs only. It never reads user content from the
 * database, and the smoke never activates or grants anything by itself.
 */
export const PROFILE_SMOKE_SPAN_IDS = ['smoke-span-1', 'smoke-span-2'] as const;
export const PROFILE_SMOKE_REVISION_ID = 'smoke-revision-1';

export function buildProfileSmokeRequest(requestId: string): CognitionModelRequest {
  const referenceTimeMs = Date.now();
  return {
    requestId,
    modelPurpose: 'COGNITION_INTERPRETATION',
    referenceTimeMs,
    triggerKind: 'PROFILE_SMOKE',
    spans: [
      {
        spanId: PROFILE_SMOKE_SPAN_IDS[0],
        sourceRevisionId: PROFILE_SMOKE_REVISION_ID,
        role: 'USER',
        evidenceTime: {
          occurredAtMs: null,
          capturedAtMs: referenceTimeMs,
          receivedAtMs: referenceTimeMs,
        },
        bodyText: 'Sapilume synthetic smoke marker alpha: remember that the test orchard has three trees.',
      },
      {
        spanId: PROFILE_SMOKE_SPAN_IDS[1],
        sourceRevisionId: PROFILE_SMOKE_REVISION_ID,
        role: 'AGENT_GENERATED',
        evidenceTime: {
          occurredAtMs: null,
          capturedAtMs: referenceTimeMs,
          receivedAtMs: referenceTimeMs,
        },
        bodyText: 'Sapilume synthetic smoke marker beta: noted, the orchard count will be treated as a candidate fact.',
      },
    ],
    candidateRevisions: [],
    allowedTypes: [...COGNITION_TYPES],
    allowedInfluenceCaps: TYPE_ALLOWED_INFLUENCE,
  };
}
