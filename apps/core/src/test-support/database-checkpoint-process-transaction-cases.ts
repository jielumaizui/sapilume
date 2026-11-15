import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { checkpointDatabaseFile, type DatabaseCheckpointResult, parseDatabaseCheckpointResult } from '../adapters/sqlite/database-checkpoint-process.js';
import { DatabaseChildUnreapedError } from '../adapters/sqlite/database-child-process-supervisor.js';
import { WindowsSqliteDatabase } from '../adapters/sqlite/windows-sqlite-database.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';

const fixtureDirectories = new Set<string>();
const fixtureDatabases = new Set<{ close(): void; readonly open?: boolean; readonly isOpen?: boolean }>();
afterEach(() => {
  const databases = [...fixtureDatabases].reverse();
  fixtureDatabases.clear();
  const directories = [...fixtureDirectories];
  fixtureDirectories.clear();
  productionResourceCleanupPolicy.run('checkpoint setup fixture cleanup failed', [
    ...databases.map((database) => () => {
      if (database.open ?? database.isOpen) database.close();
    }),
    ...directories.map((directory) => () => removeTestDirectory(directory)),
  ]);
});

function removeTestDirectory(directory: string): void {
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fixtureDirectories.delete(directory);
}

function checkpointMessage(busy: number, log: number, checkpointed: number): Record<string, unknown> {
  return { type: 'complete', busy, log, checkpointed, journalMode: 'wal', synchronous: 2 };
}

