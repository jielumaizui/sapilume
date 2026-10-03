import { z } from 'zod';
import { RetrievalRerankReceiptSchema } from '../../../modules/context/retrieval-rerank-receipt.js';
import { RetrievalVectorReceiptSchema } from '../../../modules/context/retrieval-vector-receipt.js';
import { retrievalExecutionReceiptsAreConsistent } from '../../../modules/context/context-contract.js';

const RetrievalRejectionCountsSchema = z
  .object({
    DELIVERY_DENIED: z.number().int().nonnegative(),
    INFLUENCE_NOT_RETRIEVAL: z.number().int().nonnegative(),
    NOT_YET_EFFECTIVE: z.number().int().nonnegative(),
    TEMPORALLY_EXPIRED: z.number().int().nonnegative(),
  })
  .strict();

/** One wire owner for Context and global Search retrieval explanations. */
export const RetrievalTraceResponseSchema = z
  .object({
    evaluatedAtMs: z.number().int().nonnegative(),
    cognitionWatermark: z.string().regex(/^\d+$/),
    contextWatermark: z.number().int().nonnegative(),
    eligibilityDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    deletionGeneration: z.number().int().nonnegative().nullable(),
    eligibleCount: z.number().int().nonnegative(),
    rejectionCounts: RetrievalRejectionCountsSchema.nullable(),
    lexicalCandidateCount: z.number().int().nonnegative(),
    lexicalState: z.enum(['USED', 'NOT_USED_EMPTY_QUERY', 'UNAVAILABLE_HISTORICAL']),
    vectorCandidateCount: z.number().int().nonnegative(),
    vectorState: z.enum([
      'USED',
      'DISABLED_EMPTY_QUERY',
      'DISABLED_PERMISSION',
      'DISABLED_INDEX',
      'DISABLED_FAILURE',
      'DISABLED_STALE',
      'DISABLED_CAPACITY',
      'DISABLED_POLICY',
      'UNAVAILABLE_HISTORICAL',
    ]),
    vectorReceipt: RetrievalVectorReceiptSchema.nullable(),
    relationCandidateCount: z.number().int().nonnegative(),
    relationState: z.enum(['USED', 'NOT_USED_NO_SEEDS', 'NOT_USED_NO_MATCHES', 'UNAVAILABLE_HISTORICAL']),
    rerankCandidateCount: z.number().int().nonnegative(),
    rerankState: z.enum([
      'USED',
      'NOT_USED_NO_CANDIDATES',
      'NOT_USED_EMPTY_QUERY',
      'DISABLED_PROFILE',
      'DISABLED_PERMISSION',
      'DISABLED_PROVENANCE',
      'DISABLED_DEADLINE',
      'DISABLED_POLICY',
      'DISABLED_FAILURE',
      'DISABLED_STALE',
      'UNAVAILABLE_HISTORICAL',
    ]),
    rerankReceipt: RetrievalRerankReceiptSchema.nullable(),
  })
  .strict();

export const LiveRetrievalTraceResponseSchema = RetrievalTraceResponseSchema.extend({
  eligibilityDigest: z.string().regex(/^[0-9a-f]{64}$/),
  deletionGeneration: z.number().int().nonnegative(),
  rejectionCounts: RetrievalRejectionCountsSchema,
  lexicalState: z.enum(['USED', 'NOT_USED_EMPTY_QUERY']),
  vectorState: z.enum([
    'USED',
    'DISABLED_EMPTY_QUERY',
    'DISABLED_PERMISSION',
    'DISABLED_INDEX',
    'DISABLED_FAILURE',
    'DISABLED_STALE',
    'DISABLED_CAPACITY',
    'DISABLED_POLICY',
  ]),
  relationState: z.enum(['USED', 'NOT_USED_NO_SEEDS', 'NOT_USED_NO_MATCHES']),
  rerankState: z.enum([
    'USED',
    'NOT_USED_NO_CANDIDATES',
    'NOT_USED_EMPTY_QUERY',
    'DISABLED_PROFILE',
    'DISABLED_PERMISSION',
    'DISABLED_PROVENANCE',
    'DISABLED_DEADLINE',
    'DISABLED_POLICY',
    'DISABLED_FAILURE',
    'DISABLED_STALE',
  ]),
})
  .strict()
  .refine(retrievalExecutionReceiptsAreConsistent, {
    message: 'live retrieval execution receipts must match their used states',
  });
