import { createHash } from 'node:crypto';
import { BASELINE_BEHAVIOR_BUNDLE, BehaviorPolicyBundleSchema, type BehaviorPolicyBundle } from './behavior-policy-contract.js';

export {
  BASELINE_BEHAVIOR_BUNDLE,
  BehaviorPolicyBundleSchema,
  changesOnlyTarget,
  decisionSupportDelivery,
  nextBehaviorPolicyBundle,
  type BehaviorPolicyBundle,
  type DecisionSupportDelivery,
} from './behavior-policy-contract.js';

export function behaviorPolicyDigest(bundle: BehaviorPolicyBundle): string {
  return createHash('sha256')
    .update(JSON.stringify(BehaviorPolicyBundleSchema.parse(bundle)))
    .digest('hex');
}

export function contextQaDigest(bundle: BehaviorPolicyBundle): string {
  return behaviorPolicyDigest({ ...BASELINE_BEHAVIOR_BUNDLE, context: bundle.context, llm: bundle.llm });
}
