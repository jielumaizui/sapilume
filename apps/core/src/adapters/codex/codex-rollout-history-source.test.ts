import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const directorySwap = vi.hoisted(() => ({
  entryPath: null as string | null,
  originalDirectory: null as string | null,
  replacementDirectory: null as string | null,
  replacementSessionId: null as string | null,
  swapped: false,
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
      return actual.lstat(path, ...(args as []));
    }),
  };
});

import { CodexRolloutHistorySource } from './codex-rollout-history-source.js';

const directories: string[] = [];
afterEach(() => {
  directorySwap.entryPath = null;
  directorySwap.originalDirectory = null;
  directorySwap.replacementDirectory = null;
  directorySwap.replacementSessionId = null;
  directorySwap.swapped = false;
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('CodexRolloutHistorySource', () => {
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
      { timestamp: '2026-08-16T00:00:01.000Z', type: 'turn_context', payload: { turn_id: 'turn-1' } },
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

  it('rejects a rollout root replaced while its enumerated entries are being pinned', async () => {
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

    await expect(
      new CodexRolloutHistorySource(home).listSessions({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      }),
    ).rejects.toThrow('CODEX_ROLLOUT_DIRECTORY_CHANGED');
    expect(directorySwap.swapped).toBe(true);
  });
});
