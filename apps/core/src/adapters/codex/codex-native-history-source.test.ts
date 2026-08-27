import { describe, expect, it } from 'vitest';
import {
  CodexNativeHistorySource,
  CodexRolloutUnavailable,
  CodexThreadReadUnavailable,
  type CodexRolloutSource,
  type CodexThreadReadClient,
} from './codex-native-history-source.js';

const input = {
  nativeSessionId: '019f-session',
  signal: new AbortController().signal,
  deadlineAtMs: Date.now() + 10_000,
};

function rollout(): CodexRolloutSource {
  return {
    listSessions: async () => [],
    read: async ({ nativeSessionId }) => ({
      nativeSessionId,
      source: 'ROLLOUT_JSONL',
      turns: [],
    }),
  };
}

function threadClient(read: CodexThreadReadClient['read'], list: CodexThreadReadClient['list'] = async () => []): CodexThreadReadClient {
  return { read, list };
}

describe('CodexNativeHistorySource', () => {
  it('unions app-server state rows with official rollout roots and prefers app metadata', async () => {
    const rolloutSource = rollout();
    rolloutSource.listSessions = async () => [
      { nativeSessionId: 'rollout-only', archived: false, updatedAtMs: 30_000 },
      { nativeSessionId: 'active', archived: true, updatedAtMs: 5_000 },
    ];
    const source = new CodexNativeHistorySource(
      threadClient(
        async () => {
          throw new Error('turns must not be read while listing');
        },
        async () => [
          {
            archived: false,
            page: { data: [{ id: 'active', updatedAt: 20 }], nextCursor: null },
          },
          {
            archived: true,
            page: { data: [{ id: 'archived', updatedAt: 10 }], nextCursor: null },
          },
        ],
      ),
      rolloutSource,
    );
    await expect(
      source.listSessions({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 10_000,
      }),
    ).resolves.toEqual([
      { nativeSessionId: 'rollout-only', archived: false, updatedAtMs: 30_000 },
      { nativeSessionId: 'active', archived: false, updatedAtMs: 20_000 },
      { nativeSessionId: 'archived', archived: true, updatedAtMs: 10_000 },
    ]);
  });

  it('uses rollout enumeration when app-server listing is explicitly unavailable', async () => {
    const fallback = rollout();
    fallback.listSessions = async () => [
      {
        nativeSessionId: 'rollout-session',
        archived: false,
        updatedAtMs: 1,
      },
    ];
    const source = new CodexNativeHistorySource(
      threadClient(
        async () => {
          throw new Error('not called');
        },
        async () => {
          throw new CodexThreadReadUnavailable('method unavailable');
        },
      ),
      fallback,
    );
    await expect(
      source.listSessions({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 10_000,
      }),
    ).resolves.toEqual([
      {
        nativeSessionId: 'rollout-session',
        archived: false,
        updatedAtMs: 1,
      },
    ]);
  });

  it('keeps a valid app-server list when no official rollout root exists', async () => {
    const fallback = rollout();
    fallback.listSessions = async () => {
      throw new CodexRolloutUnavailable('CODEX_ROLLOUT_NOT_FOUND');
    };
    const source = new CodexNativeHistorySource(
      threadClient(
        async () => {
          throw new Error('not called');
        },
        async () => [
          {
            archived: false,
            page: { data: [{ id: 'state-only', updatedAt: 1 }], nextCursor: null },
          },
        ],
      ),
      fallback,
    );
    await expect(
      source.listSessions({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 10_000,
      }),
    ).resolves.toEqual([
      {
        nativeSessionId: 'state-only',
        archived: false,
        updatedAtMs: 1_000,
      },
    ]);
  });

  it('prefers pinned thread/read and preserves exact normal-turn text', async () => {
    const thread = threadClient(async () => ({
      thread: {
        id: '019f-session',
        sessionId: '019f-session',
        cliVersion: '0.147.0',
        turns: [
          {
            id: 'turn-1',
            startedAt: 10,
            status: 'completed',
            itemsView: 'full',
            items: [
              { id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: 'exact prompt' }] },
              { id: 'agent-1', type: 'agentMessage', phase: 'final_answer', text: 'exact answer' },
            ],
          },
        ],
      },
    }));
    const fallback = rollout();
    let fallbackCalls = 0;
    fallback.read = async (call) => {
      fallbackCalls += 1;
      return { nativeSessionId: call.nativeSessionId, source: 'ROLLOUT_JSONL', turns: [] };
    };
    const source = new CodexNativeHistorySource(thread, fallback);

    await expect(source.read(input)).resolves.toEqual({
      nativeSessionId: '019f-session',
      source: 'THREAD_READ',
      turns: [
        {
          turnId: 'turn-1',
          occurredAtMs: 10_000,
          userText: 'exact prompt',
          assistantText: 'exact answer',
          missingReason: null,
        },
      ],
    });
    expect(fallbackCalls).toBe(0);
  });

  it('accepts the exact Windows 0.146.0 thread schema only through the injected platform policy', async () => {
    const thread = threadClient(async () => ({
      thread: {
        id: '019f-session',
        sessionId: '019f-session',
        cliVersion: '0.146.0',
        turns: [],
      },
    }));
    const windows = new CodexNativeHistorySource(thread, rollout(), '0.146.0');
    const baseline = new CodexNativeHistorySource(thread, rollout());

    await expect(windows.read(input)).resolves.toEqual({ nativeSessionId: '019f-session', source: 'THREAD_READ', turns: [] });
    await expect(baseline.read(input)).resolves.toMatchObject({ nativeSessionId: '019f-session', source: 'ROLLOUT_JSONL' });
  });

  it('falls back only when thread/read is unavailable, never when its payload is malformed', async () => {
    const fallback = rollout();
    const unavailable = new CodexNativeHistorySource(
      threadClient(async () => {
        throw new CodexThreadReadUnavailable('method unavailable');
      }),
      fallback,
    );
    await expect(unavailable.read(input)).resolves.toMatchObject({ source: 'ROLLOUT_JSONL' });

    const malformed = new CodexNativeHistorySource(
      threadClient(async () => ({ thread: { id: 'wrong-session', cliVersion: '0.147.0', turns: [] } })),
      fallback,
    );
    await expect(malformed.read(input)).rejects.toThrow('CODEX_THREAD_READ_INVALID');
  });

  it('marks unsupported user content partial instead of laundering fidelity', async () => {
    const source = new CodexNativeHistorySource(
      threadClient(async () => ({
        thread: {
          id: '019f-session',
          sessionId: '019f-session',
          cliVersion: '0.147.0',
          turns: [
            {
              id: 'turn-1',
              startedAt: null,
              status: 'completed',
              itemsView: 'full',
              items: [
                {
                  id: 'user-1',
                  type: 'userMessage',
                  content: [
                    { type: 'text', text: 'visible text' },
                    { type: 'localImage', path: '/not-read/image.png' },
                  ],
                },
              ],
            },
          ],
        },
      })),
      rollout(),
    );
    await expect(source.read(input)).resolves.toMatchObject({
      turns: [{ userText: 'visible text', missingReason: 'NON_TEXT_USER_INPUT_OMITTED' }],
    });
  });

  it('rejects a foreign session alias and duplicate native turn identities', async () => {
    const foreignSession = new CodexNativeHistorySource(
      threadClient(async () => ({
        thread: {
          id: '019f-session',
          sessionId: 'different-session',
          cliVersion: '0.147.0',
          turns: [],
        },
      })),
      rollout(),
    );
    await expect(foreignSession.read(input)).rejects.toThrow('CODEX_THREAD_READ_INVALID');

    const duplicateTurns = new CodexNativeHistorySource(
      threadClient(async () => ({
        thread: {
          id: '019f-session',
          sessionId: '019f-session',
          cliVersion: '0.147.0',
          turns: [
            { id: 'turn-1', itemsView: 'full', items: [] },
            { id: 'turn-1', itemsView: 'full', items: [] },
          ],
        },
      })),
      rollout(),
    );
    await expect(duplicateTurns.read(input)).rejects.toThrow('CODEX_THREAD_READ_INVALID');
  });
});
