import { describe, expect, it, vi } from 'vitest';
import { parseWorkBuddyHook, parseWorkBuddyTranscript } from './workbuddy-native.js';

const user = {
  id: 'u1',
  type: 'message',
  role: 'user',
  sessionId: 's1',
  timestamp: 1,
  providerData: { startsNewUserRequest: true, conversationRequestId: 't1' },
  content: [{ type: 'text', text: '<system-reminder>PRIVATE TEMPLATE</system-reminder><user_query>line 1\n  line 2</user_query>' }],
};
const assistant = {
  id: 'a1',
  parentId: 'u1',
  type: 'message',
  role: 'assistant',
  sessionId: 's1',
  timestamp: 2,
  status: 'completed',
  providerData: { conversationRequestId: 't1' },
  content: [{ type: 'text', text: 'visible\nanswer' }],
};
const bytes = (...rows: unknown[]) => Buffer.from(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
const hook = {
  hook_event_name: 'UserPromptSubmit',
  session_id: 's1',
  generation_id: 't1',
  cwd: '/synthetic',
  transcript_path: '/synthetic/s1.jsonl',
  is_internal_continuation: false,
  prompt: 'line 1line 2',
};

describe('WorkBuddy native forward-compatible contract', () => {
  it('keeps prompt tokens opaque until the authorized read boundary and rejects duplicate identities', () => {
    const payload = bytes({ ...hook, prompt: 'private\ncontent' });
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const parsed = parseWorkBuddyHook(payload);
      expect(parse.mock.calls.some(([value]) => String(value).includes('private'))).toBe(false);
      expect(parsed.readTask()).toBe('private\ncontent');
      expect(parse.mock.calls.some(([value]) => String(value).includes('private'))).toBe(true);
    } finally {
      parse.mockRestore();
    }
    expect(() => parseWorkBuddyHook(Buffer.from('{"session_id":"a","session_id":"b"}'))).toThrow('WORKBUDDY_HOOK_JSON_INVALID');
  });
  it('accepts additive fields and newer versions without widening behavior', () => {
    const parsed = parseWorkBuddyHook(bytes({ ...hook, version: '99.4.0', future: { anything: true } }));
    expect(parsed.turnId).toBe('t1');
    expect(parsed.readTask()).toBe('line 1line 2');
    expect(parseWorkBuddyTranscript(bytes({ ...user, future: true }, assistant), 's1')[0]?.messages[0]?.text).toBe('line 1\n  line 2');
  });
  it.each([undefined, 4, {}, ''])('rejects missing or changed native turn identity %s', (value) => {
    expect(() => parseWorkBuddyHook(bytes({ ...hook, generation_id: value }))).toThrow('WORKBUDDY_IDENTITY_INVALID');
  });
  it('does not infer completion from an unknown event', () => {
    expect(() => parseWorkBuddyHook(bytes({ ...hook, hook_event_name: 'FutureDone' }))).toThrow('WORKBUDDY_EVENT_UNSUPPORTED');
  });
  it('retains original newlines and excludes reasoning, templates and compaction summaries', () => {
    const reasoning = { id: 'r1', parentId: 'u1', type: 'reasoning', sessionId: 's1', content: 'PRIVATE REASONING' };
    const summary = {
      id: 'compact',
      logicalParentId: 'a1',
      type: 'message',
      role: 'user',
      sessionId: 's1',
      providerData: { isCompacted: true, isCompactInternal: true },
      content: [{ type: 'text', text: '<user_query>NOT USER</user_query>' }],
    };
    const result = parseWorkBuddyTranscript(bytes(user, reasoning, { ...assistant, parentId: 'r1' }, summary), 's1');
    expect(result).toHaveLength(1);
    expect(result[0]?.messages.map((message) => message.text)).toEqual(['line 1\n  line 2', 'visible\nanswer']);
    expect(result[0]?.active).toBe(true);
  });
  it('preserves every assistant message under its exact immutable native identity', () => {
    const result = parseWorkBuddyTranscript(bytes(user, assistant, { ...assistant, id: 'a2', parentId: 'a1', content: 'second visible message' }), 's1');
    expect(result[0]?.messages[0]?.text).toBe('line 1\n  line 2');
    expect(result[0]?.messages.slice(1).map((message) => [message.text, message.missingReason])).toEqual([
      ['visible\nanswer', null],
      ['second visible message', null],
    ]);
  });
  it('keeps edited branches separate instead of concatenating old and new turns', () => {
    const edited = { ...user, id: 'u2', providerData: { startsNewUserRequest: true, conversationRequestId: 't2' } };
    const result = parseWorkBuddyTranscript(bytes(user, assistant, edited), 's1');
    expect(result.map((range) => [range.turnId, range.active])).toEqual([
      ['t1', false],
      ['t2', true],
    ]);
  });
  it('reports exact gaps and unknown content instead of inventing original text', () => {
    const result = parseWorkBuddyTranscript(bytes({ ...user, content: [{ type: 'image', data: 'synthetic' }] }, { ...assistant, parentId: 'missing' }), 's1');
    expect(result[0]?.messages[0]?.text).toBeNull();
    expect(result[0]?.missingReason).toBe('WORKBUDDY_PARENT_RANGE_MISSING');
  });
  it('refuses a foreign session, conflicting duplicate, truncated record and corrupt UTF8', () => {
    expect(() => parseWorkBuddyTranscript(bytes(user), 's2')).toThrow('WORKBUDDY_SESSION_MISMATCH');
    expect(() => parseWorkBuddyTranscript(bytes(user, { ...user, timestamp: 2 }), 's1')).toThrow('WORKBUDDY_DUPLICATE_ID_CONFLICT');
    expect(() => parseWorkBuddyTranscript(bytes(user).subarray(0, -1), 's1')).toThrow('WORKBUDDY_TRANSCRIPT_NOT_SETTLED');
    expect(() => parseWorkBuddyTranscript(Buffer.from([0xff, 0x0a]), 's1')).toThrow();
  });
  it('does not silently strip literal/ambiguous user envelopes', () => {
    const result = parseWorkBuddyTranscript(bytes({ ...user, content: '<user_query>literal <user_query>nested</user_query></user_query>' }), 's1');
    expect(result[0]?.messages[0]?.text).toBeNull();
  });
});
