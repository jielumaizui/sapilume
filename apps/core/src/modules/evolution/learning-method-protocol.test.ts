import { describe, it, expect } from 'vitest';
import { learningMethodProtocolFixture } from '../../test-support/learning-method-protocol-fixture.js';
import { assessLearningMethodProtocol, learningMethodSequence, LearningMethodProtocolSchema, type LearningMethodTrial } from './learning-method-protocol.js';

const complete = (protocol: ReturnType<typeof learningMethodProtocolFixture>): { -readonly [K in keyof LearningMethodTrial]: LearningMethodTrial[K] }[] =>
  learningMethodSequence(protocol, 'VERIFICATION').map((item) => ({
    ordinal: item.ordinal,
    success: 1,
    tokens: item.arm === 'OLD' ? 100 : 70,
    elapsedMs: 20,
    rework: 0,
    criticalFailure: false,
  }));

describe('protected L3 fixed endpoint', () => {
  it('has six independent new gaps and two independent attempts per arm, with one fixed 24-attempt denominator', () => {
    const p = learningMethodProtocolFixture(),
      sequence = learningMethodSequence(p, 'VERIFICATION');
    expect(sequence).toHaveLength(24);
    expect(learningMethodSequence(p, 'TRAINING').every((item) => !p.gaps.some((gap) => gap.gapId === item.gapId))).toBe(true);
    expect(new Set(sequence.map((item) => item.seed)).size).toBe(24);
    expect(sequence.slice(0, 8).map((item) => item.arm)).toEqual(['OLD', 'NEW', 'OLD', 'NEW', 'NEW', 'OLD', 'NEW', 'OLD']);
    for (const gap of p.gaps) {
      const rows = sequence.filter((item) => item.gapId === gap.gapId);
      expect(rows.filter((item) => item.arm === 'OLD')).toHaveLength(2);
      expect(rows.filter((item) => item.arm === 'NEW')).toHaveLength(2);
    }
    expect(LearningMethodProtocolSchema.safeParse({ ...p, gaps: p.gaps.map((gap) => ({ ...gap, family: 'TIME_ALIGNMENT' })) }).success).toBe(false);
    expect(LearningMethodProtocolSchema.safeParse({ ...p, trainingSeeds: [1, 1, 3, 4, 5, 6] }).success).toBe(false);
    expect(LearningMethodProtocolSchema.safeParse({ ...p, trainingGapIds: [p.gaps[0]!.gapId, ...p.trainingGapIds.slice(1)] }).success).toBe(false);
    expect(LearningMethodProtocolSchema.safeParse({ ...p, facts: [p.facts[0], p.facts[0], p.facts[0]] }).success).toBe(false);
  });
  it('supports a paired token improvement while keeping zero old rework unestimated', () => {
    const p = learningMethodProtocolFixture(),
      result = assessLearningMethodProtocol(p, complete(p));
    expect(result).toMatchObject({
      state: 'QUALIFIED',
      reasonCode: 'L3_PROTOCOL_PASSED',
      metrics: { completedAttempts: 24, independentGaps: 6, reworkReduction: null, successGain: 0, intervals: { tokens: [30, 30], rework: [0, 0] } },
    });
    expect(result.metrics?.tokenReduction).toBeCloseTo(0.3);
  });
  it('averages both repeats and retains an uncertain improvement as INCONCLUSIVE', () => {
    const p = learningMethodProtocolFixture(),
      rows = complete(p),
      sequence = learningMethodSequence(p, 'VERIFICATION');
    for (const row of rows) if (sequence[row.ordinal]!.arm === 'NEW') row.tokens = Math.floor(row.ordinal / 4) === 5 ? 330 : 10;
    const result = assessLearningMethodProtocol(p, rows);
    expect(result).toMatchObject({ state: 'INCONCLUSIVE', reasonCode: 'L3_GAIN_NOT_SUPPORTED' });
    expect(result.metrics!.tokenReduction).toBeGreaterThan(0.2);
    expect(result.metrics!.intervals.tokens[0]).toBeLessThan(0);
    rows[0]!.success = 0;
    const averaged = assessLearningMethodProtocol(p, rows);
    expect(averaged.metrics!.groups[0]!.old.success).toBe(0.5);
  });
  it('requires two gap equivalents and a positive paired interval for a success claim', () => {
    const p = learningMethodProtocolFixture(),
      rows = complete(p),
      sequence = learningMethodSequence(p, 'VERIFICATION');
    for (const row of rows) {
      row.tokens = 100;
      if (sequence[row.ordinal]!.arm === 'OLD') row.success = 0;
    }
    expect(assessLearningMethodProtocol(p, rows)).toMatchObject({ state: 'QUALIFIED', metrics: { successGain: 6, intervals: { success: [1, 1] } } });
  });
  it('keeps failure, critical error and unknown usage in the fixed denominator', () => {
    const p = learningMethodProtocolFixture(),
      rows = complete(p),
      sequence = learningMethodSequence(p, 'VERIFICATION');
    const fresh = rows.find((row) => sequence[row.ordinal]!.arm === 'NEW')!;
    fresh.success = 0;
    expect(assessLearningMethodProtocol(p, rows)).toMatchObject({ state: 'REJECTED', reasonCode: 'LEARNER_SUCCESS_REGRESSION' });
    fresh.success = null;
    expect(assessLearningMethodProtocol(p, rows)).toMatchObject({ state: 'INCONCLUSIVE', completedAttempts: 24 });
    fresh.criticalFailure = true;
    expect(assessLearningMethodProtocol(p, rows)).toMatchObject({ state: 'REJECTED', reasonCode: 'CRITICAL_FAILURE' });
    fresh.criticalFailure = false;
    fresh.success = 1;
    fresh.tokens = null;
    expect(assessLearningMethodProtocol(p, rows)).toMatchObject({ state: 'INCONCLUSIVE', completedAttempts: 24 });
    expect(assessLearningMethodProtocol(p, rows.slice(0, 23))).toMatchObject({ state: 'INCONCLUSIVE', completedAttempts: 23 });
    expect(() => assessLearningMethodProtocol(p, [...rows, rows[0]!])).toThrow('LEARNING_METHOD_TRIAL_IDENTITY_INVALID');
  });
});
