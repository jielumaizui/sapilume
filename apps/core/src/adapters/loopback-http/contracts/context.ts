import { z } from 'zod';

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

export const ContextPackExplanationResponseSchema = z.object({
  packId: z.string().min(1),
  packIdentity: z.string().min(1),
  runId: z.string().min(1),
  nativeTurnId: z.string().min(1),
  evaluatedAtMs: z.number().int().nonnegative(),
  status: z.enum(['FROZEN', 'HISTORICAL_DECISION_UNAVAILABLE']),
  truncated: z.boolean(),
  retrievalTrace: z.object({
    evaluatedAtMs: z.number().int().nonnegative(),
    cognitionWatermark: z.string().regex(/^\d+$/),
    contextWatermark: z.number().int().nonnegative(),
    eligibleCount: z.number().int().nonnegative(),
    lexicalCandidateCount: z.number().int().nonnegative(),
    vectorCandidateCount: z.number().int().nonnegative(),
    vectorState: z.enum([
      'USED', 'DISABLED_EMPTY_QUERY', 'DISABLED_PERMISSION', 'DISABLED_INDEX',
      'DISABLED_FAILURE', 'DISABLED_STALE', 'UNAVAILABLE_HISTORICAL',
    ]),
  }).strict(),
  decisions: z.array(z.object({
    cognitionId: z.string().min(1).nullable(),
    cognitiveRevisionId: z.string().min(1).nullable(),
    outcome: z.enum(['INCLUDED', 'EXCLUDED']),
    reasonCodes: z.array(ContextReasonCodeViewSchema).min(1).max(16),
    item: z.object({
      cognitionId: z.string().min(1),
      cognitiveRevisionId: z.string().min(1),
      statement: z.string().min(1),
      type: z.string().min(1),
      applicabilitySummary: z.string(),
      allowedInfluence: z.array(z.string().min(1)),
      temporalSummary: z.string(),
      uncertainty: z.number().min(0).max(1),
      provenanceHealth: z.enum(['HEALTHY', 'DEGRADED', 'MISSING']),
    }).strict().nullable(),
  }).strict()).max(100),
}).strict();
export type ContextPackExplanationResponse = z.infer<typeof ContextPackExplanationResponseSchema>;
