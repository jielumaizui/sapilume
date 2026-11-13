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
  it('preserves the archive polling interval after successful processing receipts', async () => {
    const time = clock();
    const waits: number[] = [];
    let reads = 0;
    const result = await observeDurableOperation({
      signal: new AbortController().signal,
      backoffOnProcessing: false,
      readReceipt: async () => (++reads < 3 ? { outcome: 'PROCESSING' as const } : { outcome: 'FINAL' as const }),
      onTransientError: vi.fn(),
      now: time.now,
      wait: async (delay) => {
        waits.push(delay);
        await time.wait(delay);
      },
      pageVisible: () => true,
    });
    expect(result.kind).toBe('FINAL');
    expect(waits).toEqual([250, 250, 250]);
  });

  it('backs off archive read failures and restores the normal interval after recovery', async () => {
    const time = clock();
    const waits: number[] = [];
    let reads = 0;
    const onTransientError = vi.fn();
    const result = await observeDurableOperation({
      signal: new AbortController().signal,
      backoffOnProcessing: false,
      readReceipt: async () => {
        reads += 1;
        if (reads <= 3) throw new Error('temporary read failure');
        return { outcome: reads === 4 ? ('PROCESSING' as const) : ('FINAL' as const) };
      },
      onTransientError,
      now: time.now,
      wait: async (delay) => {
        waits.push(delay);
        await time.wait(delay);
      },
      pageVisible: () => true,
    });
    expect(result.kind).toBe('FINAL');
    expect(waits).toEqual([250, 500, 1_000, 2_000, 250]);
    expect(onTransientError).toHaveBeenCalledTimes(3);
  });

  it('bounds steady archive reads by the same sixty-second automatic window', async () => {
    const time = clock();
    const readReceipt = vi.fn(async () => ({ outcome: 'PROCESSING' as const }));
    const result = await observeDurableOperation({
      signal: new AbortController().signal,
      backoffOnProcessing: false,
      readReceipt,
      onTransientError: vi.fn(),
      now: time.now,
      wait: time.wait,
      pageVisible: () => true,
    });
    expect(result).toEqual({ kind: 'PAUSED', reason: 'AUTOMATIC_WINDOW_EXHAUSTED' });
    expect(time.now()).toBe(60_000);
    expect(readReceipt).toHaveBeenCalledTimes(240);
  });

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
  it.each(['success', 'failure'])('discards a late %s after aborting an in-flight receipt read', async (outcome) => {
    const controller = new AbortController();
    const time = clock();
    const onTransientError = vi.fn();
    const rejectWhen = vi.fn(() => true);
    const result = await observeDurableOperation({
      signal: controller.signal,
      readReceipt: async () => {
        controller.abort();
        if (outcome === 'failure') throw new Error('late rejection');
        return { outcome: 'FINAL' as const };
      },
      onTransientError,
      rejectWhen,
      now: time.now,
      wait: time.wait,
      pageVisible: () => true,
    });
    expect(result).toEqual({ kind: 'ABORTED' });
    expect(onTransientError).not.toHaveBeenCalled();
    expect(rejectWhen).not.toHaveBeenCalled();
  });
});
