import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { databaseCheckpointEntrypoint } from '../../composition/paths.js';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { TestProcessResourceOwner } from '../../test-support/test-process-resource-owner.js';
import { openDatabase as openBaselineDatabase } from './database.js';
import {
  checkpointDatabaseFile,
  type DatabaseCheckpointResult,
  databaseCheckpointComplete,
  observeDatabaseCheckpointProcess,
  parseDatabaseCheckpointResult,
} from './database-checkpoint-process.js';
import { DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS } from './database-child-process-entry-lifecycle.js';
import { DatabaseChildUnreapedError, databaseChildInvocation } from './database-child-process-supervisor.js';
import { databaseSourceIdentity } from './database-source-identity.js';
import { openWindowsDatabase as openDatabase, WindowsSqliteDatabase } from './windows-sqlite-database.js';
import '../../test-support/database-checkpoint-process-drain-cases.js';
import '../../test-support/database-checkpoint-process-transaction-cases.js';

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

const LARGE_WAL_PAYLOAD_BYTES = 18 * 1024 * 1024;

function removeTestDirectory(directory: string): void {
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fixtureDirectories.delete(directory);
}

function readCheckpointedMain<T>(sourcePath: string, read: (snapshot: Database.Database) => T): T {
  const snapshotPath = `${sourcePath}.checkpoint-proof`;
  copyFileSync(sourcePath, snapshotPath);
  const snapshot = new Database(toNamespacedPath(snapshotPath), { readonly: true, fileMustExist: true });
  if (process.platform === 'win32') {
    fixtureDatabases.add(snapshot);
  }
  const cleanups = [() => snapshot.close(), () => rmSync(snapshotPath, { force: true })];
  let result: T;
  try {
    result = read(snapshot);
  } catch (error) {
    return productionResourceCleanupPolicy.rethrow(error, 'checkpoint proof fixture cleanup failed', cleanups);
  }
  productionResourceCleanupPolicy.run('checkpoint proof fixture cleanup failed', cleanups);
  return result;
}

function checkpointMessage(busy: number, log: number, checkpointed: number): Record<string, unknown> {
  return { type: 'complete', busy, log, checkpointed, journalMode: 'wal', synchronous: 2 };
}

function checkpointResult(busy = 0, log = 0, checkpointed = 0): DatabaseCheckpointResult {
  return parseDatabaseCheckpointResult(checkpointMessage(busy, log, checkpointed));
}

class FakeCheckpointChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn(() => true);
  connected = true;
  readonly send = vi.fn((_message: unknown, callback: (error: Error | null) => void) => {
    callback(null);
    return true;
  });

  ready(): void {
    this.emit('message', { schema: 'SQLITE_CHILD_CONTROL_V1', owner: 'CHECKPOINT', type: 'READY' });
  }

  close(code: number): void {
    this.exitCode = code;
    this.emit('close', code, null);
  }
}

it('accepts only the paired SQLite no-WAL checkpoint sentinel', () => {
  const noWal = parseDatabaseCheckpointResult(checkpointMessage(0, -1, -1));
  expect(databaseCheckpointComplete(noWal, 'PASSIVE')).toBe(true);
  expect(databaseCheckpointComplete(noWal, 'TRUNCATE')).toBe(true);
  expect(() => parseDatabaseCheckpointResult(checkpointMessage(0, -1, 0))).toThrow('SQLITE_CHECKPOINT_PROCESS_PROTOCOL_INVALID');
  expect(() => parseDatabaseCheckpointResult(checkpointMessage(0, 0, -1))).toThrow('SQLITE_CHECKPOINT_PROCESS_PROTOCOL_INVALID');
  expect(() => parseDatabaseCheckpointResult({ ...checkpointMessage(0, 0, 0), synchronous: 1 })).toThrow('SQLITE_CHECKPOINT_PROCESS_PROTOCOL_INVALID');
  expect(() => parseDatabaseCheckpointResult({ ...checkpointMessage(0, 0, 0), journalMode: 'delete' })).toThrow('SQLITE_CHECKPOINT_PROCESS_PROTOCOL_INVALID');
  expect(() => parseDatabaseCheckpointResult(checkpointMessage(2, 0, 0))).toThrow('SQLITE_CHECKPOINT_PROCESS_PROTOCOL_INVALID');
});

