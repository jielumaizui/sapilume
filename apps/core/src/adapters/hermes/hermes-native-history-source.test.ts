import { describe, expect, it } from 'vitest';
import { HermesNativeHistorySource } from './hermes-native-history-source.js';
import type { HermesCliRunner } from './hermes-cli.js';

const call = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };

function runner(responses: Record<string, string>): {
  readonly calls: Array<readonly string[]>;
  readonly runner: HermesCliRunner;
} {
  const calls: Array<readonly string[]> = [];
  return {
    calls,
    runner: {
      run: async ({ args }) => {
        calls.push(args);
        const output = responses[args.join(' ')];
        if (output === undefined) throw new Error(`unexpected Hermes invocation: ${args.join(' ')}`);
        return { output, error: null };
      },
    },
  };
}

describe('HermesNativeHistorySource', () => {
  it('uses only public sessions export and maps the documented exported SessionDB rows', async () => {
    const fixture = runner({
      'sessions export -': [
        JSON.stringify({ id: 'older', started_at: 1, ended_at: 2, messages: [] }),
        JSON.stringify({ id: 'newer', started_at: 3, last_activity_at: 4, messages: [] }),
      ].join('\n'),
      'sessions export - --session-id newer': JSON.stringify({
        id: 'newer',
        started_at: 3,
        messages: [
          { id: 11, role: 'user', content: 'exact visible prompt', timestamp: 3 },
          {
            id: 12,
            role: 'assistant',
            content: 'exact visible reply',
            api_content: 'model wire content',
            timestamp: 4,
          },
        ],
      }),
    });
    const source = new HermesNativeHistorySource({
      executable: 'hermes-under-test',
      hermesHome: '/isolated/hermes',
      runner: fixture.runner,
    });

    await expect(source.listSessions(call)).resolves.toEqual([
      { nativeSessionId: 'newer', updatedAtMs: 4_000 },
      { nativeSessionId: 'older', updatedAtMs: 2_000 },
    ]);
    await expect(source.read({ ...call, nativeSessionId: 'newer' })).resolves.toEqual({
      nativeSessionId: 'newer',
      source: 'SESSION_EXPORT',
      turns: [
        {
          turnId: '11',
          nativeTurnId: '11',
          role: 'USER',
          text: 'exact visible prompt',
          occurredAtMs: 3_000,
          missingReason: null,
        },
        {
          turnId: '12',
          nativeTurnId: '12',
          role: 'ASSISTANT',
          text: 'exact visible reply',
          occurredAtMs: 4_000,
          missingReason: null,
        },
      ],
    });
    expect(fixture.calls).toEqual([
      ['sessions', 'export', '-'],
      ['sessions', 'export', '-', '--session-id', 'newer'],
    ]);
  });

  it('fails closed for malformed, duplicate, oversized, cancelled, or unsafe history reads', async () => {
    const malformed = new HermesNativeHistorySource({
      runner: { run: async () => ({ output: '{not-json}', error: null }) },
    });
    await expect(malformed.listSessions(call)).rejects.toThrow('HERMES_SESSION_EXPORT_INVALID');
    const duplicate = new HermesNativeHistorySource({
      runner: {
        run: async () => ({
          output: [JSON.stringify({ id: 'session-1', started_at: 1, messages: [] }), JSON.stringify({ id: 'session-1', started_at: 2, messages: [] })].join(
            '\n',
          ),
          error: null,
        }),
      },
    });
    await expect(duplicate.listSessions(call)).rejects.toThrow('HERMES_SESSION_EXPORT_DUPLICATE');
    const oversized = new HermesNativeHistorySource({
      runner: { run: async () => ({ output: 'x'.repeat(64 * 1024 * 1024 + 1), error: null }) },
    });
    await expect(oversized.listSessions(call)).rejects.toThrow('HERMES_HISTORY_OUTPUT_TOO_LARGE');
    await expect(malformed.read({ ...call, nativeSessionId: '--help' })).rejects.toThrow('HERMES_HISTORY_SESSION_INVALID');
    const aborted = new AbortController();
    aborted.abort();
    await expect(malformed.listSessions({ ...call, signal: aborted.signal })).rejects.toThrow('HERMES_HISTORY_CANCELLED');
  });
});
