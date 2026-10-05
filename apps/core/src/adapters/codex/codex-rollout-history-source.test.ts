import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { conversationHistoryHarness } from '../../test-support/conversation-history-fixture.js';

const directorySwap = vi.hoisted(() => ({
  entryPath: null as string | null,
  originalDirectory: null as string | null,
  replacementDirectory: null as string | null,
  replacementSessionId: null as string | null,
  swapped: false,
  roundedIdentityCollision: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: vi.fn(async (path: Parameters<typeof actual.lstat>[0], ...args: unknown[]) => {
      if (
        typeof path === 'string' &&
        path === directorySwap.entryPath &&
        directorySwap.originalDirectory !== null &&
        directorySwap.replacementDirectory !== null &&
        directorySwap.replacementSessionId !== null &&
        !directorySwap.swapped
      ) {
        directorySwap.swapped = true;
        renameSync(directorySwap.originalDirectory, directorySwap.replacementDirectory);
        mkdirSync(directorySwap.originalDirectory);
        writeFileSync(
          path,
          `${JSON.stringify({
            type: 'session_meta',
            payload: { id: directorySwap.replacementSessionId },
          })}\n`,
        );
      }
      const stat = await actual.lstat(path, ...(args as []));
      if (directorySwap.roundedIdentityCollision && path === directorySwap.originalDirectory) {
        const ino = (1n << 60n) + (directorySwap.swapped ? 1n : 0n);
        const bigint = (args[0] as { bigint?: boolean } | undefined)?.bigint === true;
        Object.assign(stat, {
          ino: bigint ? ino : Number(ino),
          size: bigint ? 0n : 0,
          mtimeMs: bigint ? 0n : 0,
          ...(bigint ? { mtimeNs: 0n } : {}),
        });
      }
      return stat;
    }),
  };
});

import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { CodexConversationHistoryReader } from './codex-conversation-history-reader.js';
import { CodexRolloutHistorySource } from './codex-rollout-history-source.js';

const directories: string[] = [];
afterEach(() => {
  directorySwap.entryPath = null;
  directorySwap.originalDirectory = null;
  directorySwap.replacementDirectory = null;
  directorySwap.replacementSessionId = null;
  directorySwap.swapped = false;
  directorySwap.roundedIdentityCollision = false;
  productionResourceCleanupPolicy.run(
    'Codex rollout fixture cleanup failed',
    directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  );
});