it('requires exactly one checkpoint result before a zero exit', async () => {
  const duplicate = new FakeCheckpointChild();
  const duplicateResult = observeDatabaseCheckpointProcess(duplicate as unknown as ChildProcess, 'PASSIVE', 1_000);
  duplicate.ready();
  try {
    duplicate.emit('message', checkpointMessage(0, 0, 0));
    duplicate.emit('message', checkpointMessage(1, 1, 0));
    expect(duplicate.kill).toHaveBeenCalledOnce();
    duplicate.close(0);
    await expect(duplicateResult).rejects.toThrow('SQLITE_CHECKPOINT_PROCESS_PROTOCOL_INVALID');
  } finally {
    if (process.platform === 'win32') {
      if (duplicate.exitCode === null) duplicate.close(0);
      await Promise.allSettled([duplicateResult]);
    }
  }

  const missing = new FakeCheckpointChild();
  const missingResult = observeDatabaseCheckpointProcess(missing as unknown as ChildProcess, 'PASSIVE', 1_000);
  missing.ready();
  missing.close(0);
  await expect(missingResult).rejects.toThrow('SQLITE_CHECKPOINT_PROCESS_FAILED: 0');

  const exact = new FakeCheckpointChild();
  const exactResult = observeDatabaseCheckpointProcess(exact as unknown as ChildProcess, 'PASSIVE', 1_000);
  exact.ready();
  exact.emit('message', checkpointMessage(0, 0, 0));
  exact.close(0);
  await expect(exactResult).resolves.toEqual(checkpointResult());
  expect(exact.kill).not.toHaveBeenCalled();
});

