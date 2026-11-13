import { beforeEach, describe, expect, it } from 'vitest';
import {
  CLINE_HISTORY_READER_ID,
  CLINE_HISTORY_READER_VERSION,
  ClineConversationHistoryReader,
  type ClineHistorySource,
  clineTurnsFromMessages,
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
          nativeTurnId: 'user-1',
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
  it('excludes public runtime synthetic user metadata while keeping genuine untagged users', () => {
    const turns = clineTurnsFromMessages('session-1', {
      sessionId: 'session-1',
      messages: [
        { id: 'human', role: 'user', content: [{ type: 'text', text: 'human input' }] },
        { id: 'guard', role: 'user', metadata: { userRunSpan: 0 }, content: [{ type: 'text', text: 'system reminder' }] },
        { id: 'context', role: 'user', metadata: { userRunSpan: 0, displayRole: 'system' }, content: [{ type: 'text', text: 'hook context' }] },
        { id: 'reply', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      ],
    });
    expect(turns.map(({ role, nativeTurnId, text }) => ({ role, nativeTurnId, text }))).toEqual([
      { role: 'USER', nativeTurnId: 'human', text: 'human input' },
      { role: 'ASSISTANT', nativeTurnId: 'human', text: 'answer' },
    ]);
  });

  it('keeps two native prompts in one session as four ordered ranges with distinct turn identities', async () => {
    const turns = clineTurnsFromMessages('session-1', {
      sessionId: 'session-1',
      messages: [
        { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'first prompt' }] },
        { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
        { id: 'user-2', role: 'user', content: [{ type: 'text', text: 'second prompt' }] },
        { id: 'assistant-2', role: 'assistant', content: [{ type: 'text', text: 'second answer' }] },
      ],
    });
    const reader = new ClineConversationHistoryReader({
      listSessions: async () => [{ nativeSessionId: 'session-1', updatedAtMs: null }],
      read: async () => ({ nativeSessionId: 'session-1', source: 'SESSION_MESSAGES', turns }),
    });
    const ranges = [];
    let cursor: string | null = null;
    for (;;) {
      const page = await reader.describeRanges({ ...call, cursor, maxRanges: 1, maxBytes: 4_096 });
      ranges.push(...page.ranges);
      if (page.complete) break;
      cursor = page.nextCursor;
    }
    expect(ranges.map((range) => [range.nativeRangeKey, range.fidelity, range.plannedEventCount])).toEqual([
      ['message:user-1', 'ORIGINAL_COMPLETE', 1],
      ['message:assistant-1', 'ORIGINAL_COMPLETE', 1],
      ['message:user-2', 'ORIGINAL_COMPLETE', 1],
      ['message:assistant-2', 'ORIGINAL_COMPLETE', 1],
    ]);
    const events = await Promise.all(
      ranges.map((range) => reader.readRangeEvents({ ...call, nativeRangeKey: range.nativeRangeKey, cursor: null, maxEvents: 1, maxBytes: 4_096 })),
    );
    expect(events.flatMap((page) => page.events.map((event) => [event.nativeTurnId, event.eventKind]))).toEqual([
      ['user-1', 'USER_PROMPT_SUBMITTED'],
      ['user-1', 'ASSISTANT_STOP_OBSERVED'],
      ['user-2', 'USER_PROMPT_SUBMITTED'],
      ['user-2', 'ASSISTANT_STOP_OBSERVED'],
    ]);
  });

  it('uses the Cline user message id for the assistant event, matching the live afterModel hook', async () => {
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
    await expect(
      reader.readRangeEvents({ ...call, nativeRangeKey: 'message:assistant-1', cursor: null, maxEvents: 2, maxBytes: 4_096 }),
    ).resolves.toMatchObject({
      events: [{ nativeTurnId: 'user-1', eventKind: 'ASSISTANT_STOP_OBSERVED', payload: 'visible answer', occurredAtMs: 2_000 }],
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
        nativeTurnId: 'user-1',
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
  it('does not treat an assistant without a preceding user as an importable original event', () => {
    expect(
      clineTurnsFromMessages('session-1', {
        sessionId: 'session-1',
        messages: [{ id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'orphaned reply' }] }],
      }),
    ).toEqual([
      {
        turnId: 'assistant-1',
        nativeTurnId: 'assistant-1',
        role: 'ASSISTANT',
        text: null,
        occurredAtMs: null,
        missingReason: 'CLINE_MESSAGES_USER_TURN_UNAVAILABLE',
      },
    ]);
  });
  it('ignores Cline tool calls and role=user tool results when assigning the final answer', () => {
    expect(
      clineTurnsFromMessages('session-1', {
        sessionId: 'session-1',
        messages: [
          { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'prompt' }], ts: 1_000 },
          { id: 'assistant-tool', role: 'assistant', content: [{ type: 'tool_use' }], ts: 2_000 },
          { id: 'tool-result-1', role: 'user', content: [{ type: 'tool_result' }], ts: 3_000 },
          { id: 'assistant-final', role: 'assistant', content: [{ type: 'text', text: 'answer' }], ts: 4_000 },
        ],
      }),
    ).toEqual([
      { turnId: 'user-1', nativeTurnId: 'user-1', role: 'USER', text: 'prompt', occurredAtMs: 1_000, missingReason: null },
      { turnId: 'assistant-final', nativeTurnId: 'user-1', role: 'ASSISTANT', text: 'answer', occurredAtMs: 4_000, missingReason: null },
    ]);
  });
  it('reports visible intermediate assistant text as an unavailable range without losing the terminal answer', async () => {
    const turns = clineTurnsFromMessages('session-1', {
      sessionId: 'session-1',
      messages: [
        { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'prompt' }] },
        { id: 'assistant-tool', role: 'assistant', content: [{ type: 'text', text: 'I will check.' }, { type: 'tool_use' }] },
        { id: 'tool-result', role: 'user', content: [{ type: 'tool_result' }] },
        { id: 'assistant-final', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      ],
    });
    expect(turns).toEqual([
      expect.objectContaining({ turnId: 'user-1', nativeTurnId: 'user-1', text: 'prompt', missingReason: null }),
      expect.objectContaining({
        turnId: 'assistant-tool',
        nativeTurnId: 'user-1',
        text: null,
        missingReason: 'CLINE_MESSAGES_INTERMEDIATE_TEXT_UNAVAILABLE',
      }),
      expect.objectContaining({ turnId: 'assistant-final', nativeTurnId: 'user-1', text: 'answer', missingReason: null }),
    ]);
    const reader = new ClineConversationHistoryReader({
      listSessions: async () => [],
      read: async () => ({ nativeSessionId: 'session-1', source: 'SESSION_MESSAGES', turns }),
    });
    await expect(reader.describeRanges({ ...call, cursor: null, maxRanges: 3, maxBytes: 4_096 })).resolves.toMatchObject({
      ranges: [
        { fidelity: 'ORIGINAL_COMPLETE' },
        { fidelity: 'UNAVAILABLE', missingReason: 'CLINE_MESSAGES_INTERMEDIATE_TEXT_UNAVAILABLE' },
        { fidelity: 'ORIGINAL_COMPLETE' },
      ],
    });
  });
  it('does not invent a terminal event when one user has multiple plain assistant candidates', () => {
    const turns = clineTurnsFromMessages('session-1', {
      sessionId: 'session-1',
      messages: [
        { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'prompt' }] },
        { id: 'assistant-1', role: 'assistant', content: [{ type: 'text', text: 'first' }] },
        { id: 'assistant-2', role: 'assistant', content: [{ type: 'text', text: 'second' }] },
      ],
    });
    expect(turns.slice(1)).toEqual([
      expect.objectContaining({ text: null, missingReason: 'CLINE_MESSAGES_TERMINAL_AMBIGUOUS' }),
      expect.objectContaining({ text: null, missingReason: 'CLINE_MESSAGES_TERMINAL_AMBIGUOUS' }),
    ]);
  });
  it('reports omitted non-text content as partial fidelity', async () => {
    const turns = clineTurnsFromMessages('session-1', {
      sessionId: 'session-1',
      messages: [
        {
          id: 'user-1',
          role: 'user',
          content: [
            { type: 'text', text: 'visible prompt' },
            { type: 'image', image: 'synthetic' },
          ],
        },
      ],
    });
    expect(turns[0]).toMatchObject({ text: 'visible prompt', missingReason: 'CLINE_MESSAGES_NON_TEXT_PART_OMITTED' });
    const reader = new ClineConversationHistoryReader({
      listSessions: async () => [{ nativeSessionId: 'session-1', updatedAtMs: null }],
      read: async () => ({ nativeSessionId: 'session-1', source: 'SESSION_MESSAGES', turns }),
    });
    await expect(reader.describeRanges({ ...call, cursor: null, maxRanges: 1, maxBytes: 4_096 })).resolves.toMatchObject({
      ranges: [{ fidelity: 'ORIGINAL_PARTIAL', missingReason: 'CLINE_MESSAGES_NON_TEXT_PART_OMITTED' }],
    });
  });
  it('preserves empty text parts, Unicode separators and omitted-part fidelity', () => {
    const turns = clineTurnsFromMessages('session-1', {
      sessionId: 'session-1',
      messages: [
        { id: 'user-1', role: 'user', content: [{ type: 'text', text: '' }, { type: 'image' }, { type: 'text', text: '中😀' }, { type: 'text', text: '' }] },
      ],
    });
    expect(turns).toEqual([
      { turnId: 'user-1', nativeTurnId: 'user-1', role: 'USER', text: '\n中😀\n', occurredAtMs: null, missingReason: 'CLINE_MESSAGES_NON_TEXT_PART_OMITTED' },
    ]);
  });
  it('keeps ambiguity local to its user turn with three terminal candidates and an intermediate message', () => {
    const turns = clineTurnsFromMessages('session-1', {
      sessionId: 'session-1',
      messages: [
        { id: 'user-1', role: 'user', content: [{ type: 'text', text: 'first prompt' }] },
        { id: 'intermediate', role: 'assistant', content: [{ type: 'text', text: 'checking' }, { type: 'tool_use' }] },
        ...['a', 'b', 'c'].map((id) => ({ id, role: 'assistant', content: [{ type: 'text', text: id }] })),
        { id: 'user-2', role: 'user', content: [{ type: 'text', text: 'second prompt' }] },
        { id: 'final', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      ],
    });
    expect(turns.slice(1, 5)).toEqual(
      Array.from({ length: 4 }, () => expect.objectContaining({ nativeTurnId: 'user-1', text: null, missingReason: 'CLINE_MESSAGES_TERMINAL_AMBIGUOUS' })),
    );
    expect(turns.at(-1)).toMatchObject({ nativeTurnId: 'user-2', text: 'answer', missingReason: null });
  });
  it('retains the full content-part bound and reports an oversized joined body without truncation', () => {
    const content = Array.from({ length: 4_096 }, () => ({ type: 'text', text: '中😀'.repeat(64) }));
    const raw = { sessionId: 'session-1', messages: [{ id: 'user-1', role: 'user', content }] };
    const turns = clineTurnsFromMessages('session-1', raw);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.missingReason).toBe('CLINE_MESSAGES_VISIBLE_TEXT_TOO_LARGE');
    expect(turns[0]?.text).toBeNull();
    content.push({ type: 'text', text: '' });
    expect(() => clineTurnsFromMessages('session-1', raw)).toThrow('CLINE_MESSAGES_INVALID');
  });
});
