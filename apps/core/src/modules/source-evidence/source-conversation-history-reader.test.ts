import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationHistoryReaderCancelled } from './source-conversation-history-contract.js';
import { callHistoryReader } from './source-conversation-history-reader.js';

afterEach(() => vi.useRealTimers());

describe('history reader cancellation settlement', () => {
  it.each(['success', 'abort', 'cleanup-failure'] as const)('waits for the admitted call and preserves %s', async (outcome) => {
    const controller = new AbortController();
    let resolve!: (value: string) => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<string>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    let settled = false;
    let callSignal!: AbortSignal;
    const call = callHistoryReader(
      controller.signal,
      Date.now() + 10_000,
      (signal) => {
        callSignal = signal;
        return pending;
      },
      1_000,
    ).catch((error: unknown) => {
      settled = true;
      return error;
    });
    controller.abort();
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(callSignal.aborted).toBe(true);
      expect(settled).toBe(false);
      const failure =
        outcome === 'abort'
          ? Object.assign(new Error('process aborted after close'), { code: 'ABORT_ERR' })
          : new Error('AGENT_CLI_PROCESS_TERMINATION_FAILED', { cause: new Error('unreaped child') });
      if (outcome === 'success') resolve('late content');
      else reject(failure);
      const result = await call;
      if (outcome === 'cleanup-failure') {
        expect(result).toBeInstanceOf(AggregateError);
        expect((result as AggregateError).errors).toEqual([expect.any(ConversationHistoryReaderCancelled), failure]);
      } else {
        expect(result).toBeInstanceOf(ConversationHistoryReaderCancelled);
        if (outcome === 'abort') expect((result as Error).cause).toBe(failure);
      }
    } finally {
      resolve('cleanup');
      await call;
    }
  });

  it('reports an unresponsive cancelled call at the settlement bound without accepting later content', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let resolve!: (value: string) => void;
    const pending = new Promise<string>((accept) => {
      resolve = accept;
    });
    const call = callHistoryReader(controller.signal, Date.now() + 10_000, () => pending, 20).catch((error: unknown) => error);
    controller.abort();
    try {
      await vi.advanceTimersByTimeAsync(20);
      const result = await call;
      expect(result).toBeInstanceOf(AggregateError);
      expect((result as Error).message).toBe('HISTORY_READER_CANCELLATION_UNSETTLED');
      expect((result as AggregateError).errors).toEqual([expect.any(ConversationHistoryReaderCancelled)]);
      resolve('late content');
      expect(await call).toBe(result);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      resolve('cleanup');
      await call;
    }
  });
});
