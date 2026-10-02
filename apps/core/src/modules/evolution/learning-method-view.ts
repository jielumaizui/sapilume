import { z } from 'zod';
import { LearningMethodRefSchema } from './learning-method-contract.js';

export const LearningMethodActivationViewSchema = z
  .object({
    candidateId: z.string().uuid(),
    evaluationId: z.string().uuid(),
    title: z.string().max(160),
    slotRevision: z.number().int().nonnegative(),
    active: z.boolean(),
    validUntilMs: z.number().int().positive(),
  })
  .strict();
export type LearningMethodActivationView = z.infer<typeof LearningMethodActivationViewSchema>;
export const LearningMethodComparisonViewSchema = z
  .object({
    state: z.enum(['NOT_STARTED', 'TRAINING', 'COMPARING', 'QUALIFIED', 'REJECTED', 'INCONCLUSIVE', 'EVIDENCE_UNAVAILABLE', 'INVALIDATED', 'CANCELLED']),
    title: z.string().max(160).nullable(),
    completedTrainingAttempts: z.number().int().min(0).max(6),
    completedAttempts: z.number().int().min(0).max(24),
    requiredAttempts: z.literal(24),
    minimumDays: z.number().int().positive().nullable(),
    validUntilMs: z.number().int().positive(),
    budgetWait: z.boolean(),
    modelCalls: z.number().int().nonnegative(),
    tokens: z.number().int().nonnegative().nullable(),
    activation: LearningMethodActivationViewSchema.nullable(),
  })
  .strict();
export const LearningMethodOpportunitySchema = z
  .object({
    settledAttempts: z.number().int().min(0).max(6),
    requiredAttempts: z.literal(3),
    ready: z.boolean(),
    canLearn: z.boolean(),
    modelConfigured: z.boolean(),
    busy: z.boolean(),
    currentMethod: LearningMethodRefSchema,
    slotRevision: z.number().int().nonnegative(),
    title: z.string().max(160).nullable(),
  })
  .strict();
export type LearningMethodOpportunity = z.infer<typeof LearningMethodOpportunitySchema>;
export const LearningMethodSlotResultSchema = z.object({ slotRevision: z.number().int().nonnegative(), currentMethod: LearningMethodRefSchema }).strict();
