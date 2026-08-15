import { z } from 'zod';

export const CONTEXT_WORKER_IPC_MAX_BYTES = 128 * 1024;
export const CONTEXT_WORKER_POOL_DEFAULT_SIZE = 1;
export const CONTEXT_WORKER_POOL_MAX_SIZE = 2;
export const CONTEXT_WORKER_RSS_MAX_BYTES = 256 * 1024 * 1024;

const WorkerIdSchema = z.string().min(1).max(256);
const VectorStateSchema = z.enum([
  'USED',
  'DISABLED_EMPTY_QUERY',
  'DISABLED_PERMISSION',
  'DISABLED_INDEX',
  'DISABLED_FAILURE',
  'DISABLED_STALE',
]);
const RequestBaseSchema = z.object({
  kind: z.literal('SELECT'),
  requestId: WorkerIdSchema,
  generation: z.number().int().positive(),
  userId: WorkerIdSchema,
  terms: z.array(z.string().min(1).max(128)).max(12),
  evaluatedAtMs: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(100),
  vectorQuery: z.object({
    vectorBase64: z.string().min(1).max(96 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/),
    generationId: WorkerIdSchema,
    profileId: WorkerIdSchema,
    profileGeneration: z.number().int().positive(),
    destinationFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    capabilityFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    modelId: WorkerIdSchema,
    dimension: z.number().int().min(1).max(16_384),
    indexPermissionId: WorkerIdSchema,
    indexPermissionGeneration: z.number().int().positive(),
    queryPermissionId: WorkerIdSchema,
    queryPermissionGeneration: z.number().int().positive(),
    deletionGeneration: z.number().int().nonnegative(),
    cognitionWatermark: z.number().int().nonnegative(),
    currentHeadDigest: z.string().regex(/^[0-9a-f]{64}$/),
  }).strict().nullable(),
  vectorState: VectorStateSchema,
});

export const ContextWorkerRequestSchema = z.discriminatedUnion('consumer', [
  RequestBaseSchema.extend({
    consumer: z.literal('CONTEXT'),
    agentRegistrationId: WorkerIdSchema,
    contextPermissionGeneration: z.number().int().nonnegative(),
  }).strict(),
  RequestBaseSchema.extend({
    consumer: z.literal('GLOBAL_SEARCH'),
  }).strict(),
]);
export type ContextWorkerRequest = z.infer<typeof ContextWorkerRequestSchema>;

const ContextCandidateRefSchema = z.object({
  revisionId: WorkerIdSchema,
  cognitionId: WorkerIdSchema,
}).strict();
const RetrievalTraceSchema = z.object({
  evaluatedAtMs: z.number().int().nonnegative(),
  cognitionWatermark: z.number().int().nonnegative(),
  contextWatermark: z.number().int().nonnegative(),
  eligibleCount: z.number().int().nonnegative(),
  lexicalCandidateCount: z.number().int().nonnegative(),
  vectorCandidateCount: z.number().int().nonnegative(),
  vectorState: VectorStateSchema,
}).strict();

export const ContextWorkerResponseSchema = z.discriminatedUnion('outcome', [
  z.object({
    kind: z.literal('RESULT'),
    requestId: WorkerIdSchema,
    generation: z.number().int().positive(),
    outcome: z.literal('READY'),
    candidateRefs: z.array(ContextCandidateRefSchema).max(100),
    trace: RetrievalTraceSchema,
  }).strict(),
  z.object({
    kind: z.literal('RESULT'),
    requestId: WorkerIdSchema,
    generation: z.number().int().positive(),
    outcome: z.enum(['INDEX_STALE', 'REJECTED']),
  }).strict(),
]);
export type ContextWorkerResponse = z.infer<typeof ContextWorkerResponseSchema>;

export function ipcBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}
