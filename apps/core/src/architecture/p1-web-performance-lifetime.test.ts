import { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type IsolatedCore, IsolatedCoreScope } from '../../performance/read-model-performance-runtime.js';

const roots: string[] = [];
function directory(): string {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-web-lifetime-'));
  roots.push(root);
  return root;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function fakeCore(dataDir: string, close: () => Promise<void>): IsolatedCore {
  return {
    child: new ChildProcess(),
    dataDir,
    origin: 'http://127.0.0.1',
    sessionToken: 'synthetic',
    csrfToken: 'synthetic',
    startedAtMs: 0,
    bindMs: 0,
    startLagMeasurement: async () => undefined,
    readLagP99Ms: async () => 0,
    readResidentBytes: async () => 0,
    close,
  };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Web performance Core lifetime', () => {
  it('does not retire the fixture directory while an active Core is still closing', async () => {
    const root = directory();
    const closed = deferred<void>();
    const scope = new IsolatedCoreScope(async () => fakeCore(root, () => closed.promise));
    await scope.start(root);
    let retired = false;
    const teardown = scope.drain().then(() => {
      rmSync(root, { recursive: true });
      retired = true;
    });
    await nextTurn();
    expect(retired).toBe(false);
    expect(existsSync(root)).toBe(true);
    closed.resolve();
    await teardown;
    expect(retired).toBe(true);
    expect(existsSync(root)).toBe(false);
  });

  it('waits for an in-flight startup and stops its caller from starting browser work after teardown', async () => {
    const root = directory();
    const started = deferred<IsolatedCore>();
    const closed = deferred<void>();
    const start = vi.fn(() => started.promise);
    const scope = new IsolatedCoreScope(start);
    const consumer = scope.start(root).catch((error: unknown) => error);
    let retired = false;
    const teardown = scope.drain().then(() => {
      rmSync(root, { recursive: true });
      retired = true;
    });
    await nextTurn();
    expect(retired).toBe(false);
    started.resolve(fakeCore(root, () => closed.promise));
    await nextTurn();
    expect(retired).toBe(false);
    expect(existsSync(root)).toBe(true);
    closed.resolve();
    await teardown;
    expect(await consumer).toEqual(new Error('isolated Core scope closed during startup'));
    await expect(scope.start(root)).rejects.toThrow('scope is closing');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('keeps the directory and all shutdown failures when multiple Core stops fail', async () => {
    const root = directory();
    const first = new Error('first Core could not close');
    const second = new Error('second Core could not close');
    const failures = [first, second];
    const scope = new IsolatedCoreScope(async () => {
      const failure = failures.shift();
      return fakeCore(root, async () => {
        throw failure;
      });
    });
    await scope.start(root);
    await scope.start(root);
    const outcome = await scope.drain().then(
      () => {
        rmSync(root, { recursive: true });
      },
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(AggregateError);
    expect((outcome as AggregateError).errors).toEqual([first, second]);
    expect(existsSync(root)).toBe(true);
  });

  it('retains a failed startup so later teardown cannot erase its recovery evidence', async () => {
    const root = directory();
    const failure = new Error('startup and child cleanup failed');
    const scope = new IsolatedCoreScope(async () => {
      throw failure;
    });
    await expect(scope.start(root)).rejects.toBe(failure);
    await expect(scope.drain().then(() => rmSync(root, { recursive: true }))).rejects.toBe(failure);
    expect(existsSync(root)).toBe(true);
  });

  it('releases successful samples before the final drain without closing them again', async () => {
    const root = directory();
    const close = vi.fn(async () => undefined);
    const scope = new IsolatedCoreScope(async () => fakeCore(root, close));
    const core = await scope.start(root);
    await scope.close(core);
    await scope.drain();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('waits for the actual isolated Core process before allowing directory retirement', async () => {
    const root = directory();
    const scope = new IsolatedCoreScope();
    roots.splice(roots.indexOf(root), 1);
    try {
      const core = await scope.start(root);
      expect(core.child.exitCode).toBeNull();
      await scope.drain();
      expect(core.child.exitCode).toBe(0);
      expect(existsSync(root)).toBe(true);
    } finally {
      await scope.drain();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