describe('CodexRolloutHistorySource', () => {
  it.each([
    { type: 'message', role: 'user', content: 'invalid' },
    { type: 'message', role: 'user', content: [{ type: 'input_text' }] },
    { type: 'message', role: 'assistant', content: null },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 42 }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text' }] },
  ])('rejects malformed known rollout messages despite adjacent valid text: %j', async (malformed) => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-codex-rollout-malformed-'));
    directories.push(home);
    const sessions = join(home, 'sessions');
    mkdirSync(sessions);
    const records = [
      { type: 'session_meta', payload: { id: 'session-1' } },
      { type: 'turn_context', payload: { turn_id: 'turn-1' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'valid prompt' }] } },
      { type: 'response_item', payload: malformed },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'valid answer' }] } },
    ];
    writeFileSync(join(sessions, 'session.jsonl'), records.map((record) => JSON.stringify(record)).join('\n'));
    const source = new CodexRolloutHistorySource(home);
    const input = {
      nativeSessionId: 'session-1',
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5_000,
    };
    await expect(source.read(input)).rejects.toThrow('CODEX_ROLLOUT_SCHEMA_INVALID');
    const reader = new CodexConversationHistoryReader(source);
    await expect(
      reader.describeRanges({
        ...input,
        cursor: null,
        maxRanges: 10,
        maxBytes: 4_096,
      }),
    ).rejects.toThrow('CODEX_ROLLOUT_SCHEMA_INVALID');
    await expect(
      reader.readRangeEvents({
        ...input,
        nativeRangeKey: 'turn:turn-1',
        cursor: null,
        maxEvents: 10,
        maxBytes: 4_096,
      }),
    ).rejects.toThrow('CODEX_ROLLOUT_SCHEMA_INVALID');
    const { database, history, readers } = conversationHistoryHarness();
    readers.set(`${reader.readerId}@${reader.readerVersion}`, reader);
    const stream = history.registerHistoryStream({
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      surfaceId: 'tui',
      nativeSessionId: 'session-1',
      readerId: reader.readerId,
      readerVersion: reader.readerVersion,
    });
    await expect(history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: false })).rejects.toThrow('CODEX_ROLLOUT_SCHEMA_INVALID');
    expect(history.listHistoryRanges(stream.historyStreamId)).toEqual([]);
    expect(history.historyStream(stream.historyStreamId)).toEqual(stream);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_sources')?.count).toBe(0);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM se_content_objects')?.count).toBe(0);
  });

  it('enumerates session identity from official rollout content, including archives', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-codex-rollout-list-'));
    directories.push(home);
    const active = join(home, 'sessions');
    const archived = join(home, 'archived_sessions');
    mkdirSync(active, { recursive: true });
    mkdirSync(archived, { recursive: true });
    writeFileSync(join(active, 'opaque-a.jsonl'), `${JSON.stringify({ type: 'session_meta', payload: { id: 'session-active' } })}\n`);
    writeFileSync(join(archived, 'opaque-b.jsonl'), `${JSON.stringify({ type: 'session_meta', payload: { id: 'session-archived' } })}\n`);

    const sessions = await new CodexRolloutHistorySource(home).listSessions({
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5_000,
    });
    expect(
      sessions.map(({ nativeSessionId, archived: isArchived }) => ({
        nativeSessionId,
        archived: isArchived,
      })),
    ).toEqual(
      expect.arrayContaining([
        { nativeSessionId: 'session-active', archived: false },
        { nativeSessionId: 'session-archived', archived: true },
      ]),
    );
  });

  it('reads the pinned explicit turn identity and original text from one isolated rollout', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-codex-rollout-'));
    directories.push(home);
    const sessionDirectory = join(home, 'sessions', '2026', '08', '16');
    mkdirSync(sessionDirectory, { recursive: true });
    const records = [
      { timestamp: '2026-08-16T00:00:00.000Z', type: 'session_meta', payload: { id: 'session-1' } },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/isolated</cwd>\n</environment_context>' }],
        },
      },
      { timestamp: '2026-08-16T00:00:01.000Z', type: 'turn_context', payload: { turn_id: 'turn-1' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'isolated_tool' } },
      { type: 'response_item', payload: { type: 'message', role: 'developer', content: [] } },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'exact user' }] },
      },
      {
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'exact assistant' }] },
      },
    ];
    writeFileSync(join(sessionDirectory, 'rollout-session-1.jsonl'), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
    const source = new CodexRolloutHistorySource(home);
    await expect(
      source.read({
        nativeSessionId: 'session-1',
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      }),
    ).resolves.toEqual({
      nativeSessionId: 'session-1',
      source: 'ROLLOUT_JSONL',
      turns: [
        {
          turnId: 'turn-1',
          occurredAtMs: Date.parse('2026-08-16T00:00:01.000Z'),
          userText: 'exact user',
          assistantText: 'exact assistant',
          missingReason: null,
        },
      ],
    });
  });

  it('rejects a rollout without explicit native turn identity', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-codex-rollout-'));
    directories.push(home);
    const sessionDirectory = join(home, 'sessions');
    mkdirSync(sessionDirectory, { recursive: true });
    writeFileSync(
      join(sessionDirectory, 'rollout-session-1.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'session-1' } }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'no turn id' }] },
        }),
      ].join('\n'),
    );
    const source = new CodexRolloutHistorySource(home);
    await expect(
      source.read({
        nativeSessionId: 'session-1',
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      }),
    ).rejects.toThrow('CODEX_ROLLOUT_TURN_ID_MISSING');
  });

  it('reads the official archived-session root and marks overwritten message ranges partial', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-codex-rollout-'));
    directories.push(home);
    const archive = join(home, 'archived_sessions');
    mkdirSync(archive, { recursive: true });
    writeFileSync(
      join(archive, 'rollout-session-2.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'session-2' } }),
        JSON.stringify({ type: 'turn_context', payload: { turn_id: 'turn-2' } }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'prompt' }] },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'draft' }] },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'final' }] },
        }),
      ].join('\n'),
    );

    const source = new CodexRolloutHistorySource(home);
    await expect(
      source.read({
        nativeSessionId: 'session-2',
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      }),
    ).resolves.toMatchObject({
      source: 'ROLLOUT_JSONL',
      turns: [
        {
          turnId: 'turn-2',
          assistantText: 'final',
          missingReason: 'MULTIPLE_ASSISTANT_MESSAGES_OMITTED',
        },
      ],
    });
  });

  it('reports an absent official history root without a filesystem exception leak', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-codex-rollout-'));
    directories.push(home);
    const source = new CodexRolloutHistorySource(home);
    await expect(
      source.read({
        nativeSessionId: 'session-1',
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      }),
    ).rejects.toThrow('CODEX_ROLLOUT_NOT_FOUND');
  });

  it('propagates cancellation before reading another bounded directory entry', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sapilume-codex-rollout-cancel-'));
    directories.push(home);
    mkdirSync(join(home, 'sessions'));
    const controller = new AbortController();
    controller.abort();

    await expect(
      new CodexRolloutHistorySource(home).listSessions({
        signal: controller.signal,
        deadlineAtMs: Date.now() + 5_000,
      }),
    ).rejects.toThrow('CODEX_HISTORY_CANCELLED');
  });

  it.each([false, true])(
    'rejects a rollout root replaced while its enumerated entries are being pinned (rounded identity collision: %s)',
    async (collision) => {
      const home = mkdtempSync(join(tmpdir(), 'sapilume-codex-rollout-swap-'));
      directories.push(home);
      const sessions = join(home, 'sessions');
      const original = join(home, 'sessions-original');
      const file = join(sessions, 'rollout-session.jsonl');
      mkdirSync(sessions, { recursive: true });
      writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload: { id: 'session-original' } })}\n`);
      directorySwap.entryPath = file;
      directorySwap.originalDirectory = sessions;
      directorySwap.replacementDirectory = original;
      directorySwap.replacementSessionId = 'session-replacement';
      directorySwap.roundedIdentityCollision = collision;
      if (collision) expect(Number(1n << 60n)).toBe(Number((1n << 60n) + 1n));

      await expect(
        new CodexRolloutHistorySource(home).listSessions({
          signal: new AbortController().signal,
          deadlineAtMs: Date.now() + 5_000,
        }),
      ).rejects.toThrow('CODEX_ROLLOUT_DIRECTORY_CHANGED');
      expect(directorySwap.swapped).toBe(true);
    },
  );
});
