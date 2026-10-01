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

export { ResultViewSpecSchema, resultValueAtPointer } from '../../../modules/action/result-view.js';
export type { ResultViewSpec } from '../../../modules/action/result-view.js';
import { ResultViewSpecSchema } from '../../../modules/action/result-view.js';
export const CapabilityLearningViewSchema = z
  .object({
    learningAttemptId: z.string().uuid(),
    problemId: z.string().uuid(),
    state: z.enum(['BUILDING', 'TRAINING', 'PREVIEW_READY', 'REJECTED', 'FAILED', 'INVALIDATED', 'CANCELLED', 'INTERRUPTED_UNKNOWN']),
    revision: z.number().int().positive(),
    reasonCode: z.string().nullable(),
    explanation: z.string().nullable(),
    createdAtMs: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    qualification: z.literal('UNQUALIFIED'),
    preview: z
      .object({
        capabilityRevisionId: z.string().uuid(),
        title: z.string().max(160),
        changeExplanation: z.string().max(1600),
        view: ResultViewSpecSchema,
        output: z.unknown(),
        evidenceRefs: z.array(ProblemSourceRefSchema.extend({ sourceGeneration: z.number().int().positive() }).strict()).max(22),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type CapabilityLearningView = z.infer<typeof CapabilityLearningViewSchema>;
export const CapabilityBuildPreviewSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('BUILT'),
      title: z.string().max(160),
      changeExplanation: z.string().max(1600),
      nodeCount: z.number().int().min(3).max(12),
      programCount: z.number().int().min(1).max(4),
    })
    .strict(),
  z.object({ kind: z.literal('INSUFFICIENT_INPUT'), reason: z.string().max(1600), question: z.string().max(800) }).strict(),
  z.object({ kind: z.literal('NO_NEW_CAPABILITY'), reason: z.string().max(1600) }).strict(),
]);
