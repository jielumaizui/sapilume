import { z } from 'zod';
import {
  ConfigurationRevisionConflict,
  ConfigurationValueInvalid,
  type ConfigurationStore,
} from '../../application/configuration-store.js';

export { ConfigurationRevisionConflict };

/**
 * CognitionModelPort (detailed design §9.3, implementation plan §9.3): the
 * narrow seam through which Cognition calls Sapilume's own LLM. The port
 * carries no vendor SDK types; the first production implementation is the
 * bounded OpenAI-compatible HTTP adapter. F1-04's first real consumer is the
 * Settings synthetic structured-output smoke; MODEL operations join with
 * F1-05.
 */

/** Final Hive types. ProcedureHypothesis is proposal-only Workshop state. */
export const CognitionTypeSchema = z.enum([
  'UserPreference',
  'UserDirective',
  'UserDecision',
  'UserBelief',
  'WorldClaim',
  'OperationalLearning',
]);
export type CognitionType = z.infer<typeof CognitionTypeSchema>;
export const COGNITION_TYPES = CognitionTypeSchema.options;

export const ProposedCognitionTypeSchema = z.enum([
  ...CognitionTypeSchema.options,
  'ProcedureHypothesis',
]);
export type ProposedCognitionType = z.infer<typeof ProposedCognitionTypeSchema>;

const ApplicabilityDimensionSchema = z.string().trim().min(1).max(128);
export const ApplicabilityProfileSchema = z.object({
  summary: z.string().trim().min(1).max(512),
  activities: z.array(ApplicabilityDimensionSchema).max(16),
  objects: z.array(ApplicabilityDimensionSchema).max(16),
  toolsTechnologies: z.array(ApplicabilityDimensionSchema).max(16),
  environments: z.array(ApplicabilityDimensionSchema).max(16),
  audiences: z.array(ApplicabilityDimensionSchema).max(16),
}).strict();
export type ApplicabilityProfile = z.infer<typeof ApplicabilityProfileSchema>;

/** AllowedInfluence ladder (detailed design §12.3); never a permission. */
export const AllowedInfluenceSchema = z.enum([
  'RETRIEVAL',
  'EXPRESSION',
  'REASONING',
  'PLANNING',
  'EVOLUTION_INPUT',
]);
export type AllowedInfluence = z.infer<typeof AllowedInfluenceSchema>;
export const ALLOWED_INFLUENCES = AllowedInfluenceSchema.options;

/**
 * The owner-enforced capability ceiling for each Cognition type.  This is
 * also part of the model request so a provider can make an informed proposal
 * instead of guessing what an otherwise-valid influence label means.
 */
export const TYPE_ALLOWED_INFLUENCE: Readonly<
  Record<ProposedCognitionType, readonly AllowedInfluence[]>
> = {
  UserPreference: ['RETRIEVAL', 'EXPRESSION'],
  UserDirective: ['RETRIEVAL', 'EXPRESSION', 'PLANNING'],
  UserDecision: ['RETRIEVAL', 'REASONING', 'PLANNING'],
  UserBelief: ['RETRIEVAL', 'REASONING'],
  WorldClaim: ['RETRIEVAL', 'REASONING'],
  OperationalLearning: ['RETRIEVAL', 'REASONING', 'PLANNING', 'EVOLUTION_INPUT'],
  ProcedureHypothesis: ['EVOLUTION_INPUT'],
};
export type CognitionModelAllowedInfluenceCaps = typeof TYPE_ALLOWED_INFLUENCE;

/**
 * A JavaScript number can represent an SQLite INTEGER only exactly inside
 * this range.  Keeping epoch milliseconds here prevents a provider or an
 * alternate model port from silently rounding a temporal boundary before it
 * reaches Cognition truth.
 */
const UtcEpochMillisecondsSchema = z
  .number()
  .int()
  .nonnegative()
  .refine(Number.isSafeInteger, 'UTC epoch milliseconds must be a safe integer');

/**
 * Immutable validity of one Cognition fact. Timestamps are UTC epoch
 * milliseconds; EFFECTIVE_DURING is half-open [effectiveFromMs, expiresAtMs).
 */
