import { createHash } from 'node:crypto';
import { z } from 'zod';

export const BehaviorPolicyBundleSchema = z
  .object({
    context: z
      .object({
        weightMode: z.enum(['EQUAL', 'LEXICAL_HEAVY', 'VECTOR_HEAVY']),
        route: z.enum(['CURRENT', 'LEXICAL_ONLY', 'HYBRID_NO_RERANK']),
        optionalBudgetPercent: z.union([z.literal(100), z.literal(75), z.literal(50)]),
      })
      .strict(),
    cognition: z
      .object({
        guidanceText: z.string().max(1200),
        maxRetryRounds: z.union([z.literal(1), z.literal(2), z.literal(3)]).nullable(),
      })
      .strict(),
    llm: z.object({ profileRef: z.string().min(1).nullable() }).strict(),
    nudge: z.object({ mode: z.enum(['NORMAL', 'QUIET']) }).strict(),
  })
  .strict();
export type BehaviorPolicyBundle = z.infer<typeof BehaviorPolicyBundleSchema>;

export const BASELINE_BEHAVIOR_BUNDLE: BehaviorPolicyBundle = {
  context: { weightMode: 'EQUAL', route: 'CURRENT', optionalBudgetPercent: 100 },
  cognition: { guidanceText: '', maxRetryRounds: null },
  llm: { profileRef: null },
  nudge: { mode: 'NORMAL' },
};

export function behaviorPolicyDigest(bundle: BehaviorPolicyBundle): string {
  return createHash('sha256')
    .update(JSON.stringify(BehaviorPolicyBundleSchema.parse(bundle)))
    .digest('hex');
}
