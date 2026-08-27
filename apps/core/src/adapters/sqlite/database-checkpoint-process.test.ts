import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { databaseCheckpointEntrypoint } from '../../composition/paths.js';
import { openDatabase as openBaselineDatabase } from './database.js';
import {
  checkpointDatabaseFileOnWindows,
  type DatabaseCheckpointResult,
  databaseCheckpointComplete,
  observeDatabaseCheckpointProcess,
  parseDatabaseCheckpointResult,
} from './database-checkpoint-process.js';
import { WindowsDatabaseChildUnreapedError, windowsDatabaseSourceIdentity } from './database-child-process-supervisor.js';
import { openWindowsDatabase as openDatabase, WindowsSqliteDatabase } from './windows-sqlite-database.js';

const LARGE_WAL_PAYLOAD_BYTES = 18 * 1024 * 1024;

function removeTestDirectory(directory: string): void {
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function readCheckpointedMain<T>(sourcePath: string, read: (snapshot: Database.Database) => T): T {
  const snapshotPath = `${sourcePath}.checkpoint-proof`;
  copyFileSync(sourcePath, snapshotPath);
  const snapshot = new Database(toNamespacedPath(snapshotPath), { readonly: true, fileMustExist: true });
  try {
    return read(snapshot);
  } finally {
    snapshot.close();
    rmSync(snapshotPath, { force: true });
  }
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
    resolve = resolvePromise;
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

class FakeCheckpointChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn(() => true);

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
  duplicate.emit('message', checkpointMessage(0, 0, 0));
  duplicate.emit('message', checkpointMessage(1, 1, 0));
  expect(duplicate.kill).toHaveBeenCalledOnce();
  duplicate.close(0);
  await expect(duplicateResult).rejects.toThrow('SQLITE_CHECKPOINT_PROCESS_PROTOCOL_INVALID');

  const missing = new FakeCheckpointChild();
  const missingResult = observeDatabaseCheckpointProcess(missing as unknown as ChildProcess, 'PASSIVE', 1_000);
  missing.close(0);
  await expect(missingResult).rejects.toThrow('SQLITE_CHECKPOINT_PROCESS_FAILED: 0');

  const exact = new FakeCheckpointChild();
  const exactResult = observeDatabaseCheckpointProcess(exact as unknown as ChildProcess, 'PASSIVE', 1_000);
  exact.emit('message', checkpointMessage(0, 0, 0));
  exact.close(0);
  await expect(exactResult).resolves.toEqual(checkpointResult());
  expect(exact.kill).not.toHaveBeenCalled();
});

it('does not report a timed-out checkpoint child as settled until close is observed', async () => {
  vi.useFakeTimers();
  try {
    const child = new FakeCheckpointChild();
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
    vi.useRealTimers();
  }
});