export const TemporalValiditySchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('STANDING') }).strict(),
    z
      .object({ kind: z.literal('EFFECTIVE_FROM'), effectiveFromMs: UtcEpochMillisecondsSchema })
      .strict(),
    z
      .object({ kind: z.literal('EXPIRES_AT'), expiresAtMs: UtcEpochMillisecondsSchema })
      .strict(),
    z
      .object({
        kind: z.literal('EFFECTIVE_DURING'),
        effectiveFromMs: UtcEpochMillisecondsSchema,
        expiresAtMs: UtcEpochMillisecondsSchema,
      })
      .strict()
      .refine((value) => value.effectiveFromMs < value.expiresAtMs, {
        message: 'effectiveFromMs must precede expiresAtMs',
        path: ['effectiveFromMs'],
      }),
  ]);
export type TemporalValidity = z.infer<typeof TemporalValiditySchema>;

/** Canonical form and structural equality used by proposal/relation ownership. */
export function canonicalTemporalValidity(value: TemporalValidity): TemporalValidity {
  switch (value.kind) {
    case 'STANDING':
      return { kind: 'STANDING' };
    case 'EFFECTIVE_FROM':
      return { kind: 'EFFECTIVE_FROM', effectiveFromMs: value.effectiveFromMs };
    case 'EXPIRES_AT':
      return { kind: 'EXPIRES_AT', expiresAtMs: value.expiresAtMs };
    case 'EFFECTIVE_DURING':
      return {
        kind: 'EFFECTIVE_DURING',
        effectiveFromMs: value.effectiveFromMs,
        expiresAtMs: value.expiresAtMs,
      };
  }
}

export function temporalValidityEquals(left: TemporalValidity, right: TemporalValidity): boolean {
  return JSON.stringify(canonicalTemporalValidity(left)) === JSON.stringify(canonicalTemporalValidity(right));
}

export const CognitionModelSpanRoleSchema = z.enum([
  'USER',
  'AGENT_GENERATED',
  'DOCUMENT',
  'OBSERVATION',
  'COMMAND',
]);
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

export const CognitionModelTriggerKindSchema = z.enum([
  'EXPLICIT_COMMAND',
  'AUTOMATIC_WINDOW',
  'USER_REVISION',
  'PROFILE_SMOKE',
]);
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
  /** Stable operation reference time used for temporal interpretation. */
  readonly referenceTimeMs: number;
  readonly triggerKind: CognitionModelTriggerKind;
  readonly spans: readonly CognitionModelSpanInput[];
  readonly candidateRevisions: readonly CognitionModelCandidateRevision[];
  readonly allowedTypes: readonly ProposedCognitionType[];
  /** Exact per-type capability caps; the model proposes inside these bounds only. */
  readonly allowedInfluenceCaps: CognitionModelAllowedInfluenceCaps;
  readonly explicitCommand?: CognitionModelExplicitCommand | undefined;
}

export interface CognitionModelCallOptions {
  /** Absolute wall-clock deadline shared by every outbound attempt. */
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
}

export const CognitionAssertionStatusSchema = z.enum([
  'AUTO_DERIVED',
  'SOURCE_ASSERTED_UNVERIFIED',
]);
export type CognitionAssertionStatus = z.infer<typeof CognitionAssertionStatusSchema>;

/**
 * The relation judgment the model may attach to one interpretation (F1-07,
 * design §13.3): SAME converges to a reinforcement of the referenced
 * candidate, NARROWS records a verified scoped variant, CONTRADICTS records
 * an obvious WorldClaim contradiction whose sides both stay active. The
 * referenced revision must be one of the request's candidateRevisions, and
 * the owner re-verifies every claim against the canonical head before any
 * write; an unverifiable claim is dropped, never written.
 */
export const CognitionRelationJudgmentKindSchema = z.enum(['SAME', 'NARROWS', 'CONTRADICTS']);
export type CognitionRelationJudgmentKind = z.infer<typeof CognitionRelationJudgmentKindSchema>;

export const CognitionRelationJudgmentSchema = z
  .object({
    revisionId: z.string().min(1),
    kind: CognitionRelationJudgmentKindSchema,
  })
  .strict();
export type CognitionRelationJudgment = z.infer<typeof CognitionRelationJudgmentSchema>;

