import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const processMocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), spawn: processMocks.spawn }));

import { CodexAppServerClient } from './codex-app-server-client.js';

const home = join(tmpdir(), 'synthetic-codex-config-no-files');
const file = join(home, 'config.toml');
const original = {
  source_type: 'local' as const,
  source: `${home}/../source-alias`,
  last_updated: 'original-time',
};
type Message = { id?: number; method: string; params?: Record<string, unknown> };

function fixture(
  settlement: 'baseline-posix' | 'bounded-windows',
  options: {
    current?: unknown;
    after?: unknown;
    read?: (count: number, normal: unknown) => unknown;
    writeError?: string;
    status?: string;
    holdRead?: boolean;
  } = {},
) {
  const child = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const stdin = new EventEmitter();
  const writes: Message[] = [];
  let current: unknown = options.current ?? null;
  let reads = 0;
  let closed = false;
  const reply = (id: number | undefined, result: unknown) => stdout.emit('data', Buffer.from(`${JSON.stringify({ id, result })}\n`));
  Object.assign(stdin, {
    write: (text: string, _encoding: string, callback?: (error: Error | null) => void) => {
      const message = JSON.parse(text) as Message;
      writes.push(message);
      callback?.(null);
      if (message.method === 'initialize') reply(message.id, {});
      if (message.method === 'config/read' && !options.holdRead) {
        reads += 1;
        const normal = {
          config: { marketplaces: { 'sapilume-local': { source: 'effective-overridden-value' } } },
          layers: [
            {
              name: { type: 'user', file, profile: null },
              version: `revision-${reads}`,
              disabledReason: null,
              config: { unrelated: 'synthetic-private-field', ...(current === null ? {} : { marketplaces: { 'sapilume-local': current } }) },
            },
          ],
        };
        reply(message.id, options.read?.(reads, normal) ?? normal);
      }
      if (message.method === 'config/value/write') {
        if (options.writeError !== undefined)
          stdout.emit('data', Buffer.from(`${JSON.stringify({ id: message.id, error: { code: -32000, message: options.writeError } })}\n`));
        else {
          current = Object.hasOwn(options, 'after') ? options.after : message.params?.['value'];
          reply(message.id, { status: options.status ?? 'ok', version: 'revision-2', filePath: file });
        }
      }
      return true;
    },
    end: () =>
      queueMicrotask(() => {
        closed = true;
        stdout.emit('end');
        child.emit('close', 0, null);
      }),
  });
  Object.assign(child, { stdout, stderr, stdin, pid: 44_044, exitCode: null, signalCode: null });
  processMocks.spawn.mockReturnValueOnce(child);
  const terminate = vi.fn(async (_child: unknown, completion: Promise<void>) => {
    (stdin as EventEmitter & { end(): void }).end();
    await completion;
  });
  const client = new CodexAppServerClient({
    codexHome: home,
    executable: 'synthetic-only',
    processLifecycle: { detached: false, sessionSettlement: settlement, terminate },
  });
  return { client, writes, terminate, closed: () => closed, stdout };
}

afterEach(() => {
  processMocks.spawn.mockReset();
  vi.restoreAllMocks();
});
const boundary = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 5_000 });

