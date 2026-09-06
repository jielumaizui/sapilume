import { describe, expect, it } from 'vitest';
import type { ConversationHistoryEvent } from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  NormalizedConversationHistoryReader,
  type NormalizedConversationHistorySession,
  type NormalizedConversationHistorySnapshot,
  type NormalizedConversationHistoryTurn,
} from './normalized-conversation-history-reader.js';

interface TestTurn extends NormalizedConversationHistoryTurn {
  readonly payload: string;
  readonly occurredAtMs: number;
}

interface TestSnapshot extends NormalizedConversationHistorySnapshot<TestTurn> {
  readonly source: 'COUNTED';
}

const activeCall = {
  nativeSessionId: 'session-1',
  signal: new AbortController().signal,
  deadlineAtMs: Date.now() + 60_000,
};

function readerFor(turns: readonly TestTurn[], counters: { reads: number; rangeKeys: number; events: number }, snapshotCacheMaxBytes?: number) {
  return new NormalizedConversationHistoryReader<NormalizedConversationHistorySession, TestTurn, TestSnapshot>(
    {
      listSessions: async () => [],
      read: async ({ nativeSessionId }) => {
        counters.reads += 1;
        return { nativeSessionId, source: 'COUNTED', turns };
      },
    },
    {
      readerId: 'counted-history',
      readerVersion: 1,
      errorPrefix: 'COUNTED_HISTORY',
      rangeKey: (turn) => {
        counters.rangeKeys += 1;
        return `range:${turn.turnId}`;
      },
      events: (turn): readonly ConversationHistoryEvent[] => {
        counters.events += 1;
        return [
          {
            nativeTurnId: turn.turnId,
            eventKind: 'USER_PROMPT_SUBMITTED',
            payload: turn.payload,
            occurredAtMs: turn.occurredAtMs,
            stopCycle: null,
          },
        ];
      },
      unavailableMissingReason: () => 'UNAVAILABLE',
      snapshotCacheMaxBytes,
    },
  );
}

describe('normalized conversation history paging index', () => {
  it('builds each of 10,000 reports once across 20 pages and indexes range lookup', async () => {
    const turns = Array.from({ length: 10_000 }, (_, index) => ({
      turnId: `turn-${String(index).padStart(5, '0')}`,
      payload: `payload-${index}`,
      occurredAtMs: index,
      missingReason: null,
    }));
    const counters = { reads: 0, rangeKeys: 0, events: 0 };
    const reader = readerFor(turns, counters);
    const keys: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await reader.describeRanges({
        ...activeCall,
        cursor,
        maxRanges: 500,
        maxBytes: 4 * 1024 * 1024,
      });
      keys.push(...page.ranges.map(({ nativeRangeKey }) => nativeRangeKey));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null);

    expect(pages).toBe(20);
    expect(keys).toHaveLength(10_000);
    expect(keys[0]).toBe('range:turn-00000');
    expect(keys.at(-1)).toBe('range:turn-09999');
    expect(counters).toEqual({ reads: 1, rangeKeys: 10_000, events: 10_000 });

    await expect(
      reader.readRangeEvents({
        ...activeCall,
        nativeRangeKey: 'range:turn-09999',
        cursor: null,
        maxEvents: 1,
        maxBytes: 4_096,
      }),
    ).resolves.toMatchObject({
      events: [{ nativeTurnId: 'turn-09999', payload: 'payload-9999' }],
      nextCursor: null,
      complete: true,
    });
    expect(counters).toEqual({ reads: 1, rangeKeys: 10_000, events: 10_001 });
  });

  it('keeps cancellation, deadline and derived cache bytes fail-closed', async () => {
    const turn = { turnId: 'turn-1', payload: 'payload', occurredAtMs: 1, missingReason: null };
    const counters = { reads: 0, rangeKeys: 0, events: 0 };
    const reader = readerFor([turn], counters, 1);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(reader.describeRanges({ ...activeCall, signal: cancelled.signal, cursor: null, maxRanges: 1, maxBytes: 4_096 })).rejects.toThrow(
      'COUNTED_HISTORY_CANCELLED',
    );
    await expect(reader.describeRanges({ ...activeCall, deadlineAtMs: Date.now() - 1, cursor: null, maxRanges: 1, maxBytes: 4_096 })).rejects.toThrow(
      'COUNTED_HISTORY_DEADLINE',
    );
    await expect(reader.describeRanges({ ...activeCall, cursor: null, maxRanges: 1, maxBytes: 4_096 })).rejects.toThrow('COUNTED_HISTORY_SNAPSHOT_TOO_LARGE');
    expect(counters.reads).toBe(1);
  });
});
