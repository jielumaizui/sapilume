import { describe, expect, it } from 'vitest';
import { coreRuntimePlatformPolicyFor } from './core-runtime-platform-policy.js';
import { baselineReadModelPublication } from './read-model-publication.js';
import { windowsReadModelPublication } from './windows-read-model-publication.js';

describe('read-model publication strategy', () => {
  it.each(['macos', 'linux', 'unknown'] as const)('keeps %s on the exact baseline strategy', (platform) => {
    expect(coreRuntimePlatformPolicyFor(platform).readModelPublication).toBe(baselineReadModelPublication);
  });

  it('selects only the proven Windows publication values through the Windows runtime owner', () => {
    const windows = coreRuntimePlatformPolicyFor('windows').readModelPublication;

    expect(windows).toBe(windowsReadModelPublication);
    expect(windows.sourceSelection).not.toBe(baselineReadModelPublication.sourceSelection);
    expect(windows.hiveCellWrite).toEqual({ batchSize: 1_500, encoding: 'values' });
    expect(windows.hiveCellWrite).not.toBe(baselineReadModelPublication.hiveCellWrite);
    expect(windows.receiptBatchLimits).toEqual({ sources: 192, workshop: 128, hive: 2_000, garden: 960 });
    expect(Object.keys(windows).sort()).toEqual(['hiveCellWrite', 'receiptBatchLimits', 'sourceSelection']);
  });

  it('freezes both strategies and their injected values before composition', () => {
    for (const publication of [baselineReadModelPublication, windowsReadModelPublication]) {
      expect(Object.isFrozen(publication)).toBe(true);
      expect(Object.isFrozen(publication.sourceSelection)).toBe(true);
      expect(Object.isFrozen(publication.hiveCellWrite)).toBe(true);
      expect(Object.isFrozen(publication.receiptBatchLimits)).toBe(true);
    }
  });
});