it('does not report a timed-out checkpoint child as settled until close is observed', async () => {
  vi.useFakeTimers();
  const child = new FakeCheckpointChild();
  try {
    const observed = observeDatabaseCheckpointProcess(child as unknown as ChildProcess, 'PASSIVE', 10, 50);
    let outcomeSettled = false;
    void observed.catch(() => {
      outcomeSettled = true;
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(outcomeSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(49);
    expect(outcomeSettled).toBe(false);

    child.close(0);
    await expect(observed).rejects.toThrow('SQLITE_CHECKPOINT_PROCESS_TIMEOUT');
  } finally {
    if (process.platform === 'win32' && child.exitCode === null) child.close(0);
    vi.useRealTimers();
  }
});

it('returns a bounded fail-closed receipt while preserving the late checkpoint reap fence', async () => {
  vi.useFakeTimers();
  const child = new FakeCheckpointChild();
  try {
    const observed = observeDatabaseCheckpointProcess(child as unknown as ChildProcess, 'PASSIVE', 10, 50);
    const outcome = observed.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60);

    const error = await outcome;
    expect(error).toBeInstanceOf(DatabaseChildUnreapedError);
    expect(error).toMatchObject({ message: 'SQLITE_CHECKPOINT_PROCESS_UNREAPED' });
    let reaped = false;
    void (error as DatabaseChildUnreapedError).settlement.then(() => {
      reaped = true;
    });
    await Promise.resolve();
    expect(reaped).toBe(false);

    child.close(0);
    await Promise.resolve();
    expect(reaped).toBe(true);
  } finally {
    if (process.platform === 'win32' && child.exitCode === null) child.close(0);
    vi.useRealTimers();
  }
});

it('keeps busy and incomplete truncate results distinct from protocol validity', () => {
  expect(databaseCheckpointComplete(parseDatabaseCheckpointResult(checkpointMessage(1, -1, -1)), 'PASSIVE')).toBe(false);
  expect(databaseCheckpointComplete(parseDatabaseCheckpointResult(checkpointMessage(1, 2, 0)), 'PASSIVE')).toBe(false);
  expect(databaseCheckpointComplete(parseDatabaseCheckpointResult(checkpointMessage(0, 2, 0)), 'PASSIVE')).toBe(false);
  expect(databaseCheckpointComplete(parseDatabaseCheckpointResult(checkpointMessage(0, 2, 1)), 'PASSIVE')).toBe(false);
  expect(databaseCheckpointComplete(parseDatabaseCheckpointResult(checkpointMessage(0, 0, 0)), 'PASSIVE')).toBe(true);
  expect(databaseCheckpointComplete(parseDatabaseCheckpointResult(checkpointMessage(1, -1, -1)), 'TRUNCATE')).toBe(false);
  expect(databaseCheckpointComplete(parseDatabaseCheckpointResult(checkpointMessage(0, 2, 2)), 'TRUNCATE')).toBe(false);
  expect(databaseCheckpointComplete(parseDatabaseCheckpointResult(checkpointMessage(0, 0, 0)), 'TRUNCATE')).toBe(true);
  expect(() => parseDatabaseCheckpointResult(checkpointMessage(0, 1, 2))).toThrow('SQLITE_CHECKPOINT_PROCESS_PROTOCOL_INVALID');
});

it.runIf(process.platform === 'win32' || process.platform === 'darwin')('reaps a normal checkpoint child after its sole IPC result', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-ipc-normal-'));
  if (process.platform === 'win32') {
    fixtureDirectories.add(directory);
  }
  const path = join(directory, 'writer.db');
  const database = openDatabase(path, 5_000);
  if (process.platform === 'win32') {
    fixtureDatabases.add(database);
  }
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.run('INSERT INTO payload VALUES (1)');
    const result = await checkpointDatabaseFile(path, 0, 'PASSIVE');
    expect(result).toMatchObject({ busy: 0, journalMode: 'wal', synchronous: 2 });
  } finally {
    productionResourceCleanupPolicy.run('checkpoint fixture cleanup failed', [
      () => {
        if (database.isOpen) database.close();
      },
      () => removeTestDirectory(directory),
    ]);
  }
});

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'reaps a checkpoint entrypoint when its parent disconnects before a result',
  { timeout: DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS + 6_000 },
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-ipc-disconnect-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const path = join(directory, 'writer.db');
    const database = openDatabase(path, 5_000);
    if (process.platform === 'win32') {
      fixtureDatabases.add(database);
    }
    try {
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
      const identity = databaseSourceIdentity(path);
      const resources = new TestProcessResourceOwner();
      const child = resources.trackChild(
        spawn(
          databaseChildInvocation('CHECKPOINT', databaseCheckpointEntrypoint, []).command,
          databaseChildInvocation('CHECKPOINT', databaseCheckpointEntrypoint, [identity.path, identity.dev.toString(), identity.ino.toString(), '0', 'PASSIVE'])
            .arguments,
          {
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            windowsHide: true,
          },
        ),
      );
      try {
        child.disconnect();
        expect(await resources.waitForChildClose(child, DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS + 1_000)).toBe(true);
        expect({ code: child.exitCode, signal: child.signalCode }).toEqual({ code: 70, signal: null });
      } finally {
        await resources.close();
      }
    } finally {
      productionResourceCleanupPolicy.run('checkpoint fixture cleanup failed', [
        () => {
          if (database.isOpen) database.close();
        },
        () => removeTestDirectory(directory),
      ]);
    }
  },
);

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'rejects an extra checkpoint entrypoint argument before opening the database',
  { timeout: DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS + 6_000 },
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-extra-argument-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const path = join(directory, 'writer.db');
    const database = openDatabase(path, 5_000);
    if (process.platform === 'win32') {
      fixtureDatabases.add(database);
    }
    try {
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
      const identity = databaseSourceIdentity(path);
      const resources = new TestProcessResourceOwner();
      const child = resources.trackChild(
        spawn(
          databaseChildInvocation('CHECKPOINT', databaseCheckpointEntrypoint, []).command,
          databaseChildInvocation('CHECKPOINT', databaseCheckpointEntrypoint, [
            identity.path,
            identity.dev.toString(),
            identity.ino.toString(),
            '0',
            'PASSIVE',
            'EXTRA',
          ]).arguments,
          {
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            windowsHide: true,
          },
        ),
      );
      try {
        expect(await resources.waitForChildClose(child, DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS + 1_000)).toBe(true);
        expect({ code: child.exitCode, signal: child.signalCode }).toEqual({ code: 64, signal: null });
      } finally {
        await resources.close();
      }
    } finally {
      productionResourceCleanupPolicy.run('checkpoint fixture cleanup failed', [() => database.close(), () => removeTestDirectory(directory)]);
    }
  },
);

it('preserves the baseline mutating iterator behavior', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-sqlite-mutating-iterator-'));
  if (process.platform === 'win32') {
    fixtureDirectories.add(directory);
  }
  const database = openBaselineDatabase(join(directory, 'writer.db'), 1_000);
  if (process.platform === 'win32') {
    fixtureDatabases.add(database);
  }
  try {
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.exec('INSERT INTO payload VALUES (1), (2)');
    expect([...database.iterate<{ id: number }>('UPDATE payload SET id = id + 10 RETURNING id')]).toEqual([{ id: 11 }, { id: 12 }]);
  } finally {
    productionResourceCleanupPolicy.run('checkpoint fixture cleanup failed', [() => database.close(), () => removeTestDirectory(directory)]);
  }
});

