import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { restoreBackupArchiveToFile, writeBackupArchive } from './backup-archive.js';

const io = vi.hoisted(() => ({
  failWrite: false,
  failRead: false,
  reads: 0,
  pendingRead: false,
  closedWhilePending: false,
  closed: 0,
  readStarted: null as (() => void) | null,
  releaseRead: null as (() => void) | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>) {
      const handle = await actual.open(...args);
      if (!io.failWrite && !io.failRead) return handle;
      const close = handle.close.bind(handle);
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        io.closedWhilePending ||= io.pendingRead;
        io.closed += 1;
        return close();
      });
      if (String(args[0]).endsWith('source.db')) {
        const read = handle.read.bind(handle);
        vi.spyOn(handle, 'read').mockImplementation(async (...readArgs) => {
          if (++io.reads === 2) {
            io.pendingRead = true;
            try {
              await new Promise<void>((resolve) => {
                io.releaseRead = resolve;
                io.readStarted?.();
              });
              if (io.failRead) throw new Error('injected next read failure');
              return await read(...readArgs);
            } finally {
              io.pendingRead = false;
            }
          }
          return read(...readArgs);
        });
      } else if (String(args[0]).endsWith('archive.sapbk')) {
        const write = handle.write.bind(handle);
        vi.spyOn(handle, 'write').mockImplementation(async (...writeArgs) => {
          if (io.failWrite && Buffer.isBuffer(writeArgs[0]) && writeArgs[0].length === 16 * 1024) throw new Error('injected ciphertext write failure');
          return write(...writeArgs);
        });
      }
      return handle;
    },
  };
});

const roots: string[] = [];
let pendingWrite: Promise<unknown> | undefined;
afterEach(async () => {
  io.releaseRead?.();
  await pendingWrite;
  pendingWrite = undefined;
  Object.assign(io, {
    failWrite: false,
    failRead: false,
    reads: 0,
    pendingRead: false,
    closedWhilePending: false,
    closed: 0,
    readStarted: null,
    releaseRead: null,
  });
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(bytes: Buffer) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-archive-io-'));
  roots.push(root);
  const input = {
    key: randomBytes(32),
    databasePath: join(root, 'source.db'),
    archivePath: join(root, 'archive.sapbk'),
    manifest: {
      schemaVersion: 1,
      createdAtMs: 1_760_000_000_000,
      installationId: 'synthetic-archive-io',
      inventory: { sources: 0, sourceRevisions: 0, cognitions: 0, pendingOwnerWork: 0, deletionTombstones: 0, dataUseGrants: 0 },
    },
  };
  writeFileSync(input.databasePath, bytes);
  return { input, restored: join(root, 'restored.db') };
}

it.each([16_383, 16_384, 16_385, 1_048_575, 1_048_576, 1_048_577])('roundtrips %i bytes across alternating segment and record boundaries', async (size) => {
  const bytes = randomBytes(size);
  const { input, restored } = fixture(bytes);
  await writeBackupArchive(input);
  await restoreBackupArchiveToFile({ key: input.key, archivePath: input.archivePath, databasePath: restored, maxSchemaVersion: 1 });
  expect(readFileSync(restored)).toEqual(bytes);
});

it.each([false, true])('retires the pending next read before closing after a failed write (read also fails: %s)', async (failRead) => {
  const { input } = fixture(randomBytes(64 * 1024));
  io.failWrite = true;
  io.failRead = failRead;
  const started = new Promise<void>((resolve) => {
    io.readStarted = resolve;
  });
  const result = writeBackupArchive(input).catch((error: unknown) => error);
  pendingWrite = result;
  await started;
  try {
    await setImmediate();
    expect(io.closed).toBe(0);
    expect(io.pendingRead).toBe(true);
  } finally {
    io.releaseRead?.();
  }
  const failure = await result;
  if (failRead) {
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.map((error: Error) => error.message)).toEqual([
      'injected ciphertext write failure',
      'injected next read failure',
    ]);
  } else {
    expect(failure).toMatchObject({ message: 'injected ciphertext write failure' });
  }
  expect(io.closedWhilePending).toBe(false);
  expect(io.pendingRead).toBe(false);
  expect(io.closed).toBe(2);
});