function checkpointResult(busy = 0, log = 0, checkpointed = 0): DatabaseCheckpointResult {
  return parseDatabaseCheckpointResult(checkpointMessage(busy, log, checkpointed));
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void; readonly reject: (error: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = vi.fn(resolvePromise);
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function expectCheckpointBurstFailure(operation: Promise<void>, expectedFailures: readonly unknown[]): Promise<void> {
  let failure: unknown;
  try {
    await operation;
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).message).toContain('SQLITE_CHECKPOINT_BURST_EXHAUSTED:');
  expect((failure as AggregateError).errors).toEqual(expectedFailures);
}

it.runIf(process.platform === 'win32' || process.platform === 'darwin').each(['complete', 'cancel'] as const)(
  'lets a directory writer %s an active checkpoint wait without losing the child or late writes',
  async (mode) => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-directory-checkpoint-wait-'));
    fixtureDirectories.add(directory);
    const path = join(directory, 'writer.db');
    const driver = new Database(toNamespacedPath(path));
    fixtureDatabases.add(driver);
    const started = deferred<void>();
    const release = deferred<void>();
    let passiveCalls = 0;
    const checkpoint = vi.fn(async (source: string, timeout: number, kind: 'PASSIVE' | 'TRUNCATE') => {
      const result = await checkpointDatabaseFile(source, timeout, kind);
      if (kind === 'PASSIVE' && ++passiveCalls === 1) {
        started.resolve();
        await release.promise;
      }
      return result;
    });
    const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
    fixtureDatabases.delete(driver);
    fixtureDatabases.add(database);
    const controller = new AbortController();
    const failures: unknown[] = [];
    let forcedOutcome: Promise<unknown> = Promise.resolve(null);
    try {
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
      database.checkpointWriteAheadLog();
      database.enableAutomaticWriteAheadLogCheckpoints();
      database.run('INSERT INTO payload VALUES (1)');
      await database.waitForActiveWriteAheadLogCheckpoint(controller.signal);
      expect(checkpoint).not.toHaveBeenCalled();
      forcedOutcome = database.waitForWriteAheadLogCheckpoint().then(
        () => null,
        (error: unknown) => error,
      );
      await started.promise;
      database.run('INSERT INTO payload VALUES (2)');
      let settled = false;
      const waiting = database.waitForActiveWriteAheadLogCheckpoint(controller.signal);
      void waiting.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      if (mode === 'cancel') {
        controller.abort();
        await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
        expect(passiveCalls).toBe(1);
        expect(database.get('SELECT COUNT(*) AS count FROM payload')).toEqual({ count: 2 });
      }
      release.resolve();
      if (mode === 'complete') await waiting;
      await database.waitForWriteAheadLogCheckpoint();
      expect(passiveCalls).toBe(2);
      const snapshotPath = join(directory, 'checkpointed.db');
      copyFileSync(path, snapshotPath);
      const snapshot = new Database(toNamespacedPath(snapshotPath), { readonly: true, fileMustExist: true });
      fixtureDatabases.add(snapshot);
      expect(snapshot.prepare('SELECT id FROM payload ORDER BY id').all()).toEqual([{ id: 1 }, { id: 2 }]);
    } catch (error) {
      failures.push(error);
    } finally {
      release.resolve();
      const forcedFailure = await forcedOutcome;
      if (forcedFailure !== null) failures.push(forcedFailure);
      try {
        await database.drainWriteAheadLogCheckpoint();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length !== 0) throw new AggregateError(failures, 'directory checkpoint wait and cleanup failed');
  },
);

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'rolls back an explicit async transaction and fences its continuation until settlement',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-async-transaction-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
    if (process.platform === 'win32') {
      fixtureDatabases.add(driver);
    }
    const database = new WindowsSqliteDatabase(driver, { checkpointFile: vi.fn(async () => checkpointResult()) });
    if (process.platform === 'win32') {
      fixtureDatabases.delete(driver);
      fixtureDatabases.add(database);
    }
    const release = deferred<void>();
    let asyncOperation!: Promise<void>;
    const primaryFailures: unknown[] = [];
    try {
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
      database.checkpointWriteAheadLog();
      database.enableAutomaticWriteAheadLogCheckpoints();

      expect(() =>
        database.transaction(() => {
          asyncOperation = (async () => {
            database.run('INSERT INTO payload VALUES (1)');
            await release.promise;
            database.run('INSERT INTO payload VALUES (2)');
          })();
          return asyncOperation;
        }),
      ).toThrow('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');
      expect(database.all('SELECT id FROM payload')).toEqual([]);
      expect(() => database.run('INSERT INTO payload VALUES (3)')).toThrow('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');
      await expect(database.waitForWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');
      await expect(database.drainWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');
      expect(() => database.close()).toThrow('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');

      release.resolve(undefined);
      await expect(asyncOperation).rejects.toThrow('SQLITE_ASYNC_TRANSACTION_UNSUPPORTED');
      await Promise.resolve();
      database.run('INSERT INTO payload VALUES (3)');
      await database.waitForWriteAheadLogCheckpoint();
      expect(database.all('SELECT id FROM payload')).toEqual([{ id: 3 }]);
      await database.drainWriteAheadLogCheckpoint();
    } catch (error) {
      primaryFailures.push(error);
      throw error;
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([asyncOperation]);
      const failures: unknown[] = [...primaryFailures];
      for (const cleanup of [() => database.drainWriteAheadLogCheckpoint(), () => database.close(), () => removeTestDirectory(directory)]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > primaryFailures.length) throw new AggregateError(failures, 'checkpoint fixture cleanup failed');
    }
  },
);

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'forces explicit wait and drain generations without the background quiet delay',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-force-due-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
    if (process.platform === 'win32') {
      fixtureDatabases.add(driver);
    }
    const passiveStarted = deferred<void>();
    const passiveResult = deferred<DatabaseCheckpointResult>();
    const truncateStarted = deferred<void>();
    const truncateResult = deferred<DatabaseCheckpointResult>();
    const modes: Array<'PASSIVE' | 'TRUNCATE'> = [];
    let drain: Promise<void> | undefined;
    const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
      modes.push(mode);
      if (mode === 'TRUNCATE') {
        truncateStarted.resolve();
        return truncateResult.promise;
      }
      passiveStarted.resolve();
      return passiveResult.promise;
    });
    const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
    if (process.platform === 'win32') {
      fixtureDatabases.delete(driver);
      fixtureDatabases.add(database);
    }
    const primaryFailures: unknown[] = [];
    try {
      vi.useFakeTimers();
      // The imported monotonic clock must advance with the timer used by the checkpoint owner.
      vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
      database.checkpointWriteAheadLog();
      database.enableAutomaticWriteAheadLogCheckpoints();

      database.run('INSERT INTO payload VALUES (1)');
      await Promise.resolve();
      expect(checkpoint).not.toHaveBeenCalled();
      const wait = database.waitForWriteAheadLogCheckpoint();
      await vi.advanceTimersByTimeAsync(0);
      expect(passiveStarted.resolve).toHaveBeenCalled();
      expect(modes).toEqual(['PASSIVE']);
      passiveResult.resolve(checkpointResult());
      await wait;

      database.run('INSERT INTO payload VALUES (2)');
      await Promise.resolve();
      drain = database.drainWriteAheadLogCheckpoint();
      await vi.advanceTimersByTimeAsync(0);
      expect(truncateStarted.resolve).toHaveBeenCalled();
      expect(modes).toEqual(['PASSIVE', 'TRUNCATE']);
      truncateResult.resolve(checkpointResult());
      await drain;
    } catch (error) {
      primaryFailures.push(error);
      throw error;
    } finally {
      passiveResult.resolve(checkpointResult());
      truncateResult.resolve(checkpointResult());
      const failures: unknown[] = [...primaryFailures];
      try {
        const closing = Promise.allSettled([drain ?? database.drainWriteAheadLogCheckpoint()]);
        // Cleanup advances the ordinary cadence even when the force-wake path under test is broken.
        await vi.advanceTimersByTimeAsync(8_000);
        const [result] = await closing;
        if (result?.status === 'rejected') throw result.reason;
      } catch (error) {
        failures.push(error);
      }
      for (const cleanup of [
        () => database.close(),
        () => removeTestDirectory(directory),
        () => vi.mocked(performance.now).mockRestore(),
        () => vi.useRealTimers(),
      ]) {
        try {
          cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > primaryFailures.length) throw new AggregateError(failures, 'checkpoint fixture cleanup failed');
    }
  },
);

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'wait completes its invocation generation while writes arriving during the child stay pending',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-fence-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
    if (process.platform === 'win32') {
      fixtureDatabases.add(driver);
    }
    const firstStarted = deferred<void>();
    const firstResult = deferred<DatabaseCheckpointResult>();
    const secondStarted = deferred<void>();
    const secondResult = deferred<DatabaseCheckpointResult>();
    let passiveCalls = 0;
    const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
      if (mode === 'TRUNCATE') return checkpointResult();
      passiveCalls += 1;
      if (passiveCalls === 1) {
        firstStarted.resolve();
        return firstResult.promise;
      }
      secondStarted.resolve();
      return secondResult.promise;
    });
    const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
    if (process.platform === 'win32') {
      fixtureDatabases.delete(driver);
      fixtureDatabases.add(database);
    }
    const primaryFailures: unknown[] = [];
    try {
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
      database.enableAutomaticWriteAheadLogCheckpoints();
      database.run('INSERT INTO payload VALUES (1)');
      const firstFence = database.waitForWriteAheadLogCheckpoint();
      let firstFenceSettled = false;
      void firstFence.then(() => {
        firstFenceSettled = true;
      });
      await vi.waitFor(() => expect(firstStarted.resolve).toHaveBeenCalled());
      await Promise.resolve();
      expect(firstFenceSettled).toBe(false);

      for (let id = 2; id <= 32; id += 1) database.run('INSERT INTO payload VALUES (?)', id);
      firstResult.resolve(checkpointResult());
      await firstFence;

      expect(firstFenceSettled).toBe(true);
      expect(passiveCalls).toBe(1);
      expect(() => database.close()).toThrow('SQLITE_CHECKPOINT_ACTIVE_ON_CLOSE');
      const newerFence = database.waitForWriteAheadLogCheckpoint();
      let newerFenceSettled = false;
      void newerFence.then(() => {
        newerFenceSettled = true;
      });
      await vi.waitFor(() => expect(secondStarted.resolve).toHaveBeenCalled());
      await Promise.resolve();
      expect(newerFenceSettled).toBe(false);
      secondResult.resolve(checkpointResult());
      await newerFence;
      expect(newerFenceSettled).toBe(true);
      expect(passiveCalls).toBe(2);
      await database.drainWriteAheadLogCheckpoint();
    } catch (error) {
      primaryFailures.push(error);
      throw error;
    } finally {
      firstResult.resolve(checkpointResult());
      secondResult.resolve(checkpointResult());
      const failures: unknown[] = [...primaryFailures];
      for (const cleanup of [() => database.drainWriteAheadLogCheckpoint(), () => database.close(), () => removeTestDirectory(directory)]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > primaryFailures.length) throw new AggregateError(failures, 'checkpoint fixture cleanup failed');
    }
  },
);

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'drain settles the completed generation promise before taking the truncate owner',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-drain-settlement-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
    if (process.platform === 'win32') {
      fixtureDatabases.add(driver);
    }
    const passiveStarted = deferred<void>();
    const passiveResult = deferred<DatabaseCheckpointResult>();
    const calls: Array<Readonly<{ timeoutMs: number; mode: 'PASSIVE' | 'TRUNCATE' }>> = [];
    const checkpoint = vi.fn(async (_path: string, timeoutMs: number, mode: 'PASSIVE' | 'TRUNCATE') => {
      calls.push({ timeoutMs, mode });
      if (mode === 'PASSIVE') {
        passiveStarted.resolve();
        return passiveResult.promise;
      }
      return checkpointResult();
    });
    const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
    if (process.platform === 'win32') {
      fixtureDatabases.delete(driver);
      fixtureDatabases.add(database);
    }
    const primaryFailures: unknown[] = [];
    try {
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
      database.enableAutomaticWriteAheadLogCheckpoints();
      database.run('INSERT INTO payload VALUES (1)');
      const fence = database.waitForWriteAheadLogCheckpoint();
      await vi.waitFor(() => expect(passiveStarted.resolve).toHaveBeenCalled());
      passiveResult.resolve(checkpointResult());
      await fence;

      await expect(database.drainWriteAheadLogCheckpoint()).resolves.toBeUndefined();
      expect(calls.map(({ mode }) => mode)).toEqual(['PASSIVE', 'TRUNCATE']);
      expect(calls.at(-1)).toEqual({ timeoutMs: 0, mode: 'TRUNCATE' });
    } catch (error) {
      primaryFailures.push(error);
      throw error;
    } finally {
      passiveResult.resolve(checkpointResult());
      const failures: unknown[] = [...primaryFailures];
      for (const cleanup of [() => database.drainWriteAheadLogCheckpoint(), () => database.close(), () => removeTestDirectory(directory)]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > primaryFailures.length) throw new AggregateError(failures, 'checkpoint fixture cleanup failed');
    }
  },
);

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'retries one failed child, retains the newest generation, and requires observation before recovery',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-retry-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
    if (process.platform === 'win32') {
      fixtureDatabases.add(driver);
    }
    const firstStarted = deferred<void>();
    const firstResult = deferred<DatabaseCheckpointResult>();
    const firstFailure = new Error('FIRST_CHECKPOINT_FAILURE');
    const secondFailure = new Error('SECOND_CHECKPOINT_FAILURE');
    let passiveCalls = 0;
    let failedFence: Promise<void> | undefined;
    const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
      if (mode === 'TRUNCATE') return checkpointResult();
      passiveCalls += 1;
      if (passiveCalls === 1) {
        firstStarted.resolve();
        return firstResult.promise;
      }
      if (passiveCalls === 2) throw secondFailure;
      return checkpointResult();
    });
    const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
    if (process.platform === 'win32') {
      fixtureDatabases.delete(driver);
      fixtureDatabases.add(database);
    }
    const primaryFailures: unknown[] = [];
    try {
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
      database.enableAutomaticWriteAheadLogCheckpoints();
      database.run('INSERT INTO payload VALUES (1)');
      failedFence = database.waitForWriteAheadLogCheckpoint();
      await vi.waitFor(() => expect(firstStarted.resolve).toHaveBeenCalled());
      database.run('INSERT INTO payload VALUES (2)');
      firstResult.reject(firstFailure);

      await expectCheckpointBurstFailure(failedFence, [firstFailure, secondFailure]);
      expect(passiveCalls).toBe(2);
      await database.waitForWriteAheadLogCheckpoint();
      expect(passiveCalls).toBe(3);
      database.run('INSERT INTO payload VALUES (3)');
      await database.waitForWriteAheadLogCheckpoint();
      expect(passiveCalls).toBe(4);
      expect(database.get('SELECT COUNT(*) AS count FROM payload')).toEqual({ count: 3 });
      await database.drainWriteAheadLogCheckpoint();
    } catch (error) {
      primaryFailures.push(error);
      throw error;
    } finally {
      firstResult.resolve(checkpointResult());
      await Promise.allSettled([failedFence]);
      const failures: unknown[] = [...primaryFailures];
      for (const cleanup of [() => database.drainWriteAheadLogCheckpoint(), () => database.close(), () => removeTestDirectory(directory)]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > primaryFailures.length) throw new AggregateError(failures, 'checkpoint fixture cleanup failed');
    }
  },
);

