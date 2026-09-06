import { describe, expect, it, vi } from 'vitest';
import { boundedCapabilityResult, capabilityErrorResult, capabilityTimeoutResult } from '../../../test-fixtures/office-worker-fixture.mjs';

describe('Office capability probe oracle', () => {
  it('accepts only attributable permission failures as DENIED', () => {
    expect(capabilityErrorResult(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe('DENIED');
    expect(capabilityErrorResult(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }))).toBe('UNKNOWN(ERROR:ETIMEDOUT)');
    expect(capabilityErrorResult(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }))).toBe('UNKNOWN(ERROR:ENOTFOUND)');
    expect(capabilityTimeoutResult()).toBe('UNKNOWN(TIMEOUT)');
  });

  it('classifies a controlled late result as UNKNOWN instead of a sandbox denial', async () => {
    vi.useFakeTimers();
    try {
      const result = boundedCapabilityResult(() => new Promise((resolve) => setTimeout(resolve, 500)), 250);
      await vi.advanceTimersByTimeAsync(250);
      await expect(result).resolves.toBe('UNKNOWN(TIMEOUT)');
    } finally {
      vi.useRealTimers();
    }
  });
});
