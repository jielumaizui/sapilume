import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseCodexHookPayload } from './codex-codec.js';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-fixtures');

function fixture(name: string): string {
  return readFileSync(join(fixturesDir, name), 'utf8');
}

describe('codex hook codec', () => {
  it('parses a real SessionStart(startup) payload captured from Codex CLI 0.142.0', () => {
    const event = parseCodexHookPayload(fixture('session-start-startup.json'));
    expect(event).toEqual({
      kind: 'SESSION_STARTED',
      sessionId: expect.any(String),
      source: 'startup',
      cwd: '/tmp/sapilume-isolated/work',
    });
  });

  it('parses a real SessionStart(resume) payload as SESSION_RESUMED', () => {
    const event = parseCodexHookPayload(fixture('session-start-resume.json'));
    expect(event).toMatchObject({ kind: 'SESSION_RESUMED', source: 'resume' });
  });

  it('parses a real UserPromptSubmit payload with its native turn identity', () => {
    const event = parseCodexHookPayload(fixture('user-prompt-submit.json'));
    expect(event).toEqual({
      kind: 'USER_PROMPT_SUBMITTED',
      sessionId: expect.any(String),
      turnId: expect.any(String),
      prompt: 'Reply with exactly: ok',
      cwd: '/tmp/sapilume-isolated/work',
    });
  });

  it('parses the documented Stop payload shape with stop_hook_active', () => {
    const event = parseCodexHookPayload(fixture('stop.json'));
    expect(event).toEqual({
      kind: 'ASSISTANT_STOP_OBSERVED',
      sessionId: expect.any(String),
      turnId: expect.any(String),
      cwd: '/tmp/sapilume-isolated/work',
      stopHookActive: false,
      lastAssistantMessage: 'ok',
    });
  });

  it('parses the documented SessionEnd payload shape', () => {
    const event = parseCodexHookPayload(fixture('session-end.json'));
    expect(event).toMatchObject({ kind: 'SESSION_ENDED', reason: 'other' });
  });

  it('maps a cleared conversation to SESSION_STARTED', () => {
    const payload = JSON.parse(fixture('session-start-startup.json')) as Record<string, unknown>;
    payload['source'] = 'clear';
    expect(parseCodexHookPayload(JSON.stringify(payload))).toMatchObject({
      kind: 'SESSION_STARTED',
      source: 'clear',
    });
  });

  it('maps compact to SESSION_COMPACTED', () => {
    const payload = JSON.parse(fixture('session-start-startup.json')) as Record<string, unknown>;
    payload['source'] = 'compact';
    expect(parseCodexHookPayload(JSON.stringify(payload))).toMatchObject({
      kind: 'SESSION_COMPACTED',
      source: 'compact',
    });
  });

  it('rejects content events without a native turn id instead of inventing one', () => {
    const promptPayload = JSON.parse(fixture('user-prompt-submit.json')) as Record<string, unknown>;
    delete promptPayload['turn_id'];
    expect(() => parseCodexHookPayload(JSON.stringify(promptPayload))).toThrowError(
      /invalid/,
    );

    const stopPayload = JSON.parse(fixture('stop.json')) as Record<string, unknown>;
    delete stopPayload['turn_id'];
    expect(() => parseCodexHookPayload(JSON.stringify(stopPayload))).toThrowError(/invalid/);
  });

  it('rejects non-JSON input and unknown hook events', () => {
    expect(() => parseCodexHookPayload('not json')).toThrowError(/not JSON/);
    expect(() =>
      parseCodexHookPayload(JSON.stringify({ hook_event_name: 'PreToolUse' })),
    ).toThrowError(/invalid/);
  });

  it('strips unknown fields so additive Codex changes do not break parsing', () => {
    const payload = JSON.parse(fixture('user-prompt-submit.json')) as Record<string, unknown>;
    payload['future_codex_field'] = { nested: true };
    expect(parseCodexHookPayload(JSON.stringify(payload))).toMatchObject({
      kind: 'USER_PROMPT_SUBMITTED',
    });
  });

  it('is pure: a replayed payload produces an equal event and never a new identity', () => {
    // Contract pin for the verified "no stable invocation/retry identity"
    // fact: the codec itself must not synthesize retry or invocation ids, so
    // a bridge-internal retry yields an equal event and each new Codex
    // invocation becomes a distinct observation downstream (F0-07).
    const raw = fixture('stop.json');
    const first = parseCodexHookPayload(raw);
    const second = parseCodexHookPayload(raw);
    expect(second).toEqual(first);
    expect(first).not.toHaveProperty('invocationId');
    expect(first).not.toHaveProperty('retryId');
    expect(first).not.toHaveProperty('stopCycle');
  });
});