it.runIf(process.platform === 'win32' || process.platform === 'darwin')('bounds an incomplete then thrown checkpoint burst at two children', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-mixed-failure-'));
  if (process.platform === 'win32') {
    fixtureDirectories.add(directory);
  }
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  if (process.platform === 'win32') {
    fixtureDatabases.add(driver);
  }
  const secondFailure = new Error('SECOND_CHECKPOINT_FAILURE');
  let passiveCalls = 0;
  const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
    if (mode === 'TRUNCATE') return checkpointResult();
    passiveCalls += 1;
    if (passiveCalls === 1) return checkpointResult(0, 2, 1);
    if (passiveCalls === 2) throw secondFailure;
    return checkpointResult();
  });
  const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
  if (process.platform === 'win32') {
    fixtureDatabases.delete(driver);
    fixtureDatabases.add(database);
  }
  const primaryFailures: unknown[] = [];
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.enableAutomaticWriteAheadLogCheckpoints();
    database.run('INSERT INTO payload VALUES (1)');

    await expectCheckpointBurstFailure(database.waitForWriteAheadLogCheckpoint(), [expect.any(Error), secondFailure]);
    expect(passiveCalls).toBe(2);
    await Promise.resolve();
    expect(passiveCalls).toBe(2);

    await database.waitForWriteAheadLogCheckpoint();
    expect(passiveCalls).toBe(3);
    await database.drainWriteAheadLogCheckpoint();
  } catch (error) {
    primaryFailures.push(error);
    throw error;
  } finally {
    const failures: unknown[] = [...primaryFailures];
    for (const cleanup of [() => database.drainWriteAheadLogCheckpoint(), () => database.closeRetiredWriteAheadLog(), () => removeTestDirectory(directory)]) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > primaryFailures.length) throw new AggregateError(failures, 'checkpoint fixture cleanup failed');
  }
});

