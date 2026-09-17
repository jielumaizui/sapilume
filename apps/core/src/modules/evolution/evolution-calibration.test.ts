import { expect, it } from 'vitest';
import { pairedCalibration, reliabilityBins } from './evolution-calibration.js';

it('scores only explicit independent WIN and LOSS without turning TIE or unknown into binary outcomes', () => {
  const units = [
    { split: 'TRAINING', choice: 'B', leftArm: 'CANDIDATE' },
    { split: 'VERIFICATION', choice: 'A', leftArm: 'CANDIDATE' },
    { split: 'VERIFICATION', choice: 'A', leftArm: 'BASELINE' },
    { split: 'VERIFICATION', choice: 'TIE', leftArm: 'BASELINE' },
    { split: 'VERIFICATION', choice: 'BOTH_BAD', leftArm: 'CANDIDATE' },
    { split: 'VERIFICATION', choice: 'UNKNOWN', leftArm: null },
  ] as const;
  expect(pairedCalibration({ predictedWinRate: 0.75 }, units)).toEqual({
    state: 'AVAILABLE',
    counts: { win: 1, loss: 1, tie: 1, bothBad: 1, unknown: 1 },
    binaryCount: 2,
    brier: 0.3125,
    bias: 0.25,
  });
  expect(pairedCalibration({ kind: 'NOT_ESTIMATED' }, units)).toMatchObject({ state: 'NOT_ESTIMATED', binaryCount: 2, brier: null });
});

it('opens five fixed reliability bins only for twenty unique independent judgments from multiple evaluations', () => {
  const samples = Array.from({ length: 20 }, (_, index) => ({
    evaluationId: index < 10 ? 'first' : 'second',
    unitId: `unit-${index}`,
    predictedWinRate: index / 20,
    won: index % 2 === 0,
  }));
  expect(reliabilityBins(samples.slice(0, 19)).state).toBe('INSUFFICIENT');
  expect(reliabilityBins([...samples.slice(0, 19), samples[0]!]).state).toBe('INSUFFICIENT');
  const result = reliabilityBins(samples);
  expect(result).toMatchObject({ state: 'READY', sampleCount: 20 });
  expect(result.bins).toHaveLength(5);
  expect(result.bins!.map((bin) => bin.count)).toEqual([4, 4, 4, 4, 4]);
  expect(reliabilityBins(samples.map((sample) => ({ ...sample, evaluationId: 'only-one' })))).toMatchObject({ state: 'INSUFFICIENT' });
});
