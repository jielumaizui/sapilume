import { beforeEach, describe, expect, it } from 'vitest';
import { historyEventContentCut } from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  CLAUDE_CODE_HISTORY_READER_ID,
  CLAUDE_CODE_HISTORY_READER_VERSION,
  ClaudeCodeConversationHistoryReader,
  type ClaudeCodeHistorySource,
} from './claude-code-conversation-history-reader.js';

const call = {
  nativeSessionId: 'session-1',
  signal: new AbortController().signal,
  deadlineAtMs: Date.now() + 10_000,
};

beforeEach(() => {
  if (process.platform === 'win32') call.deadlineAtMs = Date.now() + 10_000;
});

function source(): ClaudeCodeHistorySource {
  return {
    listSessions: async () => [{ nativeSessionId: 'session-1', updatedAtMs: 2_000 }],
    read: async ({ nativeSessionId }) => ({
      nativeSessionId,
      source: 'TRANSCRIPT_JSONL',
      turns: [
        { turnId: 'entry-user', nativeTurnId: 'prompt-1', role: 'USER', text: 'exact prompt', occurredAtMs: 1_000, missingReason: null },
        {
          turnId: 'entry-assistant',
          nativeTurnId: 'prompt-1',
          role: 'ASSISTANT',
          text: 'visible answer',
          occurredAtMs: 2_000,
          missingReason: 'CLAUDE_TRANSCRIPT_NON_TEXT_BLOCK_OMITTED',
        },
        {
          turnId: 'entry-unavailable',
          nativeTurnId: 'entry-unavailable',
          role: 'USER',
          text: null,
          occurredAtMs: null,
          missingReason: 'CLAUDE_TRANSCRIPT_VISIBLE_TEXT_UNAVAILABLE',
        },
      ],
    }),
  };
}

describe('ClaudeCodeConversationHistoryReader', () => {
  it('pins a documented transcript snapshot and reports original fidelity per native entry', async () => {
    const reader = new ClaudeCodeConversationHistoryReader(source());
    expect(reader.readerId).toBe(CLAUDE_CODE_HISTORY_READER_ID);
    expect(reader.readerVersion).toBe(CLAUDE_CODE_HISTORY_READER_VERSION);
    const first = await reader.describeRanges({ ...call, cursor: null, maxRanges: 1, maxBytes: 4_096 });
    expect(first).toEqual({
      ranges: [
        {
          nativeRangeKey: 'entry:entry-user',
          fidelity: 'ORIGINAL_COMPLETE',
          missingReason: null,
          compressionSource: null,
          estimatedLossNote: null,
          plannedEventCount: 1,
          ...historyEventContentCut([
            {
              nativeTurnId: 'prompt-1',
              eventKind: 'USER_PROMPT_SUBMITTED',
              payload: 'exact prompt',
              occurredAtMs: 1_000,
              stopCycle: null,
            },
          ]),
        },
      ],
      nextCursor: 'offset:1',
      complete: false,
    });
    const remainder = await reader.describeRanges({ ...call, cursor: first.nextCursor, maxRanges: 4, maxBytes: 4_096 });
    expect(remainder.ranges).toEqual([
      expect.objectContaining({
        nativeRangeKey: 'entry:entry-assistant',
        fidelity: 'ORIGINAL_PARTIAL',
        plannedEventCount: 1,
      }),
      expect.objectContaining({
        nativeRangeKey: 'entry:entry-unavailable',
        fidelity: 'UNAVAILABLE',
        plannedEventCount: 0,
        contentSha256: null,
      }),
    ]);
  });

  it('pages exact event payloads and never substitutes unavailable content', async () => {
    const reader = new ClaudeCodeConversationHistoryReader(source());
    await reader.describeRanges({ ...call, cursor: null, maxRanges: 8, maxBytes: 4_096 });
    await expect(
      reader.readRangeEvents({
        ...call,
        nativeRangeKey: 'entry:entry-assistant',
        cursor: null,
        maxEvents: 8,
        maxBytes: 4_096,
      }),
    ).resolves.toEqual({
      events: [
        {
          nativeTurnId: 'prompt-1',
          eventKind: 'ASSISTANT_STOP_OBSERVED',
          payload: 'visible answer',
          occurredAtMs: 2_000,
          stopCycle: 1,
        },
      ],
      nextCursor: null,
      complete: true,
    });
    await expect(
      reader.readRangeEvents({
        ...call,
        nativeRangeKey: 'entry:entry-unavailable',
        cursor: null,
        maxEvents: 8,
        maxBytes: 4_096,
      }),
    ).resolves.toEqual({ events: [], nextCursor: null, complete: true });
  });

  it('rejects a foreign snapshot, unknown range, and non-progress page budget', async () => {
    const reader = new ClaudeCodeConversationHistoryReader({
      listSessions: async () => [],
      read: async () => ({ nativeSessionId: 'other-session', source: 'TRANSCRIPT_JSONL', turns: [] }),
    });
    await expect(reader.describeRanges({ ...call, cursor: null, maxRanges: 1, maxBytes: 4_096 })).rejects.toThrow('CLAUDE_CODE_HISTORY_SESSION_MISMATCH');
    const valid = new ClaudeCodeConversationHistoryReader(source());
    await expect(valid.describeRanges({ ...call, cursor: null, maxRanges: 0, maxBytes: 4_096 })).rejects.toThrow('CLAUDE_CODE_HISTORY_PAGE_BUDGET_INVALID');
    await expect(valid.readRangeEvents({ ...call, nativeRangeKey: 'entry:unknown', cursor: null, maxEvents: 1, maxBytes: 4_096 })).rejects.toThrow(
      'CLAUDE_CODE_HISTORY_RANGE_UNKNOWN',
    );
  });
});
