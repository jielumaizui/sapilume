import { describe, expect, it } from 'vitest';
import type { CognitionFailureTrace } from '../cognition/cognition-failure-trace.js';
import { compareCognitionRetryTrace } from './cognition-retry-comparison.js';

function trace(statuses: readonly CognitionFailureTrace['rounds'][number]['status'][], effectiveMaxRounds: number): CognitionFailureTrace {
  return {
    operationId: 'operation',
    createdAtMs: 1,
    terminalAtMs: 100,
    terminalSeq: 1,
    state: statuses.at(-1) === 'SUCCEEDED' ? 'completed' : 'failed',
    failureCode: null,
    effectiveMaxRounds,
    guidanceAssetId: null,
    policyCandidateId: null,
    policyEvaluationId: null,
    sourceRefs: [{ sourceId: 'source', sourceRevisionId: 'revision' }],
    orphanAttemptCount: 0,
    preparation: {
      profileId: 'profile',
      profileGeneration: 1,
      destinationFingerprint: 'destination',
      capabilityFingerprint: 'capability',
      targetSpanIds: ['span'],
      contextSpanIds: [],
      candidateRevisionIds: [],
      referenceTimeMs: 1,
      inputBindingDigest: 'binding',
      attemptLimit: 3,
      repairLimit: 1,
    },
    rounds: statuses.map((status, index) => ({
      roundNo: index + 1,
      modelCallId: `call-${index}`,
      status,
      inputBindingDigest: 'binding',
      attemptLimit: 3,
      repairLimit: 1,
      httpAttempts: 3,
      repairUsed: 0,
      latencyMs: 100,
      attempts: [1, 2, 3].map((ordinal) => ({
        ordinal,
        roundNo: index + 1,
        state: 'FAILED' as const,
        profileId: 'profile',
        profileGeneration: 1,
        destinationFingerprint: 'destination',
      })),
    })),
  };
}

describe('Cognition retry prefix comparison', () => {
  it('keeps first-round success on one round and counts nine actual attempts across three rounds', () => {
    expect(compareCognitionRetryTrace(trace(['SUCCEEDED'], 3), 3, 2)).toMatchObject({
      kind: 'SAME_SUCCESS',
      baselineAttempts: 3,
      candidateAttempts: 3,
    });
    expect(compareCognitionRetryTrace(trace(['TRANSIENT_FAILURE', 'TRANSIENT_FAILURE', 'SUCCEEDED'], 3), 2, 3)).toMatchObject({
      kind: 'RECOVERY_GAIN',
      baselineAttempts: 6,
      candidateAttempts: 9,
    });
    expect(compareCognitionRetryTrace(trace(['TRANSIENT_FAILURE', 'SUCCEEDED'], 2), 2, 1).kind).toBe('RECOVERY_LOSS');
  });

  it('does not invent later recovery or call two failed arms a success', () => {
    expect(compareCognitionRetryTrace(trace(['TRANSIENT_FAILURE'], 1), 1, 2).kind).toBe('CENSORED');
    expect(compareCognitionRetryTrace(trace(['TRANSIENT_FAILURE', 'TRANSIENT_FAILURE'], 2), 2, 1)).toMatchObject({
      kind: 'REMAINED_FAILED',
      baselineAttempts: 6,
      candidateAttempts: 3,
    });
  });

  it('rejects incomplete or changed call facts', () => {
    const complete = trace(['TRANSIENT_FAILURE', 'SUCCEEDED'], 2);
    expect(compareCognitionRetryTrace({ ...complete, orphanAttemptCount: 1 }, 2, 1).kind).toBe('INPUT_UNAVAILABLE');
    const changed = {
      ...complete,
      rounds: complete.rounds.map((round, index) => (index === 1 ? { ...round, inputBindingDigest: 'different' } : round)),
    };
    expect(compareCognitionRetryTrace(changed, 2, 1).kind).toBe('INPUT_UNAVAILABLE');
  });
});
