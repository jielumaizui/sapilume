import { describe, expect, it } from 'vitest';
import { BackupProgressTracker } from './backup-progress.js';

describe('BackupProgressTracker', () => {
  it('publishes one bounded process-local operation and returns to idle', () => {
    const tracker = new BackupProgressTracker();
    expect(tracker.status()).toEqual({ state: 'IDLE' });
    tracker.begin('CREATE');
    expect(tracker.status()).toMatchObject({
      state: 'RUNNING',
      operation: 'CREATE',
      phase: 'PREFLIGHT',
      startedAtMs: expect.any(Number),
    });
    tracker.update({ phase: 'ENCRYPT', processedBytes: 10, totalBytes: 20 });
    expect(tracker.status()).toMatchObject({
      phase: 'ENCRYPT',
      processedBytes: 10,
      totalBytes: 20,
      updatedAtMs: expect.any(Number),
    });
    tracker.end();
    expect(tracker.status()).toEqual({ state: 'IDLE' });
  });
});
