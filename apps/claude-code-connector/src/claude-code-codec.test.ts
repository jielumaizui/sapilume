import { describe, expect, it } from 'vitest';
import { ClaudeCodePayloadInvalid, deferClaudeCodeStop, deferClaudeCodeUserPrompt, parseClaudeCodeHookMetadata } from './claude-code-codec.js';

describe('Claude Code Hook codec', () => {
  it('keeps UserPromptSubmit content opaque until the deferred read boundary', () => {
    const raw = JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'session-1',
      transcript_path: '/tmp/.claude/projects/project/session.jsonl',
      cwd: '/workspace',
      prompt: 'the private prompt',
      future_field: { retainedByClaude: true },
    });
    const metadata = parseClaudeCodeHookMetadata(raw);
    if (metadata.kind !== 'USER_PROMPT_SUBMITTED') throw new Error('expected UserPromptSubmit');
    expect(metadata).toEqual({
      kind: 'USER_PROMPT_SUBMITTED',
      sessionId: 'session-1',
      transcriptPath: '/tmp/.claude/projects/project/session.jsonl',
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
          transcript_path: '/tmp/.claude/projects/project/session.jsonl',
          cwd: '/workspace',
          stop_hook_active: false,
          last_assistant_message: 'private assistant message',
        }),
      ),
    ).toEqual({
      kind: 'ASSISTANT_STOP_OBSERVED',
      sessionId: 'session-1',
      transcriptPath: '/tmp/.claude/projects/project/session.jsonl',
      cwd: '/workspace',
      stopHookActive: false,
    });
    const stopRaw = JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 'session-1',
      transcript_path: '/tmp/.claude/projects/project/session.jsonl',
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
      transcript_path: '/tmp/.claude/projects/project/session.jsonl',
      prompt: '',
    });
    const metadata = parseClaudeCodeHookMetadata(raw);
    if (metadata.kind !== 'USER_PROMPT_SUBMITTED') throw new Error('expected UserPromptSubmit');
    expect(() => deferClaudeCodeUserPrompt(raw, metadata).readPrompt()).toThrow(ClaudeCodePayloadInvalid);
  });
});