it('returns a bounded fail-closed receipt while preserving the late checkpoint reap fence', async () => {
  vi.useFakeTimers();
  try {
    const child = new FakeCheckpointChild();
    const observed = observeDatabaseCheckpointProcess(child as unknown as ChildProcess, 'PASSIVE', 10, 50);
    const outcome = observed.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60);

    const error = await outcome;
    expect(error).toBeInstanceOf(WindowsDatabaseChildUnreapedError);
    expect(error).toMatchObject({ message: 'SQLITE_CHECKPOINT_PROCESS_UNREAPED' });
    let reaped = false;
    void (error as WindowsDatabaseChildUnreapedError).settlement.then(() => {
      reaped = true;
    });
    await Promise.resolve();
    expect(reaped).toBe(false);

    child.close(0);
    await Promise.resolve();
    expect(reaped).toBe(true);
  } finally {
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

it.runIf(process.platform === 'win32')('reaps a normal checkpoint child after its sole IPC result', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-ipc-normal-'));
  const path = join(directory, 'writer.db');
  const database = openDatabase(path, 5_000);
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.run('INSERT INTO payload VALUES (1)');
    const result = await checkpointDatabaseFileOnWindows(path, 0, 'PASSIVE');
    expect(result).toMatchObject({ busy: 0, journalMode: 'wal', synchronous: 2 });
  } finally {
    if (database.isOpen) database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('reaps a checkpoint entrypoint when its parent disconnects before a result', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-ipc-disconnect-'));
  const path = join(directory, 'writer.db');
  const database = openDatabase(path, 5_000);
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    const identity = windowsDatabaseSourceIdentity(path);
    const child = spawn(process.execPath, [databaseCheckpointEntrypoint, identity.path, identity.dev.toString(), identity.ino.toString(), '0', 'PASSIVE'], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    });
    const exited = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    child.disconnect();
    await expect(exited).resolves.toEqual({ code: 70, signal: null });
  } finally {
    if (database.isOpen) database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('rejects an extra checkpoint entrypoint argument before opening the database', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-extra-argument-'));
  const path = join(directory, 'writer.db');
  const database = openDatabase(path, 5_000);
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    const identity = windowsDatabaseSourceIdentity(path);
    const child = spawn(
      process.execPath,
      [databaseCheckpointEntrypoint, identity.path, identity.dev.toString(), identity.ino.toString(), '0', 'PASSIVE', 'EXTRA'],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true },
    );
    await expect(
      new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
        child.once('close', (code, signal) => resolve({ code, signal }));
      }),
    ).resolves.toEqual({ code: 64, signal: null });
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it('preserves the baseline mutating iterator behavior', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-sqlite-mutating-iterator-'));
  const database = openBaselineDatabase(join(directory, 'writer.db'), 1_000);
  try {
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.exec('INSERT INTO payload VALUES (1), (2)');
    expect([...database.iterate<{ id: number }>('UPDATE payload SET id = id + 10 RETURNING id')]).toEqual([{ id: 11 }, { id: 12 }]);
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it('rejects an untrackable lazy mutating iterator at the Windows owner', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-windows-sqlite-mutating-iterator-'));
  const database = openDatabase(join(directory, 'writer.db'), 1_000);
  try {
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.exec('INSERT INTO payload VALUES (1), (2)');
    expect(() => [...database.iterate('UPDATE payload SET id = id + 10 RETURNING id')]).toThrow('SQLITE_MUTATING_ITERATOR_REJECTED');
    expect(database.all('SELECT id FROM payload ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('reports a bounded incomplete fence after two valid zero-progress checkpoints', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-reader-'));
  const path = join(directory, 'writer.db');
  const database = openDatabase(path, 5_000);
  let reader: Database.Database | undefined;
  let drained = false;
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

    const partial = await checkpointDatabaseFileOnWindows(path, 5_000, 'PASSIVE');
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
  } finally {
    if (reader?.open) {
      if (reader.inTransaction) reader.exec('ROLLBACK');
      reader.close();
    }
    if (database.isOpen) {
      if (!drained) await database.drainWriteAheadLogCheckpoint();
      database.close();
    }
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('publishes writes completed before automatic checkpoint admission', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-empty-startup-'));
  const path = join(directory, 'writer.db');
  const database = openDatabase(path, 5_000);
  let drained = false;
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
  } finally {
    if (database.isOpen) {
      if (!drained) await database.drainWriteAheadLogCheckpoint();
      database.close();
    }
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('does not manufacture startup work without a frame-bearing inherited WAL', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-no-startup-work-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  const modes: Array<'PASSIVE' | 'TRUNCATE'> = [];
  const database = new WindowsSqliteDatabase(driver, {
    checkpointFile: vi.fn(async (_path, _timeout, mode) => {
      modes.push(mode);
      return checkpointResult();
    }),
  });
  try {
    database.enableWriteAheadLog();
    database.enableAutomaticWriteAheadLogCheckpoints();
    await database.waitForWriteAheadLogCheckpoint();
    expect(modes).toEqual([]);
    await database.drainWriteAheadLogCheckpoint();
    expect(modes).toEqual(['TRUNCATE']);
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')(
  'automatically checkpoints run, mutating get/all, and the outer transaction commit',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-automatic-'));
    const path = join(directory, 'writer.db');
    const database = openDatabase(path, 5_000);
    let drained = false;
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
    } finally {
      if (database.isOpen) {
        if (!drained) await database.drainWriteAheadLogCheckpoint();
        database.close();
      }
      removeTestDirectory(directory);
    }
  },
  15_000,
);

it.runIf(process.platform === 'win32')('publishes writes preserved before OR FAIL and multi-statement exec exceptions', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-exception-write-'));
  const path = join(directory, 'writer.db');
  const database = openDatabase(path, 5_000);
  let drained = false;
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
  } finally {
    if (database.isOpen) {
      if (!drained) await database.drainWriteAheadLogCheckpoint();
      database.close();
    }
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('drain settles a deferred small write before authorizing close', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-deferred-drain-'));
  const path = join(directory, 'writer.db');
  const database = openDatabase(path, 5_000);
  let drained = false;
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    database.checkpointWriteAheadLog();
    database.enableAutomaticWriteAheadLogCheckpoints();
    database.run('INSERT INTO payload VALUES (?, ?)', 1, 'deferred');

    await database.drainWriteAheadLogCheckpoint();
    drained = true;
    expect(statSync(`${path}-wal`).size).toBe(0);
    expect(readCheckpointedMain(path, (snapshot) => snapshot.prepare('SELECT value FROM payload WHERE id = 1').get())).toEqual({ value: 'deferred' });
    expect(database.closeRetiredWriteAheadLog()).toMatchObject({
      kind: 'WINDOWS_SQLITE_CLOSED_WAL',
      checkpointOutcome: 'DRAINED',
      writeGeneration: 2n,
      checkpointedWriteGeneration: 2n,
    });
  } finally {
    if (database.isOpen) {
      if (!drained) await database.drainWriteAheadLogCheckpoint();
      database.close();
    }
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('registers a frame-bearing WAL inherited before open', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-inherited-'));
  const path = join(directory, 'writer.db');
  const seed = new Database(toNamespacedPath(path));
  let reader: Database.Database | undefined;
  let database: ReturnType<typeof openDatabase> | undefined;
  let drained = false;
  try {
    seed.pragma('journal_mode = WAL');
    seed.pragma('synchronous = FULL');
    seed.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    seed.prepare('INSERT INTO payload VALUES (?, ?)').run(1, 'before');
    seed.pragma('wal_checkpoint(TRUNCATE)');

    reader = new Database(toNamespacedPath(path), { readonly: true, fileMustExist: true });
    reader.pragma('query_only = ON');
    reader.exec('BEGIN');
    expect(reader.prepare('SELECT value FROM payload WHERE id = 1').get()).toEqual({ value: 'before' });
    seed.prepare('UPDATE payload SET value = ? WHERE id = 1').run('inherited');
    seed.close();
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(32);

    database = openDatabase(path, 5_000);
    database.enableWriteAheadLog();
    database.enableAutomaticWriteAheadLogCheckpoints();
    reader.exec('ROLLBACK');
    reader.close();
    reader = undefined;
    await database.waitForWriteAheadLogCheckpoint();
    expect(readCheckpointedMain(path, (snapshot) => snapshot.prepare('SELECT value FROM payload WHERE id = 1').get())).toEqual({ value: 'inherited' });

    await database.drainWriteAheadLogCheckpoint();
    drained = true;
    database.close();
  } finally {
    if (seed.open) seed.close();
    if (reader?.open) {
      if (reader.inTransaction) reader.exec('ROLLBACK');
      reader.close();
    }
    if (database?.isOpen) {
      if (!drained) await database.drainWriteAheadLogCheckpoint();
      database.close();
    }
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('keeps writes fenced after a failed drain and permits an idempotent retry', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-drain-retry-'));
  const path = join(directory, 'writer.db');
  const database = openDatabase(path, 100);
  let reader: Database.Database | undefined;
  let drained = false;
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY, value BLOB NOT NULL)');
    database.run('INSERT INTO payload VALUES (?, ?)', 1, Buffer.from('before'));
    database.checkpointWriteAheadLog();

    reader = new Database(toNamespacedPath(path), { readonly: true, fileMustExist: true, timeout: 100 });
    reader.pragma('query_only = ON');
    reader.exec('BEGIN');
    reader.prepare('SELECT value FROM payload WHERE id = 1').get();
    database.run('UPDATE payload SET value = ? WHERE id = 1', Buffer.alloc(LARGE_WAL_PAYLOAD_BYTES, 0x71));

    await expect(database.drainWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_CHECKPOINT_BURST_EXHAUSTED');
    expect(() => database.run('UPDATE payload SET value = ? WHERE id = 1', Buffer.from('forbidden'))).toThrow('SQLITE_CHECKPOINT_RECOVERY_REQUIRED');

    reader.exec('ROLLBACK');
    reader.close();
    reader = undefined;
    await database.drainWriteAheadLogCheckpoint();
    await database.drainWriteAheadLogCheckpoint();
    drained = true;
    expect(statSync(`${path}-wal`).size).toBe(0);
    database.close();
  } finally {
    if (reader?.open) {
      if (reader.inTransaction) reader.exec('ROLLBACK');
      reader.close();
    }
    if (database.isOpen) {
      if (!drained) {
        try {
          await database.drainWriteAheadLogCheckpoint();
        } catch {
          // Preserve the primary assertion; the held reader is closed above.
        }
      }
      database.close();
    }
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('closes a retired quiesced handle only through a recoverable closed-WAL receipt', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-quiesced-close-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') =>
    mode === 'PASSIVE' ? checkpointResult(0, 1, 0) : checkpointResult(),
  );
  const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.enableAutomaticWriteAheadLogCheckpoints();
    database.run('INSERT INTO payload VALUES (1)');

    await expect(database.drainWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_CHECKPOINT_BURST_EXHAUSTED');
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(() => database.run('INSERT INTO payload VALUES (2)')).toThrow('SQLITE_CHECKPOINT_RECOVERY_REQUIRED');
    expect(() => database.close()).toThrow('SQLITE_CHECKPOINT_ACTIVE_ON_CLOSE');
    expect(database.closeRetiredWriteAheadLog()).toMatchObject({
      kind: 'WINDOWS_SQLITE_CLOSED_WAL',
      checkpointOutcome: 'QUIESCED',
      writeGeneration: 2n,
      checkpointedWriteGeneration: 0n,
    });
  } finally {
    if (database.isOpen) database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('freezes the identity of every recoverable WAL member when a real reader blocks retirement', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-physical-receipt-'));
  const path = join(directory, 'writer.db');
  const database = openDatabase(path, 100);
  let reader: Database.Database | undefined;
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    database.run('INSERT INTO payload VALUES (?, ?)', 1, 'before');
    database.checkpointWriteAheadLog();

    reader = new Database(toNamespacedPath(path), { readonly: true, fileMustExist: true, timeout: 100 });
    reader.pragma('query_only = ON');
    reader.exec('BEGIN');
    expect(reader.prepare('SELECT value FROM payload WHERE id = 1').get()).toEqual({ value: 'before' });
    database.run('UPDATE payload SET value = ? WHERE id = 1', 'after');

    await expect(database.drainWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_CHECKPOINT_BURST_EXHAUSTED');
    const receipt = database.closeRetiredWriteAheadLog();
    expect(receipt).toMatchObject({
      kind: 'WINDOWS_SQLITE_CLOSED_WAL',
      checkpointOutcome: 'QUIESCED',
      databasePath: toNamespacedPath(path),
    });
    expect(Object.isFrozen(receipt)).toBe(true);
    expect(Object.isFrozen(receipt.physicalFiles)).toBe(true);
    expect(receipt.physicalFiles.map(({ path: member }) => member)).toEqual([
      toNamespacedPath(path),
      `${toNamespacedPath(path)}-wal`,
      `${toNamespacedPath(path)}-shm`,
    ]);
    for (const member of receipt.physicalFiles) {
      expect(Object.isFrozen(member)).toBe(true);
      expect(member).toMatchObject({ device: expect.any(BigInt), inode: expect.any(BigInt), bytes: expect.any(BigInt) });
      expect(member.bytes).toBeGreaterThan(0n);
    }

    reader.exec('ROLLBACK');
    reader.close();
    reader = undefined;
    const recovered = new Database(toNamespacedPath(path), { fileMustExist: true });
    try {
      expect(recovered.prepare('SELECT value FROM payload WHERE id = 1').get()).toEqual({ value: 'after' });
    } finally {
      recovered.close();
    }
  } finally {
    if (reader?.open) {
      if (reader.inTransaction) reader.exec('ROLLBACK');
      reader.close();
    }
    if (database.isOpen) {
      try {
        database.closeRetiredWriteAheadLog();
      } catch {
        // The assertion path retains the primary failure; process exit is not used as cleanup.
      }
    }
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('does not respawn a child from retained WAL file size without a new write generation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-'));
  const databaseRoot = join(directory, ...Array.from({ length: 12 }, () => 'checkpoint-database-owner'));
  mkdirSync(databaseRoot, { recursive: true });
  const path = join(databaseRoot, 'writer.db');
  expect(path.length).toBeGreaterThan(260);
  const database = openDatabase(path, 5_000);
  let drained = false;
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY, value BLOB NOT NULL)');
    database.enableAutomaticWriteAheadLogCheckpoints();

    database.transaction(() => {
      for (let index = 0; index < 20; index += 1) database.run('INSERT INTO payload VALUES (?, ?)', index, Buffer.alloc(1024 * 1024, index));
    });
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(16 * 1024 * 1024);
    await database.waitForWriteAheadLogCheckpoint();
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(16 * 1024 * 1024);

    await database.waitForWriteAheadLogCheckpoint();
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(16 * 1024 * 1024);
    await database.drainWriteAheadLogCheckpoint();
    drained = true;
    expect(statSync(`${path}-wal`).size).toBe(0);
    expect(database.get('SELECT COUNT(*) AS count FROM payload')).toEqual({ count: 20 });
  } finally {
    if (!drained) await database.drainWriteAheadLogCheckpoint();
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('publishes only an outer committed transaction generation and discards nested rollback writes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-rollback-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  const modes: Array<'PASSIVE' | 'TRUNCATE'> = [];
  const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
    modes.push(mode);
    return checkpointResult();
  });
  const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.checkpointWriteAheadLog();
    database.enableAutomaticWriteAheadLogCheckpoints();

    expect(() => database.run('INSERT OR ROLLBACK INTO payload VALUES (20), (20)')).toThrow();
    expect(() => database.get('INSERT OR ROLLBACK INTO payload VALUES (21), (21) RETURNING id')).toThrow();
    expect(() => database.all('INSERT OR ROLLBACK INTO payload VALUES (22), (22) RETURNING id')).toThrow();
    expect(() => database.exec('INSERT OR ROLLBACK INTO payload VALUES (23), (23)')).toThrow();
    expect(() => database.exec('THIS IS NOT SQL')).toThrow();
    expect(database.all('SELECT id FROM payload')).toEqual([]);
    await database.waitForWriteAheadLogCheckpoint();
    expect(modes).toEqual([]);

    expect(() =>
      database.transaction(() => {
        database.run('INSERT INTO payload VALUES (1)');
        throw new Error('OUTER_ROLLBACK');
      }),
    ).toThrow('OUTER_ROLLBACK');
    await database.waitForWriteAheadLogCheckpoint();
    expect(modes).toEqual([]);

    database.transaction(() => {
      database.run('INSERT INTO payload VALUES (1)');
      expect(() =>
        database.transaction(() => {
          database.run('INSERT INTO payload VALUES (2)');
          throw new Error('NESTED_ROLLBACK');
        }),
      ).toThrow('NESTED_ROLLBACK');
      database.run('INSERT INTO payload VALUES (3)');
    });
    await vi.waitFor(() => expect(modes).toEqual(['PASSIVE']), { timeout: 2_000 });
    await database.waitForWriteAheadLogCheckpoint();

    expect(modes).toEqual(['PASSIVE']);
    expect(database.all('SELECT id FROM payload ORDER BY id')).toEqual([{ id: 1 }, { id: 3 }]);
    await database.drainWriteAheadLogCheckpoint();
    expect(modes).toEqual(['PASSIVE', 'TRUNCATE']);
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('aborts the adapter transaction after implicit SQLite rollback and publishes only the next real commit', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-implicit-rollback-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  const modes: Array<'PASSIVE' | 'TRUNCATE'> = [];
  const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
    modes.push(mode);
    return checkpointResult();
  });
  const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
  try {
    database.enableWriteAheadLog();
    database.exec(`
      CREATE TABLE payload (id INTEGER PRIMARY KEY);
      CREATE TRIGGER rollback_payload BEFORE INSERT ON payload
      WHEN NEW.id = 99 BEGIN SELECT RAISE(ROLLBACK, 'trigger rollback'); END;
    `);
    database.checkpointWriteAheadLog();
    database.enableAutomaticWriteAheadLogCheckpoints();

    expect(() =>
      database.transaction(() => {
        database.run('INSERT INTO payload VALUES (1)');
        expect(() => database.run('INSERT OR ROLLBACK INTO payload VALUES (1)')).toThrow();
        expect(() => database.run('INSERT INTO payload VALUES (2)')).toThrow('SQLITE_TRANSACTION_ABORTED');
      }),
    ).toThrow('SQLITE_TRANSACTION_ABORTED');
    expect(database.all('SELECT id FROM payload')).toEqual([]);

    expect(() =>
      database.transaction(() => {
        expect(() => database.run('INSERT INTO payload VALUES (99)')).toThrow();
        expect(() => database.run('INSERT INTO payload VALUES (3)')).toThrow('SQLITE_TRANSACTION_ABORTED');
      }),
    ).toThrow('SQLITE_TRANSACTION_ABORTED');
    expect(database.all('SELECT id FROM payload')).toEqual([]);

    expect(() =>
      database.transaction(() => {
        database.run('INSERT INTO payload VALUES (10)');
        expect(() =>
          database.transaction(() => {
            database.run('INSERT INTO payload VALUES (11)');
            expect(() => database.run('INSERT OR ROLLBACK INTO payload VALUES (11)')).toThrow();
            expect(() => database.run('INSERT INTO payload VALUES (12)')).toThrow('SQLITE_TRANSACTION_ABORTED');
          }),
        ).toThrow();
        expect(() => database.run('INSERT INTO payload VALUES (13)')).toThrow('SQLITE_TRANSACTION_ABORTED');
      }),
    ).toThrow('SQLITE_TRANSACTION_ABORTED');
    expect(database.all('SELECT id FROM payload')).toEqual([]);
    await database.waitForWriteAheadLogCheckpoint();
    expect(modes).toEqual([]);

    database.run('INSERT INTO payload VALUES (4)');
    await database.waitForWriteAheadLogCheckpoint();
    expect(modes).toEqual(['PASSIVE']);
    expect(database.all('SELECT id FROM payload')).toEqual([{ id: 4 }]);
    await database.drainWriteAheadLogCheckpoint();
    expect(modes).toEqual(['PASSIVE', 'TRUNCATE']);
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('retains successful runMany rows across a later statement failure and admits a subsequent write', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-run-many-failure-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  const modes: Array<'PASSIVE' | 'TRUNCATE'> = [];
  const database = new WindowsSqliteDatabase(driver, {
    checkpointFile: vi.fn(async (_path, _timeout, mode) => {
      modes.push(mode);
      return checkpointResult();
    }),
  });
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.checkpointWriteAheadLog();
    database.enableAutomaticWriteAheadLogCheckpoints();

    database.transaction(() => {
      expect(() => database.runMany('INSERT INTO payload VALUES (?)', [[1], [2], [2], [3]])).toThrow();
    });
    await database.waitForWriteAheadLogCheckpoint();
    expect(database.all('SELECT id FROM payload ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
    expect(modes).toEqual(['PASSIVE']);

    database.run('INSERT INTO payload VALUES (4)');
    await database.waitForWriteAheadLogCheckpoint();
    expect(database.all('SELECT id FROM payload ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }, { id: 4 }]);
    expect(modes).toEqual(['PASSIVE', 'PASSIVE']);

    expect(() => database.run('INSERT INTO payload VALUES (4)')).toThrow();
    await database.waitForWriteAheadLogCheckpoint();
    expect(modes).toEqual(['PASSIVE', 'PASSIVE']);
    await database.drainWriteAheadLogCheckpoint();
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('rejects checkpoint barriers inside an active transaction without losing its committed generation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-active-transaction-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  const database = new WindowsSqliteDatabase(driver, { checkpointFile: vi.fn(async () => checkpointResult()) });
  let waitDuringTransaction!: Promise<void>;
  let drainDuringTransaction!: Promise<void>;
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.checkpointWriteAheadLog();
    database.enableAutomaticWriteAheadLogCheckpoints();

    database.transaction(() => {
      database.run('INSERT INTO payload VALUES (1)');
      waitDuringTransaction = database.waitForWriteAheadLogCheckpoint();
      drainDuringTransaction = database.drainWriteAheadLogCheckpoint();
      expect(() => database.checkpointWriteAheadLog()).toThrow('SQLITE_CHECKPOINT_DURING_TRANSACTION');
      expect(() => database.close()).toThrow('SQLITE_CHECKPOINT_DURING_TRANSACTION');
    });
    await expect(waitDuringTransaction).rejects.toThrow('SQLITE_CHECKPOINT_DURING_TRANSACTION');
    await expect(drainDuringTransaction).rejects.toThrow('SQLITE_CHECKPOINT_DURING_TRANSACTION');
    await database.waitForWriteAheadLogCheckpoint();
    expect(database.all('SELECT id FROM payload')).toEqual([{ id: 1 }]);
    await database.drainWriteAheadLogCheckpoint();
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('rolls back an explicit async transaction and fences its continuation until settlement', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-async-transaction-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  const database = new WindowsSqliteDatabase(driver, { checkpointFile: vi.fn(async () => checkpointResult()) });
  const release = deferred<void>();
  let asyncOperation!: Promise<void>;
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
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('forces explicit wait and drain generations without the background quiet delay', async () => {
  vi.useFakeTimers();
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-force-due-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  const passiveStarted = [deferred<void>(), deferred<void>()];
  const passiveResult = [deferred<DatabaseCheckpointResult>(), deferred<DatabaseCheckpointResult>()];
  const truncateStarted = deferred<void>();
  const truncateResult = deferred<DatabaseCheckpointResult>();
  const modes: Array<'PASSIVE' | 'TRUNCATE'> = [];
  let passiveCalls = 0;
  const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
    modes.push(mode);
    if (mode === 'TRUNCATE') {
      truncateStarted.resolve();
      return truncateResult.promise;
    }
    const call = passiveCalls;
    passiveCalls += 1;
    passiveStarted[call]?.resolve();
    return passiveResult[call]?.promise ?? checkpointResult();
  });
  const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.checkpointWriteAheadLog();
    database.enableAutomaticWriteAheadLogCheckpoints();

    database.run('INSERT INTO payload VALUES (1)');
    await Promise.resolve();
    expect(checkpoint).not.toHaveBeenCalled();
    const wait = database.waitForWriteAheadLogCheckpoint();
    await passiveStarted[0]!.promise;
    expect(modes).toEqual(['PASSIVE']);
    passiveResult[0]!.resolve(checkpointResult());
    await wait;

    database.run('INSERT INTO payload VALUES (2)');
    await Promise.resolve();
    const drain = database.drainWriteAheadLogCheckpoint();
    await passiveStarted[1]!.promise;
    expect(modes).toEqual(['PASSIVE', 'PASSIVE']);
    passiveResult[1]!.resolve(checkpointResult());
    await truncateStarted.promise;
    expect(modes).toEqual(['PASSIVE', 'PASSIVE', 'TRUNCATE']);
    truncateResult.resolve(checkpointResult());
    await drain;
  } finally {
    database.close();
    removeTestDirectory(directory);
    vi.useRealTimers();
  }
});

it.runIf(process.platform === 'win32')('wait completes its invocation generation while writes arriving during the child stay pending', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-fence-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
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
    await firstStarted.promise;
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
    await secondStarted.promise;
    await Promise.resolve();
    expect(newerFenceSettled).toBe(false);
    secondResult.resolve(checkpointResult());
    await newerFence;
    expect(newerFenceSettled).toBe(true);
    expect(passiveCalls).toBe(2);
    await database.drainWriteAheadLogCheckpoint();
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('drain settles the completed generation promise before taking the truncate owner', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-drain-settlement-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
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
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.enableAutomaticWriteAheadLogCheckpoints();
    database.run('INSERT INTO payload VALUES (1)');
    const fence = database.waitForWriteAheadLogCheckpoint();
    await passiveStarted.promise;
    passiveResult.resolve(checkpointResult());
    await fence;

    await database.drainWriteAheadLogCheckpoint();
    expect(calls.map(({ mode }) => mode)).toEqual(['PASSIVE', 'TRUNCATE']);
    expect(calls.at(-1)).toEqual({ timeoutMs: 0, mode: 'TRUNCATE' });
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('retries one failed child, retains the newest generation, and requires observation before recovery', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-retry-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  const firstStarted = deferred<void>();
  const firstResult = deferred<DatabaseCheckpointResult>();
  const firstFailure = new Error('FIRST_CHECKPOINT_FAILURE');
  const secondFailure = new Error('SECOND_CHECKPOINT_FAILURE');
  let passiveCalls = 0;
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
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.enableAutomaticWriteAheadLogCheckpoints();
    database.run('INSERT INTO payload VALUES (1)');
    const failedFence = database.waitForWriteAheadLogCheckpoint();
    await firstStarted.promise;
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
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('bounds an incomplete then thrown checkpoint burst at two children', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-mixed-failure-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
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
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('bounds a thrown then incomplete checkpoint retry at two children', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-reverse-mixed-failure-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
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
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('keeps database close fenced until a timed-out checkpoint child is actually reaped', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-unreaped-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  const settlement = deferred<void>();
  let passiveCalls = 0;
  const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
    if (mode === 'TRUNCATE') return checkpointResult();
    passiveCalls += 1;
    if (passiveCalls === 1) {
      throw new WindowsDatabaseChildUnreapedError('CHECKPOINT', settlement.promise, new Error('SQLITE_CHECKPOINT_PROCESS_TIMEOUT'));
    }
    return checkpointResult();
  });
  const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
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
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('keeps a quiesced database close fenced solely by an unreaped drain child', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-unreaped-drain-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  const settlement = deferred<void>();
  const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
    if (mode === 'TRUNCATE') {
      throw new WindowsDatabaseChildUnreapedError('CHECKPOINT', settlement.promise, new Error('SQLITE_CHECKPOINT_PROCESS_TIMEOUT'));
    }
    return checkpointResult();
  });
  const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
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
    if (!closed) {
      settlement.resolve(undefined);
      await settlement.promise;
      await Promise.resolve();
      database.closeRetiredWriteAheadLog();
    }
    removeTestDirectory(directory);
  }
});
