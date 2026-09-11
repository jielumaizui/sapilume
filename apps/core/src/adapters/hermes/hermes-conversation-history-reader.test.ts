import { beforeEach, describe, expect, it } from 'vitest';
import {
  HERMES_HISTORY_READER_ID,
  HERMES_HISTORY_READER_VERSION,
  HermesConversationHistoryReader,
  hermesTurnsFromExport,
  type HermesHistorySource,
} from './hermes-conversation-history-reader.js';

const call = { nativeSessionId: 'session-1', signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };

beforeEach(() => {
  if (process.platform === 'win32') call.deadlineAtMs = Date.now() + 10_000;
});

function source(): HermesHistorySource {
  return {
    listSessions: async () => [{ nativeSessionId: 'session-1', updatedAtMs: 2_000 }],
    read: async ({ nativeSessionId }) => ({
      nativeSessionId,
      source: 'SESSION_EXPORT',
      turns: [
        {
          turnId: '1',
          nativeTurnId: '1',
          role: 'USER',
          text: 'visible prompt',
          occurredAtMs: 1_000,
          missingReason: null,
        },
        {
          turnId: '2',
          nativeTurnId: '2',
          role: 'ASSISTANT',
          text: 'visible reply',
          occurredAtMs: 2_000,
          missingReason: null,
        },
      ],
    }),
  };
}

describe('HermesConversationHistoryReader', () => {
  it('reads only the public export content and preserves its actual integer ids and Unix-second timestamps', async () => {
    const reader = new HermesConversationHistoryReader(source());
    expect(reader.readerId).toBe(HERMES_HISTORY_READER_ID);
    expect(reader.readerVersion).toBe(HERMES_HISTORY_READER_VERSION);
    await expect(reader.readRangeEvents({ ...call, nativeRangeKey: 'message:1', cursor: null, maxEvents: 2, maxBytes: 4_096 })).resolves.toMatchObject({
      events: [{ nativeTurnId: '1', eventKind: 'USER_PROMPT_SUBMITTED', payload: 'visible prompt', occurredAtMs: 1_000 }],
    });
    expect(
      hermesTurnsFromExport('session-1', {
        id: 'session-1',
        started_at: 1,
        messages: [
          { id: 1, role: 'user', content: 'visible prompt', api_content: 'never raw history', timestamp: 1 },
          { id: 2, role: 'assistant', content: 'visible reply', api_content: 'never raw history', timestamp: 2 },
          { id: 3, role: 'tool', content: 'tool result', timestamp: 3 },
        ],
      }),
    ).toEqual([
      {
        turnId: '1',
        nativeTurnId: '1',
        role: 'USER',
        text: 'visible prompt',
        occurredAtMs: 1_000,
        missingReason: null,
      },
      {
        turnId: '2',
        nativeTurnId: '2',
        role: 'ASSISTANT',
        text: 'visible reply',
        occurredAtMs: 2_000,
        missingReason: null,
      },
    ]);
  });

  it('fails closed for a mismatched export, duplicate message identity, or unavailable visible content', () => {
    expect(() => hermesTurnsFromExport('other-session', { id: 'session-1', started_at: 1, messages: [] })).toThrow('HERMES_EXPORT_INVALID');
    expect(() =>
      hermesTurnsFromExport('session-1', {
        id: 'session-1',
        started_at: 1,
        messages: [
          { id: 1, role: 'user', content: 'first', timestamp: 1 },
          { id: 1, role: 'assistant', content: 'second', timestamp: 2 },
        ],
      }),
    ).toThrow('HERMES_EXPORT_DUPLICATE_MESSAGE_ID');
    expect(
      hermesTurnsFromExport('session-1', {
        id: 'session-1',
        started_at: 1,
        messages: [{ id: 1, role: 'user', content: null, timestamp: 1 }],
      }),
    ).toEqual([
      {
        turnId: '1',
        nativeTurnId: '1',
        role: 'USER',
        text: null,
        occurredAtMs: 1_000,
        missingReason: 'HERMES_EXPORT_VISIBLE_TEXT_UNAVAILABLE',
      },
    ]);
  });
});
