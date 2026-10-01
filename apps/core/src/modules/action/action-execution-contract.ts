import { z } from 'zod';

export const ActionExecutionSchema = z
  .object({
    executionId: z.string().uuid(),
    invocationId: z.string().uuid(),
    userId: z.string().min(1),
    problemId: z.string().uuid(),
    callerKey: z.string().min(1),
    requestId: z.string().min(1),
    revision: z.number().int().positive(),
    state: z.enum(['ACCEPTED', 'RUNNING', 'WAITING_OBSERVATION', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'INVALIDATED', 'INTERRUPTED_UNKNOWN']),
    stepCursor: z.number().int().min(1).max(12),
    outcomeState: z.enum(['SATISFIED', 'UNSATISFIED', 'UNKNOWN']),
    outputSourceId: z.string().nullable(),
    outputSourceRevisionId: z.string().nullable(),
    observationRequestRef: z.string().nullable(),
    failureCode: z.string().nullable(),
    createdAtMs: z.number().int(),
    updatedAtMs: z.number().int(),
    terminalAtMs: z.number().int().nullable(),
  })
  .strict();
export type ActionExecution = z.infer<typeof ActionExecutionSchema>;
