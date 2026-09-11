import { beforeEach, describe, expect, it } from 'vitest';
import {
  CLINE_HISTORY_READER_ID,
  CLINE_HISTORY_READER_VERSION,
  ClineConversationHistoryReader,
  clineTurnsFromMessages,
  type ClineHistorySource,
} from './cline-conversation-history-reader.js';

const call = { nativeSessionId: 'session-1', signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };

beforeEach(() => {
  if (process.platform === 'win32') call.deadlineAtMs = Date.now() + 10_000;
});
function source(): ClineHistorySource {
  return {
    listSessions: async () => [{ nativeSessionId: 'session-1', updatedAtMs: 2_000 }],
    read: async ({ nativeSessionId }) => ({
      nativeSessionId,
      source: 'SESSION_MESSAGES',
      turns: [
        {
          turnId: 'user-1',
          nativeTurnId: 'user-1',
          role: 'USER',
          text: 'visible prompt',
          occurredAtMs: 1_000,
          missingReason: null,
        },
        {
          turnId: 'assistant-1',
          nativeTurnId: 'assistant-1',
          role: 'ASSISTANT',
          text: 'visible answer',
          occurredAtMs: 2_000,
          missingReason: null,
        },
      ],
    }),
  };
}
describe('ClineConversationHistoryReader', () => {
  it('uses only public exported user/assistant message identity and text', async () => {
    const reader = new ClineConversationHistoryReader(source());
    expect(reader.readerId).toBe(CLINE_HISTORY_READER_ID);
    expect(reader.readerVersion).toBe(CLINE_HISTORY_READER_VERSION);
    await expect(
      reader.readRangeEvents({
        ...call,
        nativeRangeKey: 'message:user-1',
        cursor: null,
        maxEvents: 2,
        maxBytes: 4_096,
      }),
    ).resolves.toMatchObject({
      events: [{ nativeTurnId: 'user-1', eventKind: 'USER_PROMPT_SUBMITTED', payload: 'visible prompt', occurredAtMs: 1_000 }],
    });
    expect(
      clineTurnsFromMessages('session-1', {
        sessionId: 'session-1',
        messages: [
          { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'visible prompt' }], ts: 1_000 },
          { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'visible answer' }], ts: 2_000 },
          { id: 'tool-1', role: 'tool', content: [{ type: 'text', text: 'never source history' }], ts: 3_000 },
        ],
      }),
    ).toEqual([
      {
        turnId: 'user-1',
        nativeTurnId: 'user-1',
        role: 'USER',
        text: 'visible prompt',
        occurredAtMs: 1_000,
        missingReason: null,
      },
      {
        turnId: 'assistant-1',
        nativeTurnId: 'assistant-1',
        role: 'ASSISTANT',
        text: 'visible answer',
        occurredAtMs: 2_000,
        missingReason: null,
      },
    ]);
  });
  it('fails closed on mismatched session or duplicate public message identity', () => {
    expect(() => clineTurnsFromMessages('other', { sessionId: 'session-1', messages: [] })).toThrow('CLINE_MESSAGES_INVALID');
    expect(() =>
      clineTurnsFromMessages('session-1', {
        sessionId: 'session-1',
        messages: [
          { id: 'message-1', role: 'user', content: [{ type: 'text', text: 'first' }] },
          { id: 'message-1', role: 'assistant', content: [{ type: 'text', text: 'second' }] },
        ],
      }),
    ).toThrow('CLINE_MESSAGES_DUPLICATE_MESSAGE_ID');
  });
});
