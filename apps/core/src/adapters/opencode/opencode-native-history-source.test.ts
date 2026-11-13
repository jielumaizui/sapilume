import { describe, expect, it, vi } from 'vitest';
import { CliProcessRunner } from '../agent-connector/cli-process-runner.js';
import { OpenCodeNativeHistorySource, ProcessOpenCodeCliRunner, type OpenCodeCliRunner } from './opencode-native-history-source.js';

const call = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };

function runner(responses: Record<string, string>): {
  readonly calls: Array<readonly string[]>;
  readonly runner: OpenCodeCliRunner;
} {
  const calls: Array<readonly string[]> = [];
  return {
    calls,
    runner: {
      run: async ({ args }) => {
        calls.push(args);
        const response = responses[args.join(' ')];
        if (response === undefined) throw new Error(`unexpected OpenCode invocation: ${args.join(' ')}`);
        return response;
      },
    },
  };
}

describe('OpenCodeNativeHistorySource', () => {
  it('uses only documented session-list/export commands and retains exact visible text fidelity', async () => {
    const fixture = runner({
      'session list --format json': JSON.stringify([
        { id: 'session-old', updated: 1_000 },
        { id: 'session-new', updated: 2_000 },
      ]),
      'export session-new': JSON.stringify({
        info: { id: 'session-new' },
        messages: [
          {
            info: { id: 'user-1', role: 'user', time: { created: 1_000 } },
            parts: [{ type: 'text', text: 'exact prompt' }],
          },
          {
            info: {
              id: 'assistant-1',
              parentID: 'user-1',
              role: 'assistant',
              time: { created: 1_001, completed: 2_000 },
            },
            parts: [{ type: 'text', text: 'visible answer' }, { type: 'tool' }],
          },
        ],
      }),
    });
    const source = new OpenCodeNativeHistorySource({ executable: 'opencode-under-test', runner: fixture.runner });

    await expect(source.listSessions(call)).resolves.toEqual([
      { nativeSessionId: 'session-new', updatedAtMs: 2_000 },
      { nativeSessionId: 'session-old', updatedAtMs: 1_000 },
    ]);
    await expect(source.read({ ...call, nativeSessionId: 'session-new' })).resolves.toEqual({
      nativeSessionId: 'session-new',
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
      ],
    });
    expect(fixture.calls).toEqual([
      ['session', 'list', '--format', 'json'],
      ['export', 'session-new'],
    ]);
  });

  it('fails closed for malformed, duplicate, mismatched, oversized, cancelled, or invalid native history', async () => {
    const malformed = new OpenCodeNativeHistorySource({
      runner: runner({
        'session list --format json': '{not-json}',
      }).runner,
    });
    await expect(malformed.listSessions(call)).rejects.toThrow('OPENCODE_SESSION_LIST_INVALID');

    const duplicate = new OpenCodeNativeHistorySource({
      runner: runner({
        'session list --format json': JSON.stringify([
          { id: 'session-1', updated: 1 },
          { id: 'session-1', updated: 2 },
        ]),
      }).runner,
    });
    await expect(duplicate.listSessions(call)).rejects.toThrow('OPENCODE_SESSION_LIST_INVALID');

    const mismatched = new OpenCodeNativeHistorySource({
      runner: runner({
        'export session-1': JSON.stringify({ info: { id: 'other-session' }, messages: [] }),
      }).runner,
    });
    await expect(mismatched.read({ ...call, nativeSessionId: 'session-1' })).rejects.toThrow('OPENCODE_EXPORT_INVALID');

    const oversized = new OpenCodeNativeHistorySource({
      runner: runner({
        'session list --format json': 'x'.repeat(64 * 1024 * 1024 + 1),
      }).runner,
    });
    await expect(oversized.listSessions(call)).rejects.toThrow('OPENCODE_HISTORY_OUTPUT_TOO_LARGE');

    await expect(malformed.read({ ...call, nativeSessionId: 'x'.repeat(1_025) })).rejects.toThrow('OPENCODE_HISTORY_SESSION_INVALID');
    await expect(malformed.read({ ...call, nativeSessionId: '--help' })).rejects.toThrow('OPENCODE_HISTORY_SESSION_INVALID');
    const aborted = new AbortController();
    aborted.abort();
    await expect(malformed.listSessions({ ...call, signal: aborted.signal })).rejects.toThrow('OPENCODE_HISTORY_CANCELLED');
  });
});

it('preserves an unsettled process failure when OpenCode cancellation races cleanup', async () => {
  const controller = new AbortController();
  const owner = new CliProcessRunner();
  const processSettlement = new Promise<void>(() => undefined);
  const failure = Object.assign(new Error('AGENT_CLI_PROCESS_CLOSE_TIMEOUT'), { processSettlement });
  const run = vi.spyOn(owner, 'run').mockImplementation(async () => {
    controller.abort();
    return { error: failure, stdout: '', stderr: '' };
  });
  try {
    await expect(
      new ProcessOpenCodeCliRunner(owner).run({
        executable: 'isolated-synthetic',
        args: [],
        signal: controller.signal,
        deadlineAtMs: Date.now() + 1000,
      }),
    ).rejects.toBe(failure);
    expect(failure.processSettlement).toBe(processSettlement);
  } finally {
    run.mockRestore();
    await owner.close();
  }
});