it('rejects an untrackable lazy mutating iterator at the Windows owner', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-windows-sqlite-mutating-iterator-'));
  if (process.platform === 'win32') {
    fixtureDirectories.add(directory);
  }
  const database = openDatabase(join(directory, 'writer.db'), 1_000);
  if (process.platform === 'win32') {
    fixtureDatabases.add(database);
  }
  try {
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.exec('INSERT INTO payload VALUES (1), (2)');
    expect(() => [...database.iterate('UPDATE payload SET id = id + 10 RETURNING id')]).toThrow('SQLITE_MUTATING_ITERATOR_REJECTED');
    expect(database.all('SELECT id FROM payload ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
  } finally {
    productionResourceCleanupPolicy.run('checkpoint fixture cleanup failed', [() => database.close(), () => removeTestDirectory(directory)]);
  }
});

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'reports a bounded incomplete fence after two valid zero-progress checkpoints',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-reader-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const path = join(directory, 'writer.db');
    const database = openDatabase(path, 5_000);
    if (process.platform === 'win32') {
      fixtureDatabases.add(database);
    }
    let reader: Database.Database | undefined;
    let drained = false;
    const primaryFailures: unknown[] = [];
    try {
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY, value BLOB NOT NULL)');
      database.run('INSERT INTO payload VALUES (?, ?)', 1, Buffer.from('before'));
      database.checkpointWriteAheadLog();

      reader = new Database(toNamespacedPath(path), { readonly: true, fileMustExist: true, timeout: 5_000 });
      reader.pragma('query_only = ON');
      reader.exec('BEGIN');
      expect(reader.prepare('SELECT value FROM payload WHERE id = 1').get()).toEqual({ value: Buffer.from('before') });

      database.enableAutomaticWriteAheadLogCheckpoints();
      database.run('UPDATE payload SET value = ? WHERE id = 1', Buffer.alloc(LARGE_WAL_PAYLOAD_BYTES, 0x5a));
      expect(statSync(`${path}-wal`).size).toBeGreaterThan(16 * 1024 * 1024);

      const partial = await checkpointDatabaseFile(path, 5_000, 'PASSIVE');
      expect(partial.busy).toBe(0);
      expect(partial.log).toBeGreaterThan(0);
      expect(partial.checkpointed).toBe(0);
      expect(databaseCheckpointComplete(partial, 'PASSIVE')).toBe(false);

      await expect(database.waitForWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_CHECKPOINT_BURST_EXHAUSTED');

      reader.exec('ROLLBACK');
      reader.close();
      reader = undefined;
      await database.waitForWriteAheadLogCheckpoint();
      await database.drainWriteAheadLogCheckpoint();
      drained = true;
      expect(statSync(`${path}-wal`).size).toBe(0);
      expect(database.get('SELECT length(value) AS bytes FROM payload WHERE id = 1')).toEqual({ bytes: LARGE_WAL_PAYLOAD_BYTES });
      database.close();
    } catch (error) {
      primaryFailures.push(error);
      throw error;
    } finally {
      const failures: unknown[] = [...primaryFailures];
      for (const cleanup of [
        () => {
          if (reader?.open && reader.inTransaction) reader.exec('ROLLBACK');
        },
        () => {
          if (reader?.open) reader.close();
        },
        () => {
          if (database.isOpen && !drained) return database.drainWriteAheadLogCheckpoint();
        },
        () => {
          if (database.isOpen) database.close();
        },
        () => removeTestDirectory(directory),
      ]) {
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

it.runIf(process.platform === 'win32' || process.platform === 'darwin')('publishes writes completed before automatic checkpoint admission', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-empty-startup-'));
  if (process.platform === 'win32') {
    fixtureDirectories.add(directory);
  }
  const path = join(directory, 'writer.db');
  const database = openDatabase(path, 5_000);
  if (process.platform === 'win32') {
    fixtureDatabases.add(database);
  }
  let drained = false;
  const primaryFailures: unknown[] = [];
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE pre_admission (id INTEGER PRIMARY KEY)');
    database.enableAutomaticWriteAheadLogCheckpoints();

    await database.waitForWriteAheadLogCheckpoint();
    expect(readCheckpointedMain(path, (snapshot) => snapshot.prepare("SELECT name FROM sqlite_master WHERE name = 'pre_admission'").get())).toEqual({
      name: 'pre_admission',
    });

    database.run('CREATE TABLE first_admitted_write (id INTEGER PRIMARY KEY)');
    expect(
      readCheckpointedMain(path, (snapshot) => snapshot.prepare("SELECT name FROM sqlite_master WHERE name = 'first_admitted_write'").get()),
    ).toBeUndefined();
    await database.waitForWriteAheadLogCheckpoint();
    expect(readCheckpointedMain(path, (snapshot) => snapshot.prepare("SELECT name FROM sqlite_master WHERE name = 'first_admitted_write'").get())).toEqual({
      name: 'first_admitted_write',
    });

    await database.drainWriteAheadLogCheckpoint();
    drained = true;
    database.close();
  } catch (error) {
    primaryFailures.push(error);
    throw error;
  } finally {
    const failures: unknown[] = [...primaryFailures];
    for (const cleanup of [
      () => {
        if (database.isOpen && !drained) return database.drainWriteAheadLogCheckpoint();
      },
      () => {
        if (database.isOpen) database.close();
      },
      () => removeTestDirectory(directory),
    ]) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > primaryFailures.length) throw new AggregateError(failures, 'checkpoint fixture cleanup failed');
  }
});

