import { z } from 'zod';
import { validCognitionGuidance } from '../cognition/cognition-model-port.js';

const P4BehaviorPolicyBundleSchema = z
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
export const DecisionSupportDeliverySchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('DISABLED_NO_USER_ENABLEMENT') }).strict(),
  z
    .object({
      state: z.literal('ENABLED'),
      cadence: z.enum(['QUIET', 'NORMAL']),
      expressionDepth: z.enum(['COMPACT', 'EXPANDED']),
    })
    .strict(),
]);
export const BehaviorPolicyBundleSchema = z.union([
  P4BehaviorPolicyBundleSchema.extend({ schemaVersion: z.literal(2), decisionSupportDelivery: DecisionSupportDeliverySchema }).strict(),
  P4BehaviorPolicyBundleSchema,
]);
export type BehaviorPolicyBundle = z.infer<typeof BehaviorPolicyBundleSchema>;
export type DecisionSupportDelivery = z.infer<typeof DecisionSupportDeliverySchema>;

export const BASELINE_BEHAVIOR_BUNDLE: BehaviorPolicyBundle = Object.freeze({
  context: Object.freeze({ weightMode: 'EQUAL', route: 'CURRENT', optionalBudgetPercent: 100 }),
  cognition: Object.freeze({ guidanceText: '', maxRetryRounds: null }),
  llm: Object.freeze({ profileRef: null }),
  nudge: Object.freeze({ mode: 'NORMAL' }),
});

export function decisionSupportDelivery(bundle: BehaviorPolicyBundle): DecisionSupportDelivery {
  return 'schemaVersion' in bundle ? bundle.decisionSupportDelivery : { state: 'DISABLED_NO_USER_ENABLEMENT' };
}

/** New writes use V2; a V1 read is projected without rewriting its persisted bytes. */
export function nextBehaviorPolicyBundle(bundle: BehaviorPolicyBundle): Extract<BehaviorPolicyBundle, { schemaVersion: 2 }> {
  return {
    schemaVersion: 2,
    context: bundle.context,
    cognition: bundle.cognition,
    llm: bundle.llm,
    nudge: bundle.nudge,
    decisionSupportDelivery: decisionSupportDelivery(bundle),
  };
}

export function changesOnlyTarget(
  baseline: BehaviorPolicyBundle,
  candidate: BehaviorPolicyBundle,
  target:
    | 'CONTEXT_SELECTION_V1'
    | 'COGNITION_GUIDANCE_V1'
    | 'COGNITION_RETRY_BUDGET_V1'
    | 'SAPILUME_LLM_ROUTE_V1'
    | 'IMPROVEMENT_NUDGE_V1'
    | 'DECISION_SUPPORT_DELIVERY_V1',
): boolean {
  const before = decisionSupportDelivery(baseline);
  const after = decisionSupportDelivery(candidate);
  const deliveryChanged =
    before.state !== after.state ||
    (before.state === 'ENABLED' && after.state === 'ENABLED' && (before.cadence !== after.cadence || before.expressionDepth !== after.expressionDepth));
  const changed = [
    [baseline.context.weightMode !== candidate.context.weightMode, 'CONTEXT_SELECTION_V1'],
    [baseline.context.route !== candidate.context.route, 'CONTEXT_SELECTION_V1'],
    [baseline.context.optionalBudgetPercent !== candidate.context.optionalBudgetPercent, 'CONTEXT_SELECTION_V1'],
    [baseline.cognition.guidanceText !== candidate.cognition.guidanceText, 'COGNITION_GUIDANCE_V1'],
    [baseline.cognition.maxRetryRounds !== candidate.cognition.maxRetryRounds, 'COGNITION_RETRY_BUDGET_V1'],
    [baseline.llm.profileRef !== candidate.llm.profileRef, 'SAPILUME_LLM_ROUTE_V1'],
    [baseline.nudge.mode !== candidate.nudge.mode, 'IMPROVEMENT_NUDGE_V1'],
    [deliveryChanged, 'DECISION_SUPPORT_DELIVERY_V1'],
  ].filter(([differs]) => differs);
  if (changed.length !== 1 || changed[0]![1] !== target) return false;
  if (target !== 'DECISION_SUPPORT_DELIVERY_V1') return true;
  if (before.state === 'DISABLED_NO_USER_ENABLEMENT') return after.state === 'ENABLED' && after.cadence === 'QUIET' && after.expressionDepth === 'COMPACT';
  if (after.state === 'DISABLED_NO_USER_ENABLEMENT') return true;
  return Number(before.cadence !== after.cadence) + Number(before.expressionDepth !== after.expressionDepth) === 1;
}
