import { z } from 'zod';

/** Final Hive types. ProcedureHypothesis remains Workshop-only proposal state. */
export const CognitionTypeSchema = z.enum(['UserPreference', 'UserDirective', 'UserDecision', 'UserBelief', 'WorldClaim', 'OperationalLearning']);
export type CognitionType = z.infer<typeof CognitionTypeSchema>;
export const COGNITION_TYPES = CognitionTypeSchema.options;

export const CognitionRelationTypeSchema = z.enum(['SUPPORTS', 'CONTRADICTS', 'REFINES', 'NARROWS', 'SUPERSEDES', 'APPLIES_TO', 'RELATED']);
export type CognitionRelationType = z.infer<typeof CognitionRelationTypeSchema>;
export const COGNITION_RELATION_TYPES = CognitionRelationTypeSchema.options;

export const ProposedCognitionTypeSchema = z.enum([...CognitionTypeSchema.options, 'ProcedureHypothesis']);
export type ProposedCognitionType = z.infer<typeof ProposedCognitionTypeSchema>;

const ApplicabilityDimensionSchema = z.string().trim().min(1).max(128);
export const ApplicabilityProfileSchema = z
  .object({
    summary: z.string().trim().min(1).max(512),
    activities: z.array(ApplicabilityDimensionSchema).max(16),
    objects: z.array(ApplicabilityDimensionSchema).max(16),
    toolsTechnologies: z.array(ApplicabilityDimensionSchema).max(16),
    environments: z.array(ApplicabilityDimensionSchema).max(16),
    audiences: z.array(ApplicabilityDimensionSchema).max(16),
  })
  .strict();
export type ApplicabilityProfile = z.infer<typeof ApplicabilityProfileSchema>;

export const AllowedInfluenceSchema = z.enum(['RETRIEVAL', 'EXPRESSION', 'REASONING', 'PLANNING', 'EVOLUTION_INPUT']);
export type AllowedInfluence = z.infer<typeof AllowedInfluenceSchema>;
export const ALLOWED_INFLUENCES = AllowedInfluenceSchema.options;

export const TYPE_ALLOWED_INFLUENCE: Readonly<Record<ProposedCognitionType, readonly AllowedInfluence[]>> = {
  UserPreference: ['RETRIEVAL', 'EXPRESSION'],
  UserDirective: ['RETRIEVAL', 'EXPRESSION', 'PLANNING'],
  UserDecision: ['RETRIEVAL', 'REASONING', 'PLANNING'],
  UserBelief: ['RETRIEVAL', 'REASONING'],
  WorldClaim: ['RETRIEVAL', 'REASONING'],
  OperationalLearning: ['RETRIEVAL', 'REASONING', 'PLANNING', 'EVOLUTION_INPUT'],
  ProcedureHypothesis: ['EVOLUTION_INPUT'],
};
export type CognitionModelAllowedInfluenceCaps = typeof TYPE_ALLOWED_INFLUENCE;

export const UtcEpochMillisecondsSchema = z.number().int().nonnegative().refine(Number.isSafeInteger, 'UTC epoch milliseconds must be a safe integer');

export const TemporalValiditySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('STANDING') }).strict(),
  z
    .object({
      kind: z.literal('EFFECTIVE_FROM'),
      effectiveFromMs: UtcEpochMillisecondsSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('EXPIRES_AT'),
      expiresAtMs: UtcEpochMillisecondsSchema,
    })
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

export const CognitionAssertionStatusSchema = z.enum(['AUTO_DERIVED', 'SOURCE_ASSERTED_UNVERIFIED']);
export type CognitionAssertionStatus = z.infer<typeof CognitionAssertionStatusSchema>;

export const CognitionRelationJudgmentKindSchema = z.enum(['SAME', ...CognitionRelationTypeSchema.options]);
export type CognitionRelationJudgmentKind = z.infer<typeof CognitionRelationJudgmentKindSchema>;
export const COGNITION_RELATION_JUDGMENT_KINDS = CognitionRelationJudgmentKindSchema.options;

const UTF8_ENCODER = new TextEncoder();
export const utf8ByteLength = (value: string): number => UTF8_ENCODER.encode(value).byteLength;

/** Canonical relation explanation semantics: null means absent, while an empty string is a present empty explanation. */
export const CognitionRelationExplanationSchema = z
  .string()
  .max(1024)
  .nullable()
  .superRefine((explanation, context) => {
    if (explanation !== null && utf8ByteLength(explanation) > 1024) {
      context.addIssue({
        code: 'custom',
        message: 'relation explanation exceeds 1024 UTF-8 bytes',
      });
    }
  });
export type CognitionRelationExplanation = z.infer<typeof CognitionRelationExplanationSchema>;

export const CognitionRelationJudgmentSchema = z
  .object({
    revisionId: z.string().min(1),
    kind: CognitionRelationJudgmentKindSchema,
    confidence: z.number().min(0).max(1),
    explanation: CognitionRelationExplanationSchema,
  })
  .strict();
export type CognitionRelationJudgment = z.infer<typeof CognitionRelationJudgmentSchema>;

export const CognitionAdmissionReasonCodeSchema = z.enum([
  'WORKSHOP_REVIEW_REQUIRED',
  'DUPLICATE_PROPOSAL_IDENTITY',
  'ADMITTED_NEW_COGNITION',
  'REINFORCED_CURRENT_HEAD',
  'MULTI_HEAD_SEMANTIC_MERGE',
  'DIRECT_USER_NORM',
  'JUDGMENT_STANDARD_NO_EXACT_USER_NORM',
  'JUDGMENT_STANDARD_PROVENANCE_GATE_INSUFFICIENT',
  'JUDGMENT_STANDARD_DIRECT_SIGNALS_NOT_AVAILABLE',
]);
export type CognitionAdmissionReasonCode = z.infer<typeof CognitionAdmissionReasonCodeSchema>;