it.runIf(process.platform === 'win32' || process.platform === 'darwin')('does not manufacture startup work without a frame-bearing inherited WAL', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-no-startup-work-'));
  if (process.platform === 'win32') {
    fixtureDirectories.add(directory);
  }
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  if (process.platform === 'win32') {
    fixtureDatabases.add(driver);
  }
  const modes: Array<'PASSIVE' | 'TRUNCATE'> = [];
  const database = new WindowsSqliteDatabase(driver, {
    checkpointFile: vi.fn(async (_path, _timeout, mode) => {
      modes.push(mode);
      return checkpointResult();
    }),
  });
  if (process.platform === 'win32') {
    fixtureDatabases.delete(driver);
    fixtureDatabases.add(database);
  }
  const primaryFailures: unknown[] = [];
  try {
    database.enableWriteAheadLog();
    database.enableAutomaticWriteAheadLogCheckpoints();
    await database.waitForWriteAheadLogCheckpoint();
    expect(modes).toEqual([]);
    await database.drainWriteAheadLogCheckpoint();
    expect(modes).toEqual(['TRUNCATE']);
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
  'automatically checkpoints run, mutating get/all, and the outer transaction commit',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-automatic-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const path = join(directory, 'writer.db');
    const database = openDatabase(path, 5_000);
    if (process.platform === 'win32') {
      fixtureDatabases.add(database);
    }
    let drained = false;
    const primaryFailures: unknown[] = [];
    try {
      database.enableWriteAheadLog();
      expect(database.pragmaValue<string>('journal_mode')).toBe('wal');
      expect(database.pragmaValue<number>('synchronous')).toBe(2);
      expect(database.pragmaValue<number>('wal_autocheckpoint')).toBe(0);
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY, value BLOB NOT NULL)');
      database.enableAutomaticWriteAheadLogCheckpoints();

      const payload = Buffer.alloc(LARGE_WAL_PAYLOAD_BYTES, 0x6b);
      const schemaWrite = database.run('CREATE TABLE zero_change_schema_write (id INTEGER PRIMARY KEY)');
      expect(schemaWrite.changes).toBe(0);
      expect(
        readCheckpointedMain(path, (snapshot) => snapshot.prepare("SELECT name FROM sqlite_master WHERE name = 'zero_change_schema_write'").get()),
      ).toBeUndefined();
      expect(() => database.close()).toThrow('SQLITE_CHECKPOINT_ACTIVE_ON_CLOSE');
      await database.waitForWriteAheadLogCheckpoint();
      expect(
        readCheckpointedMain(path, (snapshot) => snapshot.prepare("SELECT name FROM sqlite_master WHERE name = 'zero_change_schema_write'").get()),
      ).toEqual({ name: 'zero_change_schema_write' });

      database.run('INSERT INTO payload VALUES (?, ?)', 1, payload);
      await database.waitForWriteAheadLogCheckpoint();
      expect(readCheckpointedMain(path, (snapshot) => snapshot.prepare('SELECT COUNT(*) AS count FROM payload').get())).toEqual({ count: 1 });

      expect(database.get('UPDATE payload SET value = ? WHERE id = 1 RETURNING id', Buffer.alloc(LARGE_WAL_PAYLOAD_BYTES, 0x6c))).toEqual({ id: 1 });
      await database.waitForWriteAheadLogCheckpoint();
      expect(readCheckpointedMain(path, (snapshot) => snapshot.prepare('SELECT hex(substr(value, 1, 1)) AS byte FROM payload WHERE id = 1').get())).toEqual({
        byte: '6C',
      });

      database.transaction(() => {
        expect(database.all('INSERT INTO payload VALUES (?, ?) RETURNING id', 2, payload)).toEqual([{ id: 2 }]);
      });
      await database.waitForWriteAheadLogCheckpoint();
      expect(readCheckpointedMain(path, (snapshot) => snapshot.prepare('SELECT COUNT(*) AS count FROM payload').get())).toEqual({ count: 2 });

      database.transaction(() => {
        expect(database.runMany('INSERT INTO payload VALUES (?, ?)', [[3, payload]])).toBe(1);
      });
      await database.waitForWriteAheadLogCheckpoint();
      expect(readCheckpointedMain(path, (snapshot) => snapshot.prepare('SELECT COUNT(*) AS count FROM payload').get())).toEqual({ count: 3 });

      database.pragmaValue('user_version = 7');
      await database.waitForWriteAheadLogCheckpoint();
      expect(readCheckpointedMain(path, (snapshot) => snapshot.pragma('user_version', { simple: true }))).toBe(7);
      expect(database.pragmaValue<number>('user_version')).toBe(7);

      expect(() => database.close()).toThrow('SQLITE_CHECKPOINT_ACTIVE_ON_CLOSE');
      await database.drainWriteAheadLogCheckpoint();
      drained = true;
      expect(statSync(`${path}-wal`).size).toBe(0);
      expect(database.get('SELECT COUNT(*) AS count FROM payload')).toEqual({ count: 3 });
      database.close();
    } catch (error) {
      primaryFailures.push(error);
      throw error;
    } finally {
      const failures: unknown[] = [...primaryFailures];
      for (const cleanup of [
        () => {
          if (database.isOpen && !drained) return database.drainWriteAheadLogCheckpoint();
        },
        () => {
          if (database.isOpen) database.close();
        },
        () => removeTestDirectory(directory),
      ]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > primaryFailures.length) throw new AggregateError(failures, 'checkpoint fixture cleanup failed');
    }
  },
  15_000,
);

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'publishes writes preserved before OR FAIL and multi-statement exec exceptions',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-exception-write-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const path = join(directory, 'writer.db');
    const database = openDatabase(path, 5_000);
    if (process.platform === 'win32') {
      fixtureDatabases.add(database);
    }
    let drained = false;
    const primaryFailures: unknown[] = [];
    try {
      database.enableWriteAheadLog();
      database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      database.checkpointWriteAheadLog();
      database.enableAutomaticWriteAheadLogCheckpoints();

      expect(() => database.run("INSERT OR FAIL INTO payload VALUES (1, 'first'), (1, 'duplicate'), (2, 'unreached')")).toThrow();
      expect(database.all('SELECT id FROM payload ORDER BY id')).toEqual([{ id: 1 }]);
      await database.waitForWriteAheadLogCheckpoint();
      expect(readCheckpointedMain(path, (snapshot) => snapshot.prepare('SELECT id FROM payload ORDER BY id').all())).toEqual([{ id: 1 }]);

      expect(() =>
        database.exec("INSERT INTO payload VALUES (2, 'exec-first'); INSERT OR FAIL INTO payload VALUES (3, 'exec-partial'), (1, 'duplicate');"),
      ).toThrow();
      expect(database.all('SELECT id FROM payload ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
      await database.waitForWriteAheadLogCheckpoint();
      expect(readCheckpointedMain(path, (snapshot) => snapshot.prepare('SELECT id FROM payload ORDER BY id').all())).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

      await database.drainWriteAheadLogCheckpoint();
      drained = true;
      database.close();
    } catch (error) {
      primaryFailures.push(error);
      throw error;
    } finally {
      const failures: unknown[] = [...primaryFailures];
      for (const cleanup of [
        () => {
          if (database.isOpen && !drained) return database.drainWriteAheadLogCheckpoint();
        },
        () => {
          if (database.isOpen) database.close();
        },
        () => removeTestDirectory(directory),
      ]) {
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
