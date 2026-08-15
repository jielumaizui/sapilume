import { z } from 'zod';
import { CONTEXT_EVIDENCE_SPANS_PER_CANDIDATE_MAX } from '../../../modules/context/context-contract.js';
import { RetrievalTraceResponseSchema } from './retrieval-trace.js';

const ContextReasonCodeViewSchema = z.enum([
  'INCLUDED_APPLICABILITY_MATCH',
  'INCLUDED_TEMPORAL_MATCH',
  'INCLUDED_TASK_RELEVANT',
  'INCLUDED_USER_DIRECTIVE_PRIORITY',
  'EXCLUDED_APPLICABILITY_MISMATCH',
  'EXCLUDED_NOT_YET_EFFECTIVE',
  'EXCLUDED_TEMPORALLY_EXPIRED',
  'EXCLUDED_RETRACTED',
  'EXCLUDED_DATA_INELIGIBLE',
  'EXCLUDED_SOURCE_DELETED',
  'EXCLUDED_INFLUENCE_NOT_APPLICABLE',
  'EXCLUDED_LOW_RELEVANCE',
  'EXCLUDED_TRUNCATED_BY_BUDGET',
  'TYPE_CAP_APPLIED',
  'DUPLICATE_REINFORCED',
  'SOURCE_ROLE_LIMIT_APPLIED',
  'QUERY_TRUNCATED',
]);

export const ContextEvidenceSpanResponseSchema = z.object({
  evidenceSpanId: z.string().min(1),
  sourceRevisionId: z.string().min(1),
  sourceId: z.string().min(1),
  revisionSeq: z.number().int().positive(),
  fragmentOrdinal: z.number().int().nonnegative(),
  role: z.enum(['USER', 'AGENT_GENERATED', 'DOCUMENT', 'OBSERVATION', 'COMMAND']),
  linkRole: z.enum(['BASIS', 'COMMENT', 'CONTEXT', 'RELATION']),
  linkOrdinal: z.number().int().nonnegative(),
  startUtf8Byte: z.number().int().nonnegative(),
  endUtf8Byte: z.number().int().positive(),
  quoteSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  lineStart: z.number().int().positive().nullable(),
  lineEnd: z.number().int().positive().nullable(),
}).strict().refine((span) => span.endUtf8Byte > span.startUtf8Byte &&
  (span.lineStart === null ? span.lineEnd === null : span.lineEnd !== null && span.lineEnd >= span.lineStart));

export const PackagedContextEvidenceSpansResponseSchema = z.array(ContextEvidenceSpanResponseSchema)
  .min(1)
  .max(CONTEXT_EVIDENCE_SPANS_PER_CANDIDATE_MAX);

const ContextPackItemCoreResponseSchema = z.object({
  cognitionId: z.string().min(1),
  cognitiveRevisionId: z.string().min(1),
  statement: z.string().min(1),
  type: z.string().min(1),
  applicabilitySummary: z.string(),
  allowedInfluence: z.array(z.string().min(1)),
  temporalSummary: z.string(),
  uncertainty: z.number().min(0).max(1),
  provenanceHealth: z.enum(['HEALTHY', 'DEGRADED', 'MISSING']),
});

const ContextPackItemResponseSchema = z.discriminatedUnion('evidenceState', [
  ContextPackItemCoreResponseSchema.extend({
    evidenceState: z.literal('PACKAGED'),
    evidenceSpans: PackagedContextEvidenceSpansResponseSchema,
  }).strict(),
  ContextPackItemCoreResponseSchema.extend({
    evidenceState: z.literal('UNAVAILABLE_HISTORICAL'),
    evidenceSpans: z.array(ContextEvidenceSpanResponseSchema).length(0),
  }).strict(),
]);

export const ContextPackExplanationResponseSchema = z.object({
  packId: z.string().min(1),
  packIdentity: z.string().min(1),
  runId: z.string().min(1),
  nativeTurnId: z.string().min(1),
  evaluatedAtMs: z.number().int().nonnegative(),
  status: z.enum(['FROZEN', 'HISTORICAL_DECISION_UNAVAILABLE']),
  truncated: z.boolean(),
  retrievalTrace: RetrievalTraceResponseSchema,
  decisions: z.array(z.object({
    cognitionId: z.string().min(1).nullable(),
    cognitiveRevisionId: z.string().min(1).nullable(),
    outcome: z.enum(['INCLUDED', 'EXCLUDED']),
    reasonCodes: z.array(ContextReasonCodeViewSchema).min(1).max(16),
    item: ContextPackItemResponseSchema.nullable(),
  }).strict()).max(100),
}).strict();
export type ContextPackExplanationResponse = z.infer<typeof ContextPackExplanationResponseSchema>;
