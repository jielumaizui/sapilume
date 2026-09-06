import { describe, expect, it } from 'vitest';
import { AsyncIteratorSettlementFailed, settleAsyncIterators } from './async-iterator-settlement.js';

describe('async iterator settlement', () => {
  it('attempts every return and keeps the primary failure first', async () => {
    const primary = new Error('primary failure');
    const firstReturn = new Error('first return failure');
    const secondReturn = new Error('second return failure');
    const calls: string[] = [];
    const iterator = (name: string, failure: Error): AsyncIterator<unknown> => ({
      next: () => Promise.resolve({ done: true, value: undefined }),
      return: () => {
        calls.push(name);
        return Promise.reject(failure);
      },
    });

    let observed: unknown;
    try {
      await settleAsyncIterators([iterator('first', firstReturn), iterator('second', secondReturn)], [primary]);
    } catch (error) {
      observed = error;
    }

    expect(calls).toEqual(['first', 'second']);
    expect(observed).toBeInstanceOf(AsyncIteratorSettlementFailed);
    expect((observed as AsyncIteratorSettlementFailed).cause).toBe(primary);
    expect((observed as AsyncIteratorSettlementFailed).errors).toEqual([primary, firstReturn, secondReturn]);
  });
});
