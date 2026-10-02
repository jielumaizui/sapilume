import { z } from 'zod';
import { ModelInputPermissionSchema } from '../../data-lifecycle/model-input-permission.js';
import { retrievalVectorReceiptMatchesState } from '../context-contract.js';
import { RETRIEVAL_TERM_MAX_CHARS, RETRIEVAL_TERM_MAX_COUNT } from '../retrieval-terms.js';
import { RetrievalVectorReceiptSchema } from '../retrieval-vector-receipt.js';

export const CONTEXT_WORKER_IPC_MAX_BYTES = 128 * 1024;
export const CONTEXT_WORKER_POOL_DEFAULT_SIZE = 1;
export const CONTEXT_WORKER_POOL_MAX_SIZE = 2;

const WorkerIdSchema = z.string().min(1).max(256);
const ContextCandidateRefSchema = z
  .object({
    revisionId: WorkerIdSchema,
    cognitionId: WorkerIdSchema,
  })
  .strict();
const VectorStateSchema = z.enum([
  'USED',
  'DISABLED_EMPTY_QUERY',
  'DISABLED_PERMISSION',
  'DISABLED_INDEX',
  'DISABLED_FAILURE',
  'DISABLED_STALE',
  'DISABLED_CAPACITY',
  'DISABLED_POLICY',
]);
const SelectionRequestBaseSchema = z.object({
  kind: z.literal('SELECT'),
  requestId: WorkerIdSchema,
  generation: z.number().int().positive(),
  userId: WorkerIdSchema,
  terms: z.array(z.string().min(1).max(RETRIEVAL_TERM_MAX_CHARS)).max(RETRIEVAL_TERM_MAX_COUNT),
  evaluatedAtMs: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(100),
  vectorQuery: z
    .object({
      vectorBase64: z
        .string()
        .min(1)
        .max(96 * 1024)
        .regex(/^[A-Za-z0-9+/]+={0,2}$/),
      generationId: WorkerIdSchema,
      profileId: WorkerIdSchema,
      profileGeneration: z.number().int().positive(),
      destinationFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      capabilityFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      modelId: WorkerIdSchema,
      dimension: z.number().int().min(1).max(16_384),
      indexPermissionId: WorkerIdSchema,
      indexPermissionGeneration: z.number().int().positive(),
      queryPurpose: z.enum(['EMBEDDING_QUERY', 'EVOLUTION_EVALUATION']).optional(),
      queryPermissionId: WorkerIdSchema,
      queryPermissionGeneration: z.number().int().positive(),
      inputPermissions: z.array(ModelInputPermissionSchema).min(1).max(256).optional(),
      deletionGeneration: z.number().int().nonnegative(),
      cognitionWatermark: z.number().int().nonnegative(),
      currentHeadDigest: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .strict()
    .nullable(),
  vectorState: VectorStateSchema,
});
const RecheckRequestBaseSchema = z.object({
  kind: z.literal('RECHECK'),
  requestId: WorkerIdSchema,
  generation: z.number().int().positive(),
  userId: WorkerIdSchema,
  recheckedAtMs: z.number().int().nonnegative(),
  cognitionWatermark: z.number().int().nonnegative(),
  contextWatermark: z.number().int().nonnegative(),
  deletionGeneration: z.number().int().nonnegative(),
  candidateRefs: z.array(ContextCandidateRefSchema).max(100),
  exactCutOnly: z.boolean().optional(),
});

const PairSelectionRequestSchema = SelectionRequestBaseSchema.extend({
  kind: z.literal('SELECT_PAIR'),
  limit: z.number().int().min(1).max(80),
  consumer: z.literal('CONTEXT'),
  agentRegistrationId: WorkerIdSchema,
  contextPermissionGeneration: z.number().int().nonnegative(),
  arms: z.tuple([
    z.object({ weightMode: z.enum(['EQUAL', 'LEXICAL_HEAVY', 'VECTOR_HEAVY']), vectorEnabled: z.boolean() }).strict(),
    z.object({ weightMode: z.enum(['EQUAL', 'LEXICAL_HEAVY', 'VECTOR_HEAVY']), vectorEnabled: z.boolean() }).strict(),
  ]),
}).strict();

export const ContextWorkerRequestSchema = z
  .discriminatedUnion('consumer', [
    SelectionRequestBaseSchema.extend({
      consumer: z.literal('CONTEXT'),
      agentRegistrationId: WorkerIdSchema,
      contextPermissionGeneration: z.number().int().nonnegative(),
      weightMode: z.enum(['EQUAL', 'LEXICAL_HEAVY', 'VECTOR_HEAVY']).optional(),
    }).strict(),
    SelectionRequestBaseSchema.extend({
      consumer: z.literal('GLOBAL_SEARCH'),
    }).strict(),
    SelectionRequestBaseSchema.extend({
      consumer: z.literal('WORKSHOP_ANALYSIS'),
      executionId: WorkerIdSchema,
      inputCutDigest: z.string().regex(/^[0-9a-f]{64}$/),
      permissionId: WorkerIdSchema,
      permissionGeneration: z.number().int().positive(),
      weightMode: z.enum(['EQUAL', 'LEXICAL_HEAVY', 'VECTOR_HEAVY']).optional(),
    }).strict(),
  ])
  .or(PairSelectionRequestSchema)
  .or(
    z.discriminatedUnion('consumer', [
      RecheckRequestBaseSchema.extend({
        consumer: z.literal('CONTEXT'),
        agentRegistrationId: WorkerIdSchema,
        contextPermissionGeneration: z.number().int().nonnegative(),
      }).strict(),
      RecheckRequestBaseSchema.extend({
        consumer: z.literal('GLOBAL_SEARCH'),
      }).strict(),
      RecheckRequestBaseSchema.extend({
        consumer: z.literal('WORKSHOP_ANALYSIS'),
        executionId: WorkerIdSchema,
        inputCutDigest: z.string().regex(/^[0-9a-f]{64}$/),
        permissionId: WorkerIdSchema,
        permissionGeneration: z.number().int().positive(),
      }).strict(),
    ]),
  );
export type ContextWorkerRequest = z.infer<typeof ContextWorkerRequestSchema>;
export type ContextWorkerSelectionRequest = Extract<ContextWorkerRequest, { kind: 'SELECT' }>;
export type ContextWorkerPairSelectionRequest = Extract<ContextWorkerRequest, { kind: 'SELECT_PAIR' }>;
export type ContextWorkerRecheckRequest = Extract<ContextWorkerRequest, { kind: 'RECHECK' }>;

const RetrievalTraceSchema = z
  .object({
    evaluatedAtMs: z.number().int().nonnegative(),
    cognitionWatermark: z.number().int().nonnegative(),
    contextWatermark: z.number().int().nonnegative(),
    eligibilityDigest: z.string().regex(/^[0-9a-f]{64}$/),
    deletionGeneration: z.number().int().nonnegative(),
    eligibleCount: z.number().int().nonnegative(),
    rejectionCounts: z
      .object({
        DELIVERY_DENIED: z.number().int().nonnegative(),
        INFLUENCE_NOT_RETRIEVAL: z.number().int().nonnegative(),
        NOT_YET_EFFECTIVE: z.number().int().nonnegative(),
        TEMPORALLY_EXPIRED: z.number().int().nonnegative(),
      })
      .strict(),
    lexicalCandidateCount: z.number().int().nonnegative(),
    lexicalState: z.enum(['USED', 'NOT_USED_EMPTY_QUERY']),
    vectorCandidateCount: z.number().int().nonnegative(),
    vectorState: VectorStateSchema,
    vectorReceipt: RetrievalVectorReceiptSchema.nullable(),
    relationCandidateCount: z.number().int().nonnegative(),
    relationState: z.enum(['USED', 'NOT_USED_NO_SEEDS', 'NOT_USED_NO_MATCHES']),
  })
  .strict()
  .refine(retrievalVectorReceiptMatchesState, {
    message: 'retrieval execution receipts must match their used states',
  });

const ReadySelectionSchema = z
  .object({
    candidateRefs: z.array(ContextCandidateRefSchema).max(100),
    protectedCount: z.number().int().min(0).max(80),
    candidateRanks: z
      .array(
        z
          .object({
            revisionId: WorkerIdSchema,
            lexical: z.number().int().positive().nullable(),
            vector: z.number().int().positive().nullable(),
            relation: z.number().int().positive().nullable(),
            continuous: z.number().int().positive().nullable(),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    trace: RetrievalTraceSchema,
  })
  .strict();

export const ContextWorkerResponseSchema = z.discriminatedUnion('outcome', [
  ReadySelectionSchema.extend({
    kind: z.literal('RESULT'),
    requestId: WorkerIdSchema,
    generation: z.number().int().positive(),
    outcome: z.literal('READY'),
  }).strict(),
  z
    .object({
      kind: z.literal('RESULT'),
      requestId: WorkerIdSchema,
      generation: z.number().int().positive(),
      outcome: z.literal('PAIR_READY'),
      baseline: ReadySelectionSchema,
      candidate: ReadySelectionSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('RESULT'),
      requestId: WorkerIdSchema,
      generation: z.number().int().positive(),
      outcome: z.enum(['INDEX_STALE', 'REJECTED']),
    })
    .strict(),
  z
    .object({
      kind: z.literal('RESULT'),
      requestId: WorkerIdSchema,
      generation: z.number().int().positive(),
      outcome: z.enum(['CURRENT', 'STALE']),
    })
    .strict(),
]);
export type ContextWorkerResponse = z.infer<typeof ContextWorkerResponseSchema>;

export function ipcBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}
