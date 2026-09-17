import { describe, expect, it } from 'vitest';
import type { RetryComparisonKind } from './cognition-retry-comparison.js';
import { assessCognitionRetryBudget, type RetryEvaluatedUnit } from './cognition-retry-gate.js';

function units(split: RetryEvaluatedUnit['split'], kinds: readonly RetryComparisonKind[]): RetryEvaluatedUnit[] {
  return kinds.map((kind) => ({
    split,
    comparison: {
      kind,
      baselineAttempts: kind === 'CENSORED' || kind === 'INPUT_UNAVAILABLE' ? null : kind === 'SAME_SUCCESS' ? 3 : 6,
      candidateAttempts: kind === 'CENSORED' || kind === 'INPUT_UNAVAILABLE' ? null : kind === 'SAME_SUCCESS' ? 3 : 3,
      baselineLatencyMs: kind === 'CENSORED' || kind === 'INPUT_UNAVAILABLE' ? null : kind === 'SAME_SUCCESS' ? 100 : 200,
      candidateLatencyMs: kind === 'CENSORED' || kind === 'INPUT_UNAVAILABLE' ? null : 100,
    },
  }));
}

describe('Cognition retry budget gate', () => {
  const training = units('TRAINING', [
    'SAME_SUCCESS',
    'SAME_SUCCESS',
    'SAME_SUCCESS',
    'SAME_SUCCESS',
    'REMAINED_FAILED',
    'REMAINED_FAILED',
    'REMAINED_FAILED',
    'REMAINED_FAILED',
  ]);
  const verification = units('VERIFICATION', ['SAME_SUCCESS', 'SAME_SUCCESS', 'SAME_SUCCESS', 'SAME_SUCCESS', 'REMAINED_FAILED']);

  it('requires unchanged outcomes and real cost reduction in both splits', () => {
    expect(assessCognitionRetryBudget([...training, ...verification], 2, 1).state).toBe('PASS');
    expect(
      assessCognitionRetryBudget(
        [...training, ...units('VERIFICATION', ['SAME_SUCCESS', 'SAME_SUCCESS', 'SAME_SUCCESS', 'SAME_SUCCESS', 'RECOVERY_LOSS'])],
        2,
        1,
      ),
    ).toMatchObject({ state: 'FAIL', reasonCode: 'RECOVERY_LOSS' });
  });

  it('counts censored facts in coverage and never calls both failed a tie', () => {
    const noFailure = units('VERIFICATION', ['SAME_SUCCESS', 'SAME_SUCCESS', 'SAME_SUCCESS', 'SAME_SUCCESS', 'CENSORED']);
    expect(assessCognitionRetryBudget([...training, ...noFailure], 2, 1).state).toBe('INSUFFICIENT');
    expect(assessCognitionRetryBudget([...training, ...verification, ...units('VERIFICATION', ['CENSORED', 'CENSORED'])], 2, 1).state).toBe('INSUFFICIENT');
  });

  it('requires observed late recovery in training and verification before raising the cap', () => {
    const raisingTraining = units('TRAINING', [
      'SAME_SUCCESS',
      'SAME_SUCCESS',
      'SAME_SUCCESS',
      'SAME_SUCCESS',
      'RECOVERY_GAIN',
      'RECOVERY_GAIN',
      'REMAINED_FAILED',
      'REMAINED_FAILED',
    ]);
    const raisingVerification = units('VERIFICATION', ['SAME_SUCCESS', 'SAME_SUCCESS', 'SAME_SUCCESS', 'SAME_SUCCESS', 'RECOVERY_GAIN', 'RECOVERY_GAIN']);
    expect(assessCognitionRetryBudget([...raisingTraining, ...raisingVerification], 1, 2).state).toBe('PASS');
    expect(assessCognitionRetryBudget([...raisingTraining, ...verification], 1, 2).state).toBe('FAIL');
  });
});
