import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { closeSync, fstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openRegularFileNoFollow, openRegularFileNoFollowSync } from './open-regular-file-no-follow.js';

const controlledClose = vi.hoisted(() => ({
  hold: false,
  calls: 0,
  onSchedule: undefined as (() => void) | undefined,
  pending: [] as Array<{ descriptor: number; release: (failure?: Error) => Promise<void> }>,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    close: (descriptor: number, callback: (error: NodeJS.ErrnoException | null) => void) => {
      if (!controlledClose.hold) return actual.close(descriptor, callback);
      controlledClose.calls += 1;
      controlledClose.pending.push({
        descriptor,
        release: (failure) =>
          new Promise<void>((resolve, reject) => {
            actual.close(descriptor, (error) => {
              callback(error ?? failure ?? null);
              if (error !== null) reject(error);
              else resolve();
            });
          }),
      });
      controlledClose.onSchedule?.();
    },
  };
});

async function releaseClose(failure?: Error): Promise<void> {
  const request = controlledClose.pending.shift();
  if (request === undefined) throw new Error('No held descriptor close to release');
  await request.release(failure);
}

const roots: string[] = [];

afterEach(async () => {
  while (controlledClose.pending.length > 0) await releaseClose();
  controlledClose.hold = false;
  controlledClose.calls = 0;
  controlledClose.onSchedule = undefined;
  productionResourceCleanupPolicy.run(
    'file fixture cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

describe('native regular-file no-follow owner', () => {
  function asynchronousHandle() {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sapilume-no-follow-close-')));
    roots.push(root);
    const path = join(root, 'entry.txt');
    writeFileSync(path, 'exact');
    controlledClose.hold = true;
    return openRegularFileNoFollow(path);
  }

  it('keeps every close caller pending until the actual descriptor closes', async () => {
    const handle = asynchronousHandle();
    const first = handle.close();
    const second = handle.close();
    let settled = 0;
    for (const closing of [first, second]) {
      void closing.then(
        () => {
          settled += 1;
        },
        () => {
          settled += 1;
        },
      );
    }
    await Promise.resolve();
    expect(controlledClose.calls).toBe(1);
    const descriptor = controlledClose.pending[0]!.descriptor;
    expect(fstatSync(descriptor).isFile()).toBe(true);
    expect(settled).toBe(0);
    await expect(handle.stat()).rejects.toThrow('NO_FOLLOW_REGULAR_FILE_CLOSED');
    await expect(handle.statBigInt()).rejects.toThrow('NO_FOLLOW_REGULAR_FILE_CLOSED');
    await expect(handle.read(Buffer.alloc(1), 0, 1, 0)).rejects.toThrow('NO_FOLLOW_REGULAR_FILE_CLOSED');
    await releaseClose();
    await Promise.all([first, second]);
    expect(settled).toBe(2);
    await handle.close();
    expect(controlledClose.calls).toBe(1);
    expect(() => fstatSync(descriptor)).toThrow(expect.objectContaining({ code: 'EBADF' }));
  });

  it('preserves the physical close failure for concurrent and later callers without retrying the fd', async () => {
    const handle = asynchronousHandle();
    const first = handle.close();
    const second = handle.close();
    const results = Promise.allSettled([first, second]);
    const descriptor = controlledClose.pending[0]!.descriptor;
    const failure = new Error('synthetic descriptor close failure');
    await releaseClose(failure);
    expect(await results).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'rejected', reason: failure },
    ]);
    await expect(handle.close()).rejects.toBe(failure);
    await expect(handle.statBigInt()).rejects.toThrow('NO_FOLLOW_REGULAR_FILE_CLOSED');
    expect(controlledClose.calls).toBe(1);
    expect(() => fstatSync(descriptor)).toThrow(expect.objectContaining({ code: 'EBADF' }));
  });

  it('closes admission before the native close call can synchronously reenter the handle', async () => {
    const handle = asynchronousHandle();
    let attemptedStat: Promise<unknown> | undefined;
    controlledClose.onSchedule = () => {
      attemptedStat = handle.statBigInt();
    };
    const closing = handle.close();
    await expect(attemptedStat).rejects.toThrow('NO_FOLLOW_REGULAR_FILE_CLOSED');
    await releaseClose();
    await closing;
    expect(controlledClose.calls).toBe(1);
  });

  it('opens the observed regular file through a native descriptor', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-no-follow-'));
    roots.push(root);
    const path = join(root, 'entry.txt');
    writeFileSync(path, 'exact');
    const descriptor = openRegularFileNoFollowSync(path);
    try {
      expect(readFileSync(descriptor, 'utf8')).toBe('exact');
    } finally {
      closeSync(descriptor);
    }
  });

  it('rejects a symbolic-link terminal before native open', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-no-follow-'));
    roots.push(root);
    const target = join(root, 'target.txt');
    const link = join(root, 'link.txt');
    writeFileSync(target, 'do not expose');
    symlinkSync(target, link);
    expect(() => openRegularFileNoFollowSync(link)).toThrow('NO_FOLLOW_REGULAR_FILE_INVALID');
  });
});
