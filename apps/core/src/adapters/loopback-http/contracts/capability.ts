export { ProblemEpisodePageSchema, ProblemAssociationReceiptSchema } from '../../../modules/cognition/problem-association.js';
export type { CorrectProblemAssociation } from '../../../modules/cognition/problem-association.js';
import { ProductChangeViewSchema } from '../../../modules/evolution/product-change-proposal.js';

export type { ProductChangeContinuation, ProductChangeView } from '../../../modules/evolution/product-change-proposal.js';
export {
  ProductChangeContinuationSchema,
  ProductChangeLearningRefSchema,
  ProductChangeViewSchema,
  productChangeMarkdown,
} from '../../../modules/evolution/product-change-proposal.js';

import { z } from 'zod';
import { ActionExecutionSchema } from '../../../modules/action/action-execution-contract.js';
import { AnalysisResultSchema } from '../../../modules/action/analysis-result.js';
import { ResultViewSpecSchema } from '../../../modules/action/result-view.js';
import { ProblemSourceRefSchema, ProblemThreadSchema } from '../../../modules/cognition/problem-thread.js';
import { LearningMethodRefSchema } from '../../../modules/evolution/learning-method-contract.js';
import { LearningMethodComparisonViewSchema } from '../../../modules/evolution/learning-method-view.js';
export { LearningMethodOpportunitySchema, LearningMethodSlotResultSchema } from '../../../modules/evolution/learning-method-view.js';
export type { LearningMethodOpportunity } from '../../../modules/evolution/learning-method-view.js';
export const LearningMethodActivationResultSchema = z
  .object({ candidateId: z.string().uuid(), evaluationId: z.string().uuid(), slotRevision: z.number().int().positive() })
  .strict();

export type { ActionExecution } from '../../../modules/action/action-execution-contract.js';
export type { ProblemSourceRef, ProblemThread } from '../../../modules/cognition/problem-thread.js';
export { ActionExecutionSchema, ProblemSourceRefSchema, ProblemThreadSchema };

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
  analysisResult: AnalysisResultSchema.nullable(),
  evidenceRefs: z.array(ProblemSourceRefSchema).max(22),
  steps: z
    .array(
      z
        .object({
          kind: z.enum([
            'read_evidence',
            'select_context',
            'infer',
            'request_observation',
            'infer_once',
            'compute',
            'invoke_capability',
            'emit_result',
            'unavailable',
          ]),
          nodeId: z.number().int().min(1).max(156),
          attemptNo: z.number().int().positive(),
          state: z.enum(['READY', 'RESERVED', 'SENT', 'RESULT_COMMITTED', 'FAILED', 'SENT_RESULT_UNKNOWN', 'SKIPPED']),
        })
        .strict(),
    )
    .max(312),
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
export type { ResultViewSpec } from '../../../modules/action/result-view.js';
export { ResultViewSpecSchema, resultValueAtPointer } from '../../../modules/action/result-view.js';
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
    outputRole: z.enum(['TASK_METHOD', 'LEARNING_METHOD']),
    methodRef: LearningMethodRefSchema.nullable(),
    learningMethod: LearningMethodComparisonViewSchema.nullable(),
    productChange: ProductChangeViewSchema.nullable(),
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
      programCount: z.number().int().min(0).max(4),
    })
    .strict(),
  z.object({ kind: z.literal('INSUFFICIENT_INPUT'), reason: z.string().max(1600), question: z.string().max(800) }).strict(),
  z.object({ kind: z.literal('NO_NEW_CAPABILITY'), reason: z.string().max(1600) }).strict(),
]);

export { CapabilityActivationCommandSchema, CapabilityActivationViewSchema } from '../../../modules/evolution/evolution-capability-contract.js';

import { CapabilityActivationViewSchema } from '../../../modules/evolution/evolution-capability-contract.js';
export const CapabilityActivationResultSchema = z
  .object({
    candidateId: z.string().uuid(),
    capabilityId: z.string().uuid(),
    evaluationId: z.string().uuid(),
    slotRevision: z.number().int().positive(),
    ucChoiceRevision: z.number().int().positive(),
  })
  .strict();
export const CapabilityLibraryPageSchema = z
  .object({
    items: z.array(z.object({ evaluationId: z.string().uuid(), capability: CapabilityActivationViewSchema.nullable() }).strict()).max(30),
    nextCursor: z.object({ createdAtMs: z.number().int().nonnegative(), evaluationId: z.string().uuid() }).strict().nullable(),
  })
  .strict();

export type { AnalysisResult } from '../../../modules/action/analysis-result.js';
export { AnalysisResultSchema } from '../../../modules/action/analysis-result.js';
