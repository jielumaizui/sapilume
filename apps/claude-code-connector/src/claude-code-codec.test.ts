import { describe, expect, it } from 'vitest';
import { ClaudeCodePayloadInvalid, deferClaudeCodeStop, deferClaudeCodeUserPrompt, parseClaudeCodeHookMetadata } from './claude-code-codec.js';

describe('Claude Code Hook codec', () => {
  const promptId = '8cc57ffe-1847-450d-93cc-480e2424b40c';
  it('keeps UserPromptSubmit content opaque until the deferred read boundary', () => {
    const raw = JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-1',
      prompt_id: promptId,
      cwd: '/workspace',
      prompt: 'the private prompt',
      future_field: { retainedByClaude: true },
    });
    const metadata = parseClaudeCodeHookMetadata(raw);
    if (metadata.kind !== 'USER_PROMPT_SUBMITTED') throw new Error('expected UserPromptSubmit');
    expect(metadata).toEqual({
      kind: 'USER_PROMPT_SUBMITTED',
      sessionId: 'session-1',
      promptId,
      cwd: '/workspace',
    });
    expect(deferClaudeCodeUserPrompt(raw, metadata).readPrompt()).toBe('the private prompt');
  });

  it('accepts only known Hook event shapes while allowing upstream additive fields', () => {
    expect(
      parseClaudeCodeHookMetadata(
        JSON.stringify({
          hook_event_name: 'Stop',
          session_id: 'session-1',
          prompt_id: promptId,
          cwd: '/workspace',
          stop_hook_active: false,
          last_assistant_message: 'private assistant message',
        }),
      ),
    ).toEqual({
      kind: 'ASSISTANT_STOP_OBSERVED',
      sessionId: 'session-1',
      promptId,
      cwd: '/workspace',
      stopHookActive: false,
    });
    const stopRaw = JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 'session-1',
      prompt_id: promptId,
      stop_hook_active: true,
      last_assistant_message: 'private assistant message',
    });
    const stopMetadata = parseClaudeCodeHookMetadata(stopRaw);
    if (stopMetadata.kind !== 'ASSISTANT_STOP_OBSERVED') throw new Error('expected Stop');
    expect(deferClaudeCodeStop(stopRaw, stopMetadata).readAssistantMessage()).toBe('private assistant message');
    expect(
      parseClaudeCodeHookMetadata(
        JSON.stringify({
          hook_event_name: 'SessionStart',
          session_id: 'session-1',
          source: 'startup',
          future: true,
        }),
      ),
    ).toEqual({ kind: 'SESSION_STARTED', sessionId: 'session-1', source: 'startup' });
    expect(
      parseClaudeCodeHookMetadata(
        JSON.stringify({
          hook_event_name: 'SessionEnd',
          session_id: 'session-1',
          future: true,
        }),
      ),
    ).toEqual({ kind: 'SESSION_ENDED', sessionId: 'session-1', reason: 'claude_code_session_end' });
    expect(() =>
      parseClaudeCodeHookMetadata(
        JSON.stringify({
          hook_event_name: 'PreToolUse',
          session_id: 'session-1',
        }),
      ),
    ).toThrow(ClaudeCodePayloadInvalid);
  });

  it('refuses to extract content from an invalid UserPromptSubmit payload', () => {
    const raw = JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-1',
      prompt_id: promptId,
      prompt: '',
    });
    const metadata = parseClaudeCodeHookMetadata(raw);
    if (metadata.kind !== 'USER_PROMPT_SUBMITTED') throw new Error('expected UserPromptSubmit');
    expect(() => deferClaudeCodeUserPrompt(raw, metadata).readPrompt()).toThrow(ClaudeCodePayloadInvalid);
  });

  it('rejects a missing or malformed native prompt identity', () => {
    for (const promptIdValue of [undefined, '', 'made-up-turn', '8cc57ffe-1847-450d-93cc-480e2424b40z']) {
      for (const hookEventName of ['UserPromptSubmit', 'Stop']) {
        expect(() =>
          parseClaudeCodeHookMetadata(
            JSON.stringify({
              hook_event_name: hookEventName,
              session_id: 'session-1',
              prompt_id: promptIdValue,
              stop_hook_active: false,
            }),
          ),
        ).toThrow(ClaudeCodePayloadInvalid);
      }
    }
  });

  it.each([
    ['[]', 'root must be an object'],
    ['{} false', 'trailing JSON content'],
    ['{}', 'missing hook_event_name'],
    ['{"hook_event_name":true}', 'hook_event_name must be a string'],
    ['{"x":0,"x":1}', 'duplicate x field'],
    ['{"x" 1}', 'object key is missing its value separator'],
    ['{"x":1 "y":2}', 'object fields must be comma separated'],
    ['{"x":{"y" 1}}', 'object key is missing its value separator'],
    ['{"x":{"y":1 "z":2}}', 'object fields must be comma separated'],
    ['{"x":[1 2]}', 'array values must be comma separated'],
    ['{"x":undefined}', 'invalid JSON value'],
    ['{"x":"unterminated}', 'unterminated JSON string'],
    ['{"x":"line\nbreak"}', 'control character in JSON string'],
    [String.raw`{"x":"\q"}`, 'invalid JSON escape'],
    [String.raw`{"x":"\u12gg"}`, 'invalid JSON unicode escape'],
    ['{"x":"ending\\', 'unterminated JSON escape'],
    [`{"x":${'['.repeat(65)}0${']'.repeat(65)}}`, 'JSON nesting limit exceeded'],
  ])('rejects malformed routing JSON %s without decoding content', (raw, reason) => {
    expect(() => parseClaudeCodeHookMetadata(raw)).toThrow(`Claude Code Hook payload is invalid: ${reason}`);
  });

  it('skips well-formed additive arrays, objects, literals and escaped strings', () => {
    expect(
      parseClaudeCodeHookMetadata(
        String.raw` {"hook_event_name":"SessionEnd","session_id":"session-1","reason":"done",` +
          String.raw`"extra":[{},[],null,true,false,-1.5e+2,{"text":"quote\" slash\\ tab\t unicode\u0041"}]} `,
      ),
    ).toEqual({ kind: 'SESSION_ENDED', sessionId: 'session-1', reason: 'done' });
  });

  it.each([undefined, 'false', 0, null])('rejects non-boolean Stop recursion metadata %s', (stopHookActive) => {
    const raw = JSON.stringify({ hook_event_name: 'Stop', session_id: 'session-1', prompt_id: promptId, stop_hook_active: stopHookActive });
    expect(() => parseClaudeCodeHookMetadata(raw)).toThrow(ClaudeCodePayloadInvalid);
  });
});
