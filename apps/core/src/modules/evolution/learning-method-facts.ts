import { z } from 'zod';
import { ProblemSourceRefSchema } from '../cognition/problem-thread.js';

export const LEARNER_TRAINING_FAMILIES = ['TIME_ALIGNMENT', 'UNIT_CONVERSION'] as const;
export const LearningMethodFactSchema = z
  .object({
    rootLearningAttemptId: z.string().uuid(),
    learningAttemptId: z.string().uuid(),
    sourceRefs: z
      .array(ProblemSourceRefSchema.extend({ sourceGeneration: z.number().int().positive() }).strict())
      .min(1)
      .max(64),
    finalState: z.string().max(32),
    failureCode: z.string().max(64).nullable(),
    inputInsufficiency: z.string().max(2401).nullable(),
    trainingErrors: z.array(z.object({ family: z.enum(LEARNER_TRAINING_FAMILIES), failureCode: z.string().max(64) }).strict()).max(12),
    candidates: z.number().int().nonnegative(),
    rework: z.number().int().nonnegative(),
    modelCalls: z.number().int().nonnegative(),
    tokens: z.number().int().nonnegative().nullable(),
    elapsedMs: z.number().finite().nonnegative(),
    costMicrousd: z.null(),
    success: z.union([z.literal(0), z.literal(1), z.null()]),
    settledAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type LearningMethodFact = z.infer<typeof LearningMethodFactSchema>;

export function validateLearningMethodFacts(facts: readonly LearningMethodFact[]): void {
  if (
    facts.length < 3 ||
    facts.length > 6 ||
    new Set(facts.map((item) => item.rootLearningAttemptId)).size !== facts.length ||
    new Set(facts.map((item) => item.sourceRefs[0]?.evidenceSpanId)).size !== facts.length
  )
    throw new Error('LEARNING_METHOD_INDEPENDENT_FACTS_REQUIRED');
  for (const fact of facts) LearningMethodFactSchema.parse(fact);
}
