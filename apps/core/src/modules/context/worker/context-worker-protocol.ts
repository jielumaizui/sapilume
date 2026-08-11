import { z } from 'zod';

export const CONTEXT_WORKER_IPC_MAX_BYTES = 64 * 1024;
export const CONTEXT_WORKER_POOL_DEFAULT_SIZE = 1;
export const CONTEXT_WORKER_POOL_MAX_SIZE = 2;
export const CONTEXT_WORKER_RSS_MAX_BYTES = 256 * 1024 * 1024;

const WorkerIdSchema = z.string().min(1).max(256);
export const ContextWorkerRequestSchema = z.object({
  kind: z.literal('SELECT'),
  requestId: WorkerIdSchema,
  generation: z.number().int().positive(),
  userId: WorkerIdSchema,
  agentRegistrationId: WorkerIdSchema,
  contextPermissionGeneration: z.number().int().nonnegative(),
  terms: z.array(z.string().min(1).max(128)).max(12),
  evaluatedAtMs: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(100),
}).strict();
export type ContextWorkerRequest = z.infer<typeof ContextWorkerRequestSchema>;

const ContextCandidateRefSchema = z.object({
  revisionId: WorkerIdSchema,
  cognitionId: WorkerIdSchema,
}).strict();
export const ContextWorkerResponseSchema = z.discriminatedUnion('outcome', [
  z.object({
    kind: z.literal('RESULT'),
    requestId: WorkerIdSchema,
    generation: z.number().int().positive(),
    outcome: z.literal('READY'),
    cognitionWatermark: z.number().int().nonnegative(),
    contextWatermark: z.number().int().nonnegative(),
    candidateRefs: z.array(ContextCandidateRefSchema).max(100),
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
