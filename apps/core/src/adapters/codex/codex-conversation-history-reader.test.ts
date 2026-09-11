import { beforeEach, describe, expect, it } from 'vitest';
import { historyEventContentCut } from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  CODEX_HISTORY_READER_ID,
  CODEX_HISTORY_READER_VERSION,
  CodexConversationHistoryReader,
  type CodexHistorySource,
} from './codex-conversation-history-reader.js';

function source(): CodexHistorySource {
  return {
    listSessions: async () => [],
    read: async ({ nativeSessionId }) => ({
      nativeSessionId,
      source: 'THREAD_READ',
      turns: [
        {
          turnId: 'turn-1',
          occurredAtMs: 1_000,
          userText: 'exact user one',
          assistantText: 'exact assistant one',
          missingReason: null,
        },
        {
          turnId: 'turn-2',
          occurredAtMs: 2_000,
          userText: 'text with image omitted',
          assistantText: null,
          missingReason: 'NON_TEXT_USER_INPUT_OMITTED',
        },
      ],
    }),
  };
}

const call = {
  nativeSessionId: 'session-1',
  signal: new AbortController().signal,
  deadlineAtMs: Date.now() + 10_000,
};

beforeEach(() => {
  if (process.platform === 'win32') call.deadlineAtMs = Date.now() + 10_000;
});

describe('CodexConversationHistoryReader', () => {
  it('reads one bounded snapshot per discovery generation and reuses it for paging and import', async () => {
    const historySource = source();
    let reads = 0;
    const reader = new CodexConversationHistoryReader({
      ...historySource,
      read: async (input) => {
        reads += 1;
        return historySource.read(input);
      },
    });
    const first = await reader.describeRanges({
      ...call,
      cursor: null,
      maxRanges: 1,
      maxBytes: 4_096,
    });
    await reader.describeRanges({
      ...call,
      cursor: first.nextCursor,
      maxRanges: 1,
      maxBytes: 4_096,
    });
    await reader.readRangeEvents({
      ...call,
      nativeRangeKey: 'turn:turn-1',
      cursor: null,
      maxEvents: 100,
      maxBytes: 4_096,
    });
    expect(reads).toBe(1);

    await reader.describeRanges({
      ...call,
      cursor: null,
      maxRanges: 1,
      maxBytes: 4_096,
    });
    expect(reads).toBe(2);
  });

  it('pins the reader identity and pages per-turn fidelity without inventing compressed content', async () => {
    const reader = new CodexConversationHistoryReader(source());
    expect(reader.readerId).toBe(CODEX_HISTORY_READER_ID);
    expect(reader.readerVersion).toBe(CODEX_HISTORY_READER_VERSION);

    const first = await reader.describeRanges({
      ...call,
      cursor: null,
      maxRanges: 1,
      maxBytes: 4_096,
    });
    expect(first).toEqual({
      ranges: [
        {
          nativeRangeKey: 'turn:turn-1',
          fidelity: 'ORIGINAL_COMPLETE',
          missingReason: null,
          compressionSource: null,
          estimatedLossNote: null,
          plannedEventCount: 2,
          ...historyEventContentCut([
            {
              nativeTurnId: 'turn-1',
              eventKind: 'USER_PROMPT_SUBMITTED',
              payload: 'exact user one',
              occurredAtMs: 1_000,
              stopCycle: null,
            },
            {
              nativeTurnId: 'turn-1',
              eventKind: 'ASSISTANT_STOP_OBSERVED',
              payload: 'exact assistant one',
              occurredAtMs: 1_000,
              stopCycle: 1,
            },
          ]),
        },
      ],
      nextCursor: 'offset:1',
      complete: false,
    });

    const second = await reader.describeRanges({
      ...call,
      cursor: first.nextCursor,
      maxRanges: 1,
      maxBytes: 4_096,
    });
    expect(second.ranges).toEqual([
      expect.objectContaining({
        nativeRangeKey: 'turn:turn-2',
        fidelity: 'ORIGINAL_PARTIAL',
        missingReason: 'NON_TEXT_USER_INPUT_OMITTED',
        plannedEventCount: 1,
      }),
    ]);
    expect(second.complete).toBe(true);
  });

  it('returns exact user/assistant payloads and stable stop-cycle identity', async () => {
    const reader = new CodexConversationHistoryReader(source());
    const page = await reader.readRangeEvents({
      ...call,
      nativeRangeKey: 'turn:turn-1',
      cursor: null,
      maxEvents: 100,
      maxBytes: 4_096,
    });
    expect(page).toEqual({
      events: [
        {
          nativeTurnId: 'turn-1',
          eventKind: 'USER_PROMPT_SUBMITTED',
          payload: 'exact user one',
          occurredAtMs: 1_000,
          stopCycle: null,
        },
        {
          nativeTurnId: 'turn-1',
          eventKind: 'ASSISTANT_STOP_OBSERVED',
          payload: 'exact assistant one',
          occurredAtMs: 1_000,
          stopCycle: 1,
        },
      ],
      nextCursor: null,
      complete: true,
    });
  });

  it('rejects unknown ranges and malformed cursors instead of falling back to another session', async () => {
    const reader = new CodexConversationHistoryReader(source());
    await expect(
      reader.describeRanges({
        ...call,
        cursor: 'other:1',
        maxRanges: 1,
        maxBytes: 4_096,
      }),
    ).rejects.toThrow('CODEX_HISTORY_CURSOR_INVALID');
    await expect(
      reader.readRangeEvents({
        ...call,
        nativeRangeKey: 'turn:missing',
        cursor: null,
        maxEvents: 100,
        maxBytes: 4_096,
      }),
    ).rejects.toThrow('CODEX_HISTORY_RANGE_UNKNOWN');
  });

  it('rejects zero-progress page budgets and a foreign-session source report', async () => {
    const reader = new CodexConversationHistoryReader(source());
    await expect(
      reader.describeRanges({
        ...call,
        cursor: null,
        maxRanges: 0,
        maxBytes: 4_096,
      }),
    ).rejects.toThrow('CODEX_HISTORY_PAGE_BUDGET_INVALID');

    const foreign = new CodexConversationHistoryReader({
      listSessions: async () => [],
      read: async () => ({ nativeSessionId: 'other-session', source: 'THREAD_READ', turns: [] }),
    });
    await expect(
      foreign.describeRanges({
        ...call,
        cursor: null,
        maxRanges: 1,
        maxBytes: 4_096,
      }),
    ).rejects.toThrow('CODEX_HISTORY_SESSION_MISMATCH');
  });
});
