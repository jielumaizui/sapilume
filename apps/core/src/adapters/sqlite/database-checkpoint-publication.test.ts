import { describe, expect, it } from 'vitest';
import { WINDOWS_CHECKPOINT_BURST_ATTEMPT_LIMIT, WindowsCheckpointBurst } from './database-checkpoint-burst.js';
import {
  WINDOWS_CHECKPOINT_MAX_DEFERRAL_MS,
  WINDOWS_CHECKPOINT_MIN_INTERVAL_MS,
  WINDOWS_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES,
  WINDOWS_CHECKPOINT_QUIET_MS,
  WindowsCheckpointPublication,
} from './database-checkpoint-publication.js';

describe('Windows checkpoint publication', () => {
  it('keeps the reviewed quiet and emergency bounds exact', () => {
    expect({
      quietMs: WINDOWS_CHECKPOINT_QUIET_MS,
      minimumIntervalMs: WINDOWS_CHECKPOINT_MIN_INTERVAL_MS,
      maximumDeferralMs: WINDOWS_CHECKPOINT_MAX_DEFERRAL_MS,
      physicalWalEmergencyBytes: WINDOWS_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES,
      burstAttemptLimit: WINDOWS_CHECKPOINT_BURST_ATTEMPT_LIMIT,
    }).toEqual({
      quietMs: 250,
      minimumIntervalMs: 1_000,
      maximumDeferralMs: 8_000,
      physicalWalEmergencyBytes: 512 * 1024 * 1024,
      burstAttemptLimit: 2,
    });
  });

  it('coalesces the exact pending generation and publishes only after the writer is quiet', () => {
    const publication = new WindowsCheckpointPublication();
    expect(publication.dueInMs(0, Number.NEGATIVE_INFINITY, 0)).toBeUndefined();

    publication.register(1n, 100);
    publication.register(2n, 100 + WINDOWS_CHECKPOINT_QUIET_MS - 1);
    expect(publication.takeDue(100 + WINDOWS_CHECKPOINT_QUIET_MS, Number.NEGATIVE_INFINITY, 0)).toBeUndefined();
    expect(publication.takeDue(100 + 2 * WINDOWS_CHECKPOINT_QUIET_MS - 1, Number.NEGATIVE_INFINITY, 0)).toBe(2n);
    expect(publication.dueInMs(100 + 2 * WINDOWS_CHECKPOINT_QUIET_MS, Number.NEGATIVE_INFINITY, 0)).toBeUndefined();
  });

  it('keeps the first-pending deadline fixed under continuous writes and enforces max deferral', () => {
    const publication = new WindowsCheckpointPublication();
    publication.register(1n, 0);
    let expectedGeneration = 1n;
    for (let now = WINDOWS_CHECKPOINT_QUIET_MS - 1; now < WINDOWS_CHECKPOINT_MAX_DEFERRAL_MS; now += WINDOWS_CHECKPOINT_QUIET_MS - 1) {
      expectedGeneration = BigInt(now + 1);
      publication.register(expectedGeneration, now);
      expect(publication.takeDue(now, Number.NEGATIVE_INFINITY, 0)).toBeUndefined();
    }
    expect(publication.takeDue(WINDOWS_CHECKPOINT_MAX_DEFERRAL_MS, Number.NEGATIVE_INFINITY, 0)).toBe(expectedGeneration);
  });

  it('uses one physical-WAL high-water edge to bypass only the interval and rearms below the threshold', () => {
    const publication = new WindowsCheckpointPublication();
    publication.register(1n, 2_000);
    expect(publication.takeDue(2_000 + WINDOWS_CHECKPOINT_QUIET_MS, 2_000, 0)).toBeUndefined();
    expect(publication.dueInMs(2_000 + WINDOWS_CHECKPOINT_QUIET_MS, 2_000, 0)).toBe(WINDOWS_CHECKPOINT_MIN_INTERVAL_MS - WINDOWS_CHECKPOINT_QUIET_MS);
    expect(publication.takeDue(2_001, 2_000, WINDOWS_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES)).toBeUndefined();
    expect(publication.dueInMs(2_001, 2_000, WINDOWS_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES)).toBe(WINDOWS_CHECKPOINT_QUIET_MS - 1);
    expect(publication.takeDue(2_000 + WINDOWS_CHECKPOINT_QUIET_MS, 2_000, WINDOWS_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES)).toBe(1n);

    publication.register(2n, 2_251);
    expect(publication.dueInMs(2_252, 2_250, WINDOWS_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES)).toBe(WINDOWS_CHECKPOINT_MIN_INTERVAL_MS - 2);
    expect(publication.dueInMs(2_253, 2_250, WINDOWS_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES - 1)).toBe(WINDOWS_CHECKPOINT_MIN_INTERVAL_MS - 3);
    expect(publication.takeDue(2_501, 2_250, WINDOWS_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES)).toBe(2n);
  });

  it('lets an explicit barrier take pending work without waiting for quiet or minimum interval', () => {
    const publication = new WindowsCheckpointPublication();
    publication.register(7n, 100);
    expect(publication.takeDue(100, 100, 0)).toBeUndefined();
    expect(publication.takeNow(0)).toBe(7n);
    expect(publication.dueInMs(100, 100, 0)).toBeUndefined();
  });

  it('restores a taken generation without discarding newer work and acknowledges only an exact cut', () => {
    const publication = new WindowsCheckpointPublication();
    publication.register(1n, 100);
    const first = publication.takeDue(100 + WINDOWS_CHECKPOINT_QUIET_MS, Number.NEGATIVE_INFINITY, 0);
    expect(first).toBe(1n);
    publication.register(2n, 400);
    publication.restore(first!, 500);
    publication.acknowledgeThrough(1n);
    expect(publication.takeDue(500 + WINDOWS_CHECKPOINT_QUIET_MS - 1, Number.NEGATIVE_INFINITY, 0)).toBeUndefined();
    expect(publication.takeNow(0)).toBe(2n);
    publication.register(2n, 800);
    publication.acknowledgeThrough(2n);
    expect(publication.dueInMs(800, Number.NEGATIVE_INFINITY, 0)).toBeUndefined();
  });
});

describe('Windows checkpoint burst', () => {
  it('keeps one immutable generation and one two-attempt mixed-outcome budget', () => {
    const incomplete = new Error('incomplete');
    const thrown = new Error('thrown');
    const burst = new WindowsCheckpointBurst(7n);

    burst.beginAttempt();
    burst.recordFailure(incomplete);
    expect(burst.canAttempt).toBe(true);
    burst.beginAttempt();
    burst.recordFailure(thrown);
    expect(burst.canAttempt).toBe(false);

    const failure = burst.exhaustedFailure();
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([incomplete, thrown]);
    expect(failure.message).toBe('SQLITE_CHECKPOINT_BURST_EXHAUSTED:7');
  });
});
