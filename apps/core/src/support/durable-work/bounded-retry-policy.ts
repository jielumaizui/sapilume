import { createHash } from 'node:crypto';

export interface BoundedRetryPolicyOptions {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly jitterRatio: number;
}

/**
 * One bounded retry policy shared by every F0 durable owner. The jitter is
 * deterministic per work item and attempt, so restarts do not keep moving a
 * persisted deadline while independent items still avoid retrying in lockstep.
 */
export class BoundedRetryPolicy {
  readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly jitterRatio: number;

  constructor(options: BoundedRetryPolicyOptions) {
    if (
      !Number.isInteger(options.maxAttempts) ||
      options.maxAttempts < 1 ||
      !Number.isInteger(options.baseDelayMs) ||
      options.baseDelayMs < 1 ||
      !Number.isFinite(options.jitterRatio) ||
      options.jitterRatio < 0 ||
      options.jitterRatio >= 1
    ) {
      throw new Error('durable retry policy is invalid');
    }
    this.maxAttempts = options.maxAttempts;
    this.baseDelayMs = options.baseDelayMs;
    this.jitterRatio = options.jitterRatio;
  }

  delayMs(attempt: number, workKey: string): number {
    if (!Number.isInteger(attempt) || attempt < 1 || attempt >= this.maxAttempts) {
      throw new Error('retry delay was requested outside the bounded retry window');
    }
    if (workKey.length === 0) {
      throw new Error('retry work key must be non-empty');
    }
    const exponentialDelay = this.baseDelayMs * 2 ** (attempt - 1);
    const sample = createHash('sha256')
      .update(`${workKey}\u0000${attempt}`)
      .digest()
      .readUInt32BE(0);
    const centered = sample / 0xffffffff - 0.5;
    const multiplier = 1 + centered * 2 * this.jitterRatio;
    const delay = Math.max(1, Math.round(exponentialDelay * multiplier));
    if (!Number.isSafeInteger(delay)) {
      throw new Error('durable retry delay exceeds the safe integer range');
    }
    return delay;
  }
}