it.runIf(process.platform === 'win32' || process.platform === 'darwin')('bounds a thrown then incomplete checkpoint retry at two children', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-reverse-mixed-failure-'));
  if (process.platform === 'win32') {
    fixtureDirectories.add(directory);
  }
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  if (process.platform === 'win32') {
    fixtureDatabases.add(driver);
  }
  const firstFailure = new Error('FIRST_CHECKPOINT_FAILURE');
  let passiveCalls = 0;
  const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
    if (mode === 'TRUNCATE') return checkpointResult();
    passiveCalls += 1;
    if (passiveCalls === 1) throw firstFailure;
    if (passiveCalls === 2) return checkpointResult(0, 2, 1);
    return checkpointResult();
  });
  const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
  if (process.platform === 'win32') {
    fixtureDatabases.delete(driver);
    fixtureDatabases.add(database);
  }
  const primaryFailures: unknown[] = [];
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.enableAutomaticWriteAheadLogCheckpoints();
    database.run('INSERT INTO payload VALUES (1)');

    await expectCheckpointBurstFailure(database.waitForWriteAheadLogCheckpoint(), [firstFailure, expect.any(Error)]);
    expect(passiveCalls).toBe(2);
    await Promise.resolve();
    expect(passiveCalls).toBe(2);

    await database.waitForWriteAheadLogCheckpoint();
    expect(passiveCalls).toBe(3);
    await database.drainWriteAheadLogCheckpoint();
  } catch (error) {
    primaryFailures.push(error);
    throw error;
  } finally {
    const failures: unknown[] = [...primaryFailures];
    for (const cleanup of [() => database.drainWriteAheadLogCheckpoint(), () => database.closeRetiredWriteAheadLog(), () => removeTestDirectory(directory)]) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > primaryFailures.length) throw new AggregateError(failures, 'checkpoint fixture cleanup failed');
  }
});

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'keeps database close fenced until a timed-out checkpoint child is actually reaped',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-unreaped-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
    if (process.platform === 'win32') {
      fixtureDatabases.add(driver);
    }
    const settlement = deferred<void>();
    let passiveCalls = 0;
    const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
      if (mode === 'TRUNCATE') return checkpointResult();
      passiveCalls += 1;
      if (passiveCalls === 1) {
        throw new DatabaseChildUnreapedError('CHECKPOINT', settlement.promise, new Error('SQLITE_CHECKPOINT_PROCESS_TIMEOUT'));
      }
      return checkpointResult();
    });
    const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
    if (process.platform === 'win32') {
      fixtureDatabases.delete(driver);
      fixtureDatabases.add(database);
    }
    const primaryFailures: unknown[] = [];
    try {
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
      database.enableAutomaticWriteAheadLogCheckpoints();
      database.run('INSERT INTO payload VALUES (1)');

      await expect(database.waitForWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_CHECKPOINT_PROCESS_UNREAPED');
      expect(passiveCalls).toBe(1);
      expect(() => database.run('INSERT INTO payload VALUES (2)')).toThrow('SQLITE_CHECKPOINT_RECOVERY_REQUIRED');
      await expect(database.waitForWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_CHECKPOINT_CHILD_UNREAPED');
      expect(passiveCalls).toBe(1);
      expect(() => database.close()).toThrow('SQLITE_CHECKPOINT_ACTIVE_ON_CLOSE');
      settlement.resolve(undefined);
      await settlement.promise;
      await Promise.resolve();
      await database.waitForWriteAheadLogCheckpoint();
      expect(passiveCalls).toBe(2);
      database.run('INSERT INTO payload VALUES (2)');
      await database.waitForWriteAheadLogCheckpoint();
      expect(passiveCalls).toBe(3);
      await database.drainWriteAheadLogCheckpoint();
    } catch (error) {
      primaryFailures.push(error);
      throw error;
    } finally {
      settlement.resolve(undefined);
      await settlement.promise;
      await Promise.resolve();
      const failures: unknown[] = [...primaryFailures];
      for (const cleanup of [() => database.drainWriteAheadLogCheckpoint(), () => database.close(), () => removeTestDirectory(directory)]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > primaryFailures.length) throw new AggregateError(failures, 'checkpoint fixture cleanup failed');
    }
  },
);

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'keeps a quiesced database close fenced solely by an unreaped drain child',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-unreaped-drain-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
    if (process.platform === 'win32') {
      fixtureDatabases.add(driver);
    }
    const settlement = deferred<void>();
    const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
      if (mode === 'TRUNCATE') {
        throw new DatabaseChildUnreapedError('CHECKPOINT', settlement.promise, new Error('SQLITE_CHECKPOINT_PROCESS_TIMEOUT'));
      }
      return checkpointResult();
    });
    const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
    if (process.platform === 'win32') {
      fixtureDatabases.delete(driver);
      fixtureDatabases.add(database);
    }
    let closed = false;
    try {
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
      database.enableAutomaticWriteAheadLogCheckpoints();
      database.run('INSERT INTO payload VALUES (1)');

      await expect(database.drainWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_CHECKPOINT_PROCESS_UNREAPED');
      expect(() => database.close()).toThrow('SQLITE_CHECKPOINT_ACTIVE_ON_CLOSE');
      expect(() => database.closeRetiredWriteAheadLog()).toThrow('SQLITE_RETIRED_WAL_CLOSE_NOT_READY');
      settlement.resolve(undefined);
      await settlement.promise;
      await Promise.resolve();
      expect(() => database.close()).toThrow('SQLITE_CHECKPOINT_ACTIVE_ON_CLOSE');
      expect(database.closeRetiredWriteAheadLog()).toMatchObject({
        kind: 'WINDOWS_SQLITE_CLOSED_WAL',
        checkpointOutcome: 'QUIESCED',
      });
      closed = true;
    } finally {
      settlement.resolve(undefined);
      await settlement.promise;
      await Promise.resolve();
      productionResourceCleanupPolicy.run('checkpoint fixture cleanup failed', [
        () => {
          if (!closed) database.closeRetiredWriteAheadLog();
        },
        () => removeTestDirectory(directory),
      ]);
    }
  },
);
