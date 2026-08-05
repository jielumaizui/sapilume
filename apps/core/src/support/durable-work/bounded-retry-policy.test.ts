import { describe, expect, it } from 'vitest';
import { BoundedRetryPolicy } from './bounded-retry-policy.js';

describe('BoundedRetryPolicy', () => {
  it('is deterministic, exponential and jitter-bounded per work item', () => {
    const policy = new BoundedRetryPolicy({
      maxAttempts: 5,
      baseDelayMs: 250,
      jitterRatio: 0.2,
    });

    const first = policy.delayMs(1, 'work-a');
    expect(first).toBe(policy.delayMs(1, 'work-a'));
    expect(first).toBeGreaterThanOrEqual(200);
    expect(first).toBeLessThanOrEqual(300);
    expect(policy.delayMs(2, 'work-a')).toBeGreaterThanOrEqual(400);
    expect(policy.delayMs(2, 'work-a')).toBeLessThanOrEqual(600);
    expect(policy.delayMs(1, 'work-b')).not.toBe(first);
  });

  it('refuses an unbounded, terminal or malformed retry request', () => {
    expect(
      () => new BoundedRetryPolicy({ maxAttempts: 0, baseDelayMs: 250, jitterRatio: 0.2 }),
    ).toThrow(/invalid/);
    expect(
      () => new BoundedRetryPolicy({ maxAttempts: 5, baseDelayMs: 0, jitterRatio: 0.2 }),
    ).toThrow(/invalid/);
    expect(
      () => new BoundedRetryPolicy({ maxAttempts: 5, baseDelayMs: 250, jitterRatio: 1 }),
    ).toThrow(/invalid/);

    const policy = new BoundedRetryPolicy({
      maxAttempts: 2,
      baseDelayMs: 10,
      jitterRatio: 0,
    });
    expect(policy.delayMs(1, 'work')).toBe(10);
    expect(() => policy.delayMs(2, 'work')).toThrow(/outside/);
    expect(() => policy.delayMs(1, '')).toThrow(/non-empty/);
  });
});
