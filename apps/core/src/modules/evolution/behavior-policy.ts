import { createHash } from 'node:crypto';
import { z } from 'zod';
import { validCognitionGuidance } from '../cognition/cognition-model-port.js';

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
        guidanceText: z.string().refine(validCognitionGuidance, 'guidance exceeds its bound or requests prohibited authority'),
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

export function contextQaDigest(bundle: BehaviorPolicyBundle): string {
  return behaviorPolicyDigest({ ...BASELINE_BEHAVIOR_BUNDLE, context: bundle.context, llm: bundle.llm });
}

export function changesOnlyTarget(
  baseline: BehaviorPolicyBundle,
  candidate: BehaviorPolicyBundle,
  target: 'CONTEXT_SELECTION_V1' | 'COGNITION_GUIDANCE_V1' | 'COGNITION_RETRY_BUDGET_V1' | 'SAPILUME_LLM_ROUTE_V1' | 'IMPROVEMENT_NUDGE_V1',
): boolean {
  const changed = [
    [baseline.context.weightMode !== candidate.context.weightMode, 'CONTEXT_SELECTION_V1'],
    [baseline.context.route !== candidate.context.route, 'CONTEXT_SELECTION_V1'],
    [baseline.context.optionalBudgetPercent !== candidate.context.optionalBudgetPercent, 'CONTEXT_SELECTION_V1'],
    [baseline.cognition.guidanceText !== candidate.cognition.guidanceText, 'COGNITION_GUIDANCE_V1'],
    [baseline.cognition.maxRetryRounds !== candidate.cognition.maxRetryRounds, 'COGNITION_RETRY_BUDGET_V1'],
    [baseline.llm.profileRef !== candidate.llm.profileRef, 'SAPILUME_LLM_ROUTE_V1'],
    [baseline.nudge.mode !== candidate.nudge.mode, 'IMPROVEMENT_NUDGE_V1'],
  ].filter(([differs]) => differs);
  return changed.length === 1 && changed[0]![1] === target;
}