describe.each(['baseline-posix', 'bounded-windows'] as const)('fixed marketplace restoration using actual client, %s transport', (settlement) => {
  it.each(['ok', 'okOverridden'])('restores all authored fields through one versioned replace and confirms %s by user-layer readback', async (status) => {
    const test = fixture(settlement, { status });
    await test.client.restoreMarketplaceConfiguration({ ...boundary(), value: original });
    expect(test.writes.filter((message) => message.method.startsWith('config/')).map(({ method }) => method)).toEqual([
      'config/read',
      'config/value/write',
      'config/read',
    ]);
    expect(test.writes.find((message) => message.method === 'config/value/write')?.params).toEqual({
      keyPath: 'marketplaces."sapilume-local"',
      value: original,
      mergeStrategy: 'replace',
      filePath: file,
      expectedVersion: 'revision-1',
    });
    expect(test.closed()).toBe(true);
    expect(test.stdout.listenerCount('data')).toBe(0);
  });

  it('preserves authored absence of optional fields and treats the exact before as idempotent', async () => {
    const value = { source: original.source };
    const test = fixture(settlement, { current: value });
    await test.client.restoreMarketplaceConfiguration({ ...boundary(), value });
    expect(test.writes.filter((message) => message.method === 'config/value/write')).toHaveLength(0);
    expect(test.closed()).toBe(true);
  });

  it.each([{}, { ...original, last_updated: 'foreign-time' }, { ...original, sparse_paths: ['foreign'] }])(
    'rejects a foreign current table without writing',
    async (current) => {
      const test = fixture(settlement, { current });
      await expect(test.client.restoreMarketplaceConfiguration({ ...boundary(), value: original })).rejects.toThrow('CONFIGURATION_CONFLICT');
      expect(test.writes.filter((message) => message.method === 'config/value/write')).toHaveLength(0);
      expect(test.closed()).toBe(true);
    },
  );

  it.each(['ConfigVersionConflict', 'ConfigRequirementReadonly'])('propagates %s without retry or unversioned fallback', async (writeError) => {
    const test = fixture(settlement, { writeError });
    await expect(test.client.restoreMarketplaceConfiguration({ ...boundary(), value: original })).rejects.toThrow(writeError);
    expect(test.writes.filter((message) => message.method === 'config/value/write')).toHaveLength(1);
    expect(test.closed()).toBe(true);
  });

  it.each(['ok', 'okOverridden'])('rejects %s when the actual user table differs after writing', async (status) => {
    const test = fixture(settlement, { status, after: { ...original, last_revision: 'foreign' } });
    await expect(test.client.restoreMarketplaceConfiguration({ ...boundary(), value: original })).rejects.toThrow('NOT_RESTORED');
    expect(test.closed()).toBe(true);
  });

  it.each([
    null,
    [],
    [{ name: { type: 'user', file: join(home, 'foreign.toml') }, version: 'v', config: {} }],
    [{ name: { type: 'user', file, profile: 'another-profile' }, version: 'v', config: {} }],
  ])('rejects missing, foreign or selected-profile layers before writing', async (layers) => {
    const test = fixture(settlement, { read: () => ({ layers }) });
    await expect(test.client.restoreMarketplaceConfiguration({ ...boundary(), value: original })).rejects.toThrow();
    expect(test.writes.filter((message) => message.method === 'config/value/write')).toHaveLength(0);
    expect(test.closed()).toBe(true);
  });

  it.each(['last_revision', 'ref', 'sparse_paths', 'publisher_note'])('rejects unsupported before field %s without opening an app-server', async (field) => {
    const test = fixture(settlement);
    const value = { ...original, [field]: field === 'sparse_paths' ? ['foreign'] : 'foreign' };
    await expect(test.client.restoreMarketplaceConfiguration({ ...boundary(), value })).rejects.toThrow();
    expect(processMocks.spawn).not.toHaveBeenCalled();
    expect(test.writes).toEqual([]);
  });

  it('does not issue a mutation when processing the read response crosses the original deadline', async () => {
    const now = Date.now();
    const test = fixture(settlement, {
      read: (_count, normal) => {
        vi.spyOn(Date, 'now').mockReturnValue(now + 6_000);
        return normal;
      },
    });
    await expect(
      test.client.restoreMarketplaceConfiguration({ value: original, signal: new AbortController().signal, deadlineAtMs: now + 5_000 }),
    ).rejects.toThrow('DEADLINE');
    expect(test.writes.filter((message) => message.method === 'config/value/write')).toHaveLength(0);
    expect(test.closed()).toBe(true);
  });

  it('retires the owned transport when configuration read is cancelled', async () => {
    const test = fixture(settlement, { holdRead: true });
    const controller = new AbortController();
    const pending = test.client.restoreMarketplaceConfiguration({ value: original, signal: controller.signal, deadlineAtMs: Date.now() + 5_000 });
    await vi.waitFor(() => expect(test.writes.some((message) => message.method === 'config/read')).toBe(true));
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(test.closed()).toBe(true);
    expect(test.writes.filter((message) => message.method === 'config/value/write')).toHaveLength(0);
  });
});
