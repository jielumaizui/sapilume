import { z } from 'zod';
import { ProblemThreadSchema, ProblemSourceRefSchema } from '../../../modules/cognition/problem-thread.js';
import { ActionExecutionSchema } from '../../../modules/action/action-execution-contract.js';

export { ProblemThreadSchema, ProblemSourceRefSchema, ActionExecutionSchema };
export type { ProblemThread, ProblemSourceRef } from '../../../modules/cognition/problem-thread.js';
export type { ActionExecution } from '../../../modules/action/action-execution-contract.js';

export const ProblemPageSchema = z.object({ items: z.array(ProblemThreadSchema).max(100), nextCursor: z.string().nullable() }).strict();
export const ProblemDetailSchema = ProblemThreadSchema.extend({
  sourceRefs: z.array(ProblemSourceRefSchema.extend({ sourceGeneration: z.number().int() }).strict()).max(20),
  latestExecution: ActionExecutionSchema.nullable(),
}).strict();
const generatedOutputSchema = z
  .object({
    ...ProblemSourceRefSchema.shape,
    text: z.string().max(16384),
    role: z.literal('AGENT_GENERATED'),
  })
  .strict();
export const CapabilityStatusSchema = ActionExecutionSchema.extend({
  methodVersion: z.string(),
  episodeId: z.string().uuid().nullable(),
  output: generatedOutputSchema.nullable(),
  observation: generatedOutputSchema.nullable(),
  evidenceRefs: z.array(ProblemSourceRefSchema).max(22),
  steps: z
    .array(
      z
        .object({
          nodeId: z.number().int().min(1).max(6),
          attemptNo: z.number().int().positive(),
          state: z.enum(['READY', 'RESERVED', 'SENT', 'RESULT_COMMITTED', 'FAILED', 'SENT_RESULT_UNKNOWN', 'SKIPPED']),
        })
        .strict(),
    )
    .max(12),
}).strict();
export const ProblemOutcomeSchema = z
  .object({
    commandId: z.string(),
    problemId: z.string().uuid(),
    episodeId: z.string().uuid(),
    executionId: z.string().uuid(),
    outcomeState: z.enum(['SATISFIED', 'UNSATISFIED', 'UNKNOWN']),
  })
  .strict();
export type ProblemDetail = z.infer<typeof ProblemDetailSchema>;
export type CapabilityStatus = z.infer<typeof CapabilityStatusSchema>;

export { ProblemAnalysisResultSchema } from '../../../modules/action/problem-analysis-model.js';
