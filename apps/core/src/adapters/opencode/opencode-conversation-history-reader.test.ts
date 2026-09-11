import { beforeEach, describe, expect, it } from 'vitest';
import { HISTORY_EVENT_PAGE_MAX_BYTES, historyEventContentCut } from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  OPENCODE_HISTORY_READER_ID,
  OPENCODE_HISTORY_READER_VERSION,
  OpenCodeConversationHistoryReader,
  openCodeTurnsFromExport,
  type OpenCodeHistorySource,
} from './opencode-conversation-history-reader.js';

const call = { nativeSessionId: 'session-1', signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };

beforeEach(() => {
  if (process.platform === 'win32') call.deadlineAtMs = Date.now() + 10_000;
});

function source(): OpenCodeHistorySource {
  return {
    listSessions: async () => [{ nativeSessionId: 'session-1', updatedAtMs: 2_000 }],
    read: async ({ nativeSessionId }) => ({
      nativeSessionId,
      source: 'SESSION_EXPORT',
      turns: [
        {
          turnId: 'user-1',
          nativeTurnId: 'user-1',
          role: 'USER',
          text: 'exact prompt',
          occurredAtMs: 1_000,
          missingReason: null,
        },
        {
          turnId: 'assistant-1',
          nativeTurnId: 'user-1',
          role: 'ASSISTANT',
          text: 'visible answer',
          occurredAtMs: 2_000,
          missingReason: 'OPENCODE_EXPORT_NON_TEXT_PART_OMITTED',
        },
        {
          turnId: 'unavailable-1',
          nativeTurnId: 'unavailable-1',
          role: 'USER',
          text: null,
          occurredAtMs: null,
          missingReason: 'OPENCODE_EXPORT_VISIBLE_TEXT_UNAVAILABLE',
        },
      ],
    }),
  };
}

describe('OpenCodeConversationHistoryReader', () => {
  it('pins public export snapshots and reports native message fidelity without substituting unavailable content', async () => {
    const reader = new OpenCodeConversationHistoryReader(source());
    expect(reader.readerId).toBe(OPENCODE_HISTORY_READER_ID);
    expect(reader.readerVersion).toBe(OPENCODE_HISTORY_READER_VERSION);
    const first = await reader.describeRanges({ ...call, cursor: null, maxRanges: 1, maxBytes: 4_096 });
    expect(first).toEqual({
      ranges: [
        {
          nativeRangeKey: 'message:user-1',
          fidelity: 'ORIGINAL_COMPLETE',
          missingReason: null,
          compressionSource: null,
          estimatedLossNote: null,
          plannedEventCount: 1,
          ...historyEventContentCut([
            {
              nativeTurnId: 'user-1',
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
      expect.objectContaining({ nativeRangeKey: 'message:assistant-1', fidelity: 'ORIGINAL_PARTIAL' }),
      expect.objectContaining({
        nativeRangeKey: 'message:unavailable-1',
        fidelity: 'UNAVAILABLE',
        plannedEventCount: 0,
      }),
    ]);
  });

  it('rejects foreign snapshots, unknown ranges, and invalid page budgets', async () => {
    const reader = new OpenCodeConversationHistoryReader({
      listSessions: async () => [],
      read: async () => ({ nativeSessionId: 'other-session', source: 'SESSION_EXPORT', turns: [] }),
    });
    await expect(reader.describeRanges({ ...call, cursor: null, maxRanges: 1, maxBytes: 4_096 })).rejects.toThrow('OPENCODE_HISTORY_SESSION_MISMATCH');
    const valid = new OpenCodeConversationHistoryReader(source());
    await expect(valid.describeRanges({ ...call, cursor: null, maxRanges: 0, maxBytes: 4_096 })).rejects.toThrow('OPENCODE_HISTORY_PAGE_BUDGET_INVALID');
    await expect(
      valid.readRangeEvents({
        ...call,
        nativeRangeKey: 'message:unknown',
        cursor: null,
        maxEvents: 1,
        maxBytes: 4_096,
      }),
    ).rejects.toThrow('OPENCODE_HISTORY_RANGE_UNKNOWN');
  });

  it('marks an assistant response unavailable when its public user-turn parent is absent', () => {
    expect(
      openCodeTurnsFromExport('session-1', {
        info: { id: 'session-1' },
        messages: [
          {
            info: { id: 'assistant-1', role: 'assistant', time: { created: 1_000, completed: 2_000 } },
            parts: [{ type: 'text', text: 'must not become an unlinked ConnectorTurn' }],
          },
        ],
      }),
    ).toEqual([
      {
        turnId: 'assistant-1',
        nativeTurnId: 'assistant-1',
        role: 'ASSISTANT',
        text: null,
        occurredAtMs: 2_000,
        missingReason: 'OPENCODE_EXPORT_PARENT_UNAVAILABLE',
      },
    ]);
  });

  it('keeps only the first assistant stop for one public user-turn identity and marks later exports unavailable', () => {
    expect(
      openCodeTurnsFromExport('session-1', {
        info: { id: 'session-1' },
        messages: [
          { info: { id: 'user-1', role: 'user', time: { created: 1_000 } }, parts: [{ type: 'text', text: 'prompt' }] },
          {
            info: {
              id: 'assistant-1',
              role: 'assistant',
              parentID: 'user-1',
              time: { created: 1_100, completed: 1_200 },
            },
            parts: [{ type: 'text', text: 'first answer' }],
          },
          {
            info: {
              id: 'assistant-2',
              role: 'assistant',
              parentID: 'user-1',
              time: { created: 1_300, completed: 1_400 },
            },
            parts: [{ type: 'text', text: 'second answer' }],
          },
        ],
      }).at(-1),
    ).toEqual({
      turnId: 'assistant-2',
      nativeTurnId: 'user-1',
      role: 'ASSISTANT',
      text: null,
      occurredAtMs: 1_400,
      missingReason: 'OPENCODE_EXPORT_PARENT_DUPLICATE',
    });
  });

  it('does not construct an over-budget export event', () => {
    expect(
      openCodeTurnsFromExport('session-1', {
        info: { id: 'session-1' },
        messages: [
          {
            info: { id: 'user-1', role: 'user', time: { created: 1_000 } },
            parts: [{ type: 'text', text: 'x'.repeat(HISTORY_EVENT_PAGE_MAX_BYTES) }],
          },
        ],
      }),
    ).toEqual([
      {
        turnId: 'user-1',
        nativeTurnId: 'user-1',
        role: 'USER',
        text: null,
        occurredAtMs: 1_000,
        missingReason: 'OPENCODE_EXPORT_VISIBLE_TEXT_TOO_LARGE',
      },
    ]);
  });
});
