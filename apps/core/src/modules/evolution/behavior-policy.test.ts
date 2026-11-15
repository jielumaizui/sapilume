import { describe, expect, it } from 'vitest';
import {
  BASELINE_BEHAVIOR_BUNDLE,
  BASELINE_BEHAVIOR_DIGEST,
  BehaviorPolicyBundleSchema,
  behaviorPolicyDigest,
  changesOnlyTarget,
  decisionSupportDelivery,
  nextBehaviorPolicyBundle,
} from './behavior-policy.js';

describe('versioned behavior policy', () => {
  it('keeps the canonical baseline digest stable when shared defaults receive an accidental write', () => {
    const before = behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE);
    const budget = BASELINE_BEHAVIOR_BUNDLE.context.optionalBudgetPercent;
    try {
      Reflect.set(BASELINE_BEHAVIOR_BUNDLE.context, 'optionalBudgetPercent', 75);
      expect(behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE)).toBe(before);
    } finally {
      Reflect.set(BASELINE_BEHAVIOR_BUNDLE.context, 'optionalBudgetPercent', budget);
    }
  });

  it('reads historical V1 without changing its bytes or digest and keeps P5 disabled', () => {
    const bytes = JSON.stringify(BASELINE_BEHAVIOR_BUNDLE);
    const digest = behaviorPolicyDigest(BASELINE_BEHAVIOR_BUNDLE);
    expect(digest).toBe(BASELINE_BEHAVIOR_DIGEST);
    expect(decisionSupportDelivery(BehaviorPolicyBundleSchema.parse(JSON.parse(bytes)))).toEqual({ state: 'DISABLED_NO_USER_ENABLEMENT' });
    expect(JSON.stringify(BehaviorPolicyBundleSchema.parse(JSON.parse(bytes)))).toBe(bytes);
    expect(behaviorPolicyDigest(BehaviorPolicyBundleSchema.parse(JSON.parse(bytes)))).toBe(digest);
  });

  it('writes an explicit V2 candidate with only one decision-support delivery field changed', () => {
    const baseline = nextBehaviorPolicyBundle(BASELINE_BEHAVIOR_BUNDLE);
    const enabled = BehaviorPolicyBundleSchema.parse({
      ...baseline,
      decisionSupportDelivery: { state: 'ENABLED', cadence: 'QUIET', expressionDepth: 'COMPACT' },
    });
    const candidate = BehaviorPolicyBundleSchema.parse({
      ...enabled,
      decisionSupportDelivery: { state: 'ENABLED', cadence: 'NORMAL', expressionDepth: 'COMPACT' },
    });
    expect(decisionSupportDelivery(baseline)).toEqual({ state: 'DISABLED_NO_USER_ENABLEMENT' });
    expect(changesOnlyTarget(baseline, enabled, 'DECISION_SUPPORT_DELIVERY_V1')).toBe(true);
    expect(changesOnlyTarget(enabled, candidate, 'DECISION_SUPPORT_DELIVERY_V1')).toBe(true);
    expect(changesOnlyTarget(baseline, candidate, 'DECISION_SUPPORT_DELIVERY_V1')).toBe(false);
    expect(changesOnlyTarget(enabled, { ...candidate, nudge: { mode: 'QUIET' } }, 'DECISION_SUPPORT_DELIVERY_V1')).toBe(false);
  });

  it('fails closed on unknown versions and incomplete V2 values', () => {
    expect(BehaviorPolicyBundleSchema.safeParse({ ...BASELINE_BEHAVIOR_BUNDLE, schemaVersion: 3 }).success).toBe(false);
    expect(BehaviorPolicyBundleSchema.safeParse({ ...BASELINE_BEHAVIOR_BUNDLE, schemaVersion: 2 }).success).toBe(false);
    expect(BehaviorPolicyBundleSchema.safeParse({ ...BASELINE_BEHAVIOR_BUNDLE, schemaVersion: 2, decisionSupportDelivery: { state: 'ENABLED' } }).success).toBe(
      false,
    );
  });
});
