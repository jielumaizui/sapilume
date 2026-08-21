import { describe, expect, it, vi } from 'vitest';
import { observeDurableOperation } from './durable-operation-observation';

function clock() {
  let nowMs = 0;
  return {
    now: () => nowMs,
    wait: async (delayMs: number) => {
      nowMs += delayMs;
    },
  };
}

describe('bounded durable-operation observation', () => {
  it('returns the final Core receipt after long processing', async () => {
    const time = clock();
    let reads = 0;
    const result = await observeDurableOperation({
      signal: new AbortController().signal,
      readReceipt: async () => (++reads <= 22 ? { outcome: 'PROCESSING' as const } : { outcome: 'FINAL' as const }),
      onTransientError: vi.fn(),
      now: time.now,
      wait: time.wait,
      pageVisible: () => true,
    });

    expect(result).toEqual({ kind: 'FINAL', receipt: { outcome: 'FINAL' } });
    expect(reads).toBe(23);
  });

  it('pauses perpetual processing and permanent transient failures at the total-time boundary', async () => {
    for (const readReceipt of [
      async () => ({ outcome: 'PROCESSING' as const }),
      async () => {
        throw new Error('unavailable');
      },
    ]) {
      const time = clock();
      let reads = 0;
      const result = await observeDurableOperation({
        signal: new AbortController().signal,
        readReceipt: async () => {
          reads += 1;
          return readReceipt();
        },
        onTransientError: vi.fn(),
        automaticWindowMs: 5_000,
        now: time.now,
        wait: time.wait,
        pageVisible: () => true,
      });
      expect(result).toEqual({ kind: 'PAUSED', reason: 'AUTOMATIC_WINDOW_EXHAUSTED' });
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThan(10);
    }
  });

  it('does not issue a request while the page is hidden', async () => {
    const readReceipt = vi.fn(async () => ({ outcome: 'PROCESSING' as const }));
    const result = await observeDurableOperation({
      signal: new AbortController().signal,
      readReceipt,
      onTransientError: vi.fn(),
      pageVisible: () => false,
    });
    expect(result).toEqual({ kind: 'PAUSED', reason: 'PAGE_HIDDEN' });
    expect(readReceipt).not.toHaveBeenCalled();
  });

  it('separates definite rejection from transient observation failure', async () => {
    const rejection = new Error('rejected');
    const time = clock();
    const result = await observeDurableOperation({
      signal: new AbortController().signal,
      readReceipt: async () => {
        throw rejection;
      },
      rejectWhen: (error) => error === rejection,
      onTransientError: vi.fn(),
      now: time.now,
      wait: time.wait,
      pageVisible: () => true,
    });
    expect(result).toEqual({ kind: 'REJECTED', error: rejection });
  });
});