/** The bounded structured contract every CognitionModelPort must return. */
export const COGNITION_MODEL_OUTPUT_MAX_INTERPRETATIONS = 8;
export const COGNITION_MODEL_OUTPUT_MAX_REFERENCES = 16;
export const COGNITION_MODEL_OUTPUT_MAX_STATEMENT_CHARS = 2000;

/**
 * One structured candidate the model returned. Applicability and
 * AllowedInfluence proposals join admission: code intersects them with
 * type/role caps before anything is saved.
 * The nullable relation judgment (F1-07) names one listed candidate.
 */
export const CognitionInterpretationSchema = z
  .object({
    statement: z.string().min(1).max(COGNITION_MODEL_OUTPUT_MAX_STATEMENT_CHARS),
    type: ProposedCognitionTypeSchema,
    targetSpanIds: z
      .array(z.string().min(1))
      .min(1)
      .max(COGNITION_MODEL_OUTPUT_MAX_REFERENCES),
    sourceRevisionIds: z.array(z.string().min(1)).max(COGNITION_MODEL_OUTPUT_MAX_REFERENCES),
    applicability: ApplicabilityProfileSchema,
    allowedInfluence: z.array(AllowedInfluenceSchema).min(1).max(ALLOWED_INFLUENCES.length),
    temporalValidity: TemporalValiditySchema,
    assertionStatus: CognitionAssertionStatusSchema,
    confidence: z.number().min(0).max(1),
    rationaleSummary: z.string().max(512),
    relation: CognitionRelationJudgmentSchema.nullable(),
  })
  .strict();
export type CognitionInterpretation = z.infer<typeof CognitionInterpretationSchema>;

export const CognitionInterpretationBatchSchema = z
  .object({
    interpretations: z
      .array(CognitionInterpretationSchema)
      .min(1)
      .max(COGNITION_MODEL_OUTPUT_MAX_INTERPRETATIONS),
  })
  .strict();
export type CognitionInterpretationBatch = z.infer<typeof CognitionInterpretationBatchSchema>;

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

export interface CognitionModelPort {
  interpret(
    request: CognitionModelRequest,
    options: CognitionModelCallOptions,
  ): Promise<CognitionModelResult>;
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

export type CognitionModelTransientCode =
  | 'MODEL_REQUEST_TIMEOUT'
  | 'MODEL_NETWORK_TRANSIENT'
  | 'MODEL_HTTP_TRANSIENT';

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
  | 'MODEL_HTTP_PERMANENT'
  | 'MODEL_RESPONSE_TOO_LARGE'
  | 'MODEL_OUTPUT_INVALID';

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
  return {
    requestId,
    referenceTimeMs: 1_700_000_000_000,
    triggerKind: 'PROFILE_SMOKE',
    spans: [
      {
        spanId: PROFILE_SMOKE_SPAN_IDS[0],
        sourceRevisionId: PROFILE_SMOKE_REVISION_ID,
        role: 'USER',
        evidenceTime: {
          occurredAtMs: null,
          capturedAtMs: 1_700_000_000_000,
          receivedAtMs: 1_700_000_000_000,
        },
        bodyText:
          'Sapilume synthetic smoke marker alpha: remember that the test orchard has three trees.',
      },
      {
        spanId: PROFILE_SMOKE_SPAN_IDS[1],
        sourceRevisionId: PROFILE_SMOKE_REVISION_ID,
        role: 'AGENT_GENERATED',
        evidenceTime: {
          occurredAtMs: null,
          capturedAtMs: 1_700_000_000_000,
          receivedAtMs: 1_700_000_000_000,
        },
        bodyText:
          'Sapilume synthetic smoke marker beta: noted, the orchard count will be treated as a candidate fact.',
      },
    ],
    candidateRevisions: [],
    allowedTypes: [...COGNITION_TYPES],
    allowedInfluenceCaps: TYPE_ALLOWED_INFLUENCE,
  };
}

/** `cognition.model.timeout_ms` (plan §9.5): owner Model Adapter, NEXT_OPERATION. */
export const COGNITION_MODEL_TIMEOUT_MS_KEY = 'cognition.model.timeout_ms';
export const COGNITION_MODEL_TIMEOUT_MS_DEFAULT = 30_000;
export const COGNITION_MODEL_TIMEOUT_MS_MIN = 1000;
export const COGNITION_MODEL_TIMEOUT_MS_MAX = 120_000;

