import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseWorkBuddyHook } from '@sapilume/agent-connector-bridge/workbuddy-native';
import { readWorkBuddyTranscript } from '@sapilume/agent-connector-bridge/workbuddy-transcript-files';
import { handleWorkBuddyHook, type WorkBuddyHookPort } from './hook.js';

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
function fixture() {
  const profileRoot = mkdtempSync(join(tmpdir(), 'sapi-workbuddy-hook-'));
  roots.push(profileRoot);
  const project = join(profileRoot, 'projects', 'synthetic');
  mkdirSync(project, { recursive: true });
  const path = join(project, 'session.jsonl');
  const client = {
    bootstrap: vi.fn(async () => ({ outcome: 'CONNECTED', bindingKeychainAccount: 'synthetic-account' })),
    preflight: vi.fn(async () => ({ captureEligible: true, contextEligible: false })),
    deliverContext: vi.fn(
      async (_input: unknown, _secret: string): Promise<{ outcome: string; contextText: string | null; runId: string | null; exposureId: string | null }> => ({
        outcome: 'EMPTY',
        contextText: null,
        runId: null,
        exposureId: null,
      }),
    ),
    event: vi.fn(async (_input: unknown, _secret: string) => ({ outcome: 'ACCEPTED' })),
    observeRunBoundary: vi.fn(async (_input: unknown, _secret: string) => ({})),
    reportContextHandoff: vi.fn(async (_input: unknown, _secret: string) => ({})),
  };
  const port = {
    client,
    profileRoot,
    installationId: 'synthetic-installation',
    bindingSecret: vi.fn(async () => 'synthetic'),
    gap: vi.fn(),
    writeResponse: vi.fn(async (_response: unknown) => {}),
    readTranscript: vi.fn(readWorkBuddyTranscript),
  };
  // Responses are deliberately minimal: the hook is tested against the fields it consumes.
  const run = (event: string, extra = {}) =>
    handleWorkBuddyHook(
      parseWorkBuddyHook(
        Buffer.from(
          JSON.stringify({
            hook_event_name: event,
            session_id: 'session',
            generation_id: 'turn',
            cwd: project,
            transcript_path: path,
            is_internal_continuation: false,
            prompt: 'firstsecond',
            ...extra,
          }),
        ),
      ),
      port as unknown as WorkBuddyHookPort,
    );
  const publish = (turn = 'turn', text = 'first\n  second') =>
    writeFileSync(
      path,
      [
        {
          id: 'u',
          sessionId: 'session',
          type: 'message',
          role: 'user',
          providerData: { startsNewUserRequest: true, conversationRequestId: turn },
          content: `<system-reminder>not user</system-reminder><user_query>${text}</user_query>`,
        },
        {
          id: 'a',
          parentId: 'u',
          sessionId: 'session',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          providerData: { conversationRequestId: turn },
          content: [{ type: 'text', text: 'visible answer' }],
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    );
  return { port, client, run, publish, path };
}

describe('WorkBuddy post-publication native capture', () => {
  it('injects only prepared Context and acknowledges delivery only after successful stdout', async () => {
    const f = fixture();
    f.client.preflight.mockResolvedValue({ captureEligible: true, contextEligible: true });
    f.client.deliverContext.mockResolvedValue({ outcome: 'PREPARED', contextText: 'synthetic context', runId: 'run', exposureId: 'exposure' });
    await f.run('UserPromptSubmit');
    expect(f.port.writeResponse).toHaveBeenCalledWith({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: '[Sapilume control] runId=run; baseExposureId=exposure; tool=request_run_context\n\nsynthetic context',
      },
    });
    expect(f.client.reportContextHandoff.mock.calls[0]?.[0]).toMatchObject({ handoff: 'REPORTED', runId: 'run', exposureId: 'exposure' });
    expect(f.port.readTranscript).not.toHaveBeenCalled();
    f.port.writeResponse.mockRejectedValueOnce(new Error('closed pipe'));
    await expect(f.run('UserPromptSubmit')).rejects.toThrow('closed pipe');
    expect(f.client.reportContextHandoff.mock.calls.at(-1)?.[0]).toMatchObject({ handoff: 'FAILED' });
  });
  it('never reads or waits for the absent original at submit; captures exact original at Stop', async () => {
    const f = fixture();
    await f.run('UserPromptSubmit');
    expect(f.port.readTranscript).not.toHaveBeenCalled();
    expect(f.client.event).not.toHaveBeenCalled();
    f.publish();
    await f.run('Stop');
    expect(f.client.event.mock.calls[0]?.[0]).toMatchObject({ nativeTurnId: 'turn', role: 'USER', payload: 'first\n  second' });
    expect(f.client.event).toHaveBeenCalledTimes(1);
    expect(f.port.gap).not.toHaveBeenCalled();
  });
  it('replays stable user/assistant identities and emits terminal only from native completed FinalStop', async () => {
    const f = fixture();
    f.publish();
    await f.run('Stop');
    await f.run('FinalStop', { final_stop_reason: 'completed' });
    await f.run('FinalStop', { final_stop_reason: 'completed' });
    const events = f.client.event.mock.calls.map((args) => args[0]) as unknown as { bridgeRequestId: string; role: string; finality: string }[];
    expect(events).toHaveLength(5);
    expect(events[0]?.bridgeRequestId).toBe(events[1]?.bridgeRequestId);
    expect(events[2]?.bridgeRequestId).toBe(events[4]?.bridgeRequestId);
    expect(events[2]).toMatchObject({ role: 'ASSISTANT', finality: 'TERMINAL' });
  });
  it('does not open transcripts after capture revocation', async () => {
    const f = fixture();
    f.client.preflight.mockResolvedValue({ captureEligible: false, contextEligible: false });
    await f.run('FinalStop', { final_stop_reason: 'completed' });
    expect(f.port.readTranscript).not.toHaveBeenCalled();
    expect(f.client.event).not.toHaveBeenCalled();
  });
  it('rechecks permission between the read and each event', async () => {
    const f = fixture();
    f.publish();
    f.client.preflight
      .mockResolvedValueOnce({ captureEligible: true, contextEligible: false })
      .mockResolvedValue({ captureEligible: false, contextEligible: false });
    await f.run('FinalStop');
    expect(f.port.readTranscript).toHaveBeenCalledOnce();
    expect(f.client.event).not.toHaveBeenCalled();
  });
  it('does not capture a neighboring turn as a fallback', async () => {
    const f = fixture();
    f.publish('other-turn');
    await f.run('FinalStop');
    expect(f.port.gap).toHaveBeenCalledWith('WORKBUDDY_TURN_NOT_PUBLISHED');
    expect(f.client.event).not.toHaveBeenCalled();
  });
  it('reports a still-writing transcript and can capture a subsequent settled notification', async () => {
    const f = fixture();
    writeFileSync(f.path, '{"unfinished":');
    await f.run('Stop');
    expect(f.port.gap).toHaveBeenCalledWith('WORKBUDDY_TRANSCRIPT_NOT_SETTLED');
    expect(f.client.event).not.toHaveBeenCalled();
    f.publish();
    await f.run('FinalStop', { final_stop_reason: 'completed' });
    expect(f.client.event).toHaveBeenCalledTimes(2);
  });
  it('does not invent terminal success for cancellation or unknown future reason', async () => {
    const f = fixture();
    f.publish();
    await f.run('FinalStop', { final_stop_reason: 'future-reason' });
    expect(f.client.observeRunBoundary.mock.calls.at(-1)?.[0]).toMatchObject({ boundary: 'UNKNOWN' });
    expect(f.client.event.mock.calls.at(-1)?.[0]).toMatchObject({ finality: 'CONTINUATION_REQUESTED' });
  });
  it('rejects child identity rather than contaminating the parent conversation', async () => {
    const f = fixture();
    await expect(f.run('Stop', { agent_id: 'child' })).rejects.toThrow('WORKBUDDY_CHILD_IDENTITY_INVALID');
    expect(f.client.bootstrap).not.toHaveBeenCalled();
    expect(f.port.readTranscript).not.toHaveBeenCalled();
  });
  it('does not capture internal continuation prompts', async () => {
    const f = fixture();
    await f.run('UserPromptSubmit', { is_internal_continuation: true });
    expect(f.client.preflight).not.toHaveBeenCalled();
    expect(f.client.event).not.toHaveBeenCalled();
  });
});

it('retries only an unfinished publication and rechecks authorization before rereading', async () => {
  const f = fixture();
  f.publish();
  f.port.readTranscript.mockImplementationOnce(() => {
    throw Object.assign(new Error('synthetic publication pending'), { code: 'ENOENT' });
  });
  await f.run('FinalStop', { final_stop_reason: 'completed' });
  expect(f.port.readTranscript).toHaveBeenCalledTimes(2);
  expect(f.client.event).toHaveBeenCalledTimes(2);
  expect(f.port.gap).not.toHaveBeenCalled();
  const denied = fixture();
  denied.publish();
  denied.port.readTranscript.mockImplementationOnce(() => {
    throw Object.assign(new Error('synthetic pending'), { code: 'ENOENT' });
  });
  denied.client.preflight
    .mockResolvedValueOnce({ captureEligible: true, contextEligible: false })
    .mockResolvedValue({ captureEligible: false, contextEligible: false });
  await denied.run('FinalStop');
  expect(denied.port.readTranscript).toHaveBeenCalledTimes(1);
  expect(denied.client.event).not.toHaveBeenCalled();
});
