import { z } from 'zod';

export const LearningMethodRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('BUILTIN_LEARNER'), version: z.string().min(1).max(80), digest: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(),
  z.object({ kind: z.literal('LEARNED'), capabilityRevisionId: z.string().uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(),
]);
export type LearningMethodRef = z.infer<typeof LearningMethodRefSchema>;