export interface ModelTimeoutMsView {
  readonly savedValue: number | null;
  readonly effectiveValue: number;
  readonly revision: number;
  readonly updatedAtMs: number | null;
}

export class CognitionModelConfigurationStoreMissing extends Error {
  readonly code = 'COGNITION_MODEL_CONFIGURATION_STORE_MISSING';

  constructor() {
    super('The typed configuration store is not wired for the cognition model owner');
    this.name = 'CognitionModelConfigurationStoreMissing';
  }
}

/**
 * The owning typed command for `cognition.model.timeout_ms` (plan §9.5:
 * Model Adapter, NEXT_OPERATION). Storage rides the shared typed
 * configuration seam; there is no generic setter. F1-04's real consumer is
 * the adapter, which reads the effective value for every new call.
 */
export class CognitionModelConfiguration {
  constructor(private readonly configurationStore: ConfigurationStore | null = null) {}

  modelTimeoutMs(): ModelTimeoutMsView {
    const store = this.requireStore();
    const saved = store.readValue(COGNITION_MODEL_TIMEOUT_MS_KEY);
    if (saved === null) {
      return {
        savedValue: null,
        effectiveValue: COGNITION_MODEL_TIMEOUT_MS_DEFAULT,
        revision: 0,
        updatedAtMs: null,
      };
    }
    const parsed: unknown = JSON.parse(saved.valueJson);
    if (parsed === null) {
      return {
        savedValue: null,
        effectiveValue: COGNITION_MODEL_TIMEOUT_MS_DEFAULT,
        revision: saved.revision,
        updatedAtMs: saved.updatedAtMs,
      };
    }
    if (!Number.isInteger(parsed)) {
      throw new ConfigurationValueInvalid(
        COGNITION_MODEL_TIMEOUT_MS_KEY,
        'stored value is not an integer',
      );
    }
    return {
      savedValue: parsed as number,
      effectiveValue: parsed as number,
      revision: saved.revision,
      updatedAtMs: saved.updatedAtMs,
    };
  }

  /** The effective per-call timeout consumed by the adapter (NEXT_OPERATION). */
  currentModelTimeoutMs(): number {
    return this.modelTimeoutMs().effectiveValue;
  }

  /** Owner typed command: validates the range and persists with a revision CAS. */
  configureModelTimeoutMs(valueMs: number, expectedRevision: number): number {
    if (
      !Number.isInteger(valueMs) ||
      valueMs < COGNITION_MODEL_TIMEOUT_MS_MIN ||
      valueMs > COGNITION_MODEL_TIMEOUT_MS_MAX
    ) {
      throw new ConfigurationValueInvalid(
        COGNITION_MODEL_TIMEOUT_MS_KEY,
        `integer ${COGNITION_MODEL_TIMEOUT_MS_MIN}-${COGNITION_MODEL_TIMEOUT_MS_MAX} required`,
      );
    }
    return this.requireStore().saveValue({
      key: COGNITION_MODEL_TIMEOUT_MS_KEY,
      valueJson: JSON.stringify(valueMs),
      expectedRevision,
      applyMode: 'NEXT_OPERATION',
    });
  }

  /** Owner typed command: removes the override so the default applies again. */
  resetModelTimeoutMs(expectedRevision: number): number {
    return this.requireStore().resetValue({
      key: COGNITION_MODEL_TIMEOUT_MS_KEY,
      expectedRevision,
      applyMode: 'NEXT_OPERATION',
    });
  }

  /** Content-free rejected receipt for a failed attempt. */
  recordRejectedModelTimeoutRevision(
    expectedRevision: number,
    reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT',
  ): void {
    this.requireStore().recordRejectedRevision({
      key: COGNITION_MODEL_TIMEOUT_MS_KEY,
      expectedRevision,
      applyMode: 'NEXT_OPERATION',
      reasonCode,
    });
  }

  /** Content-free revision history of the key. */
  modelTimeoutRevisionHistory() {
    return this.requireStore().listRevisions(COGNITION_MODEL_TIMEOUT_MS_KEY);
  }

  private requireStore(): ConfigurationStore {
    if (this.configurationStore === null) {
      throw new CognitionModelConfigurationStoreMissing();
    }
    return this.configurationStore;
  }
}
