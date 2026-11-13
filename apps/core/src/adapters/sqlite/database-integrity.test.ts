import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { runBoundedChildProcess } from '../../composition/bounded-child-process.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { TestProcessResourceOwner } from '../../test-support/test-process-resource-owner.js';
import { openDatabase, openTransientScratchDatabase, SqliteDatabase } from './database.js';
import {
  DATABASE_INTEGRITY_CHECK_DEADLINE_MS,
  DatabaseIntegrityChildUnreapedError,
  databaseFileIntegrityOk,
  databaseIntegrityCheckDeadlineMs,
  pendingDatabaseChildren,
} from './database-integrity.js';
import { openWindowsDatabase, openWindowsTransientScratchDatabase } from './windows-sqlite-database.js';

function closeOpenDatabase(database: SqliteDatabase | undefined): void {
  if (database?.isOpen === true) database.close();
}

describe('databaseFileIntegrityOk', () => {
  const options = () => ({ deadlineMs: DATABASE_INTEGRITY_CHECK_DEADLINE_MS, signal: new AbortController().signal });

  it('retains a real integrity process after unconfirmed termination until its actual close', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-integrity-late-close-'));
    const path = join(directory, 'valid.db');
    const preload = join(directory, 'hold-reader.mjs');
    const db = openDatabase(path, 1_000);
    const resources = new TestProcessResourceOwner();
    let child: ChildProcess | undefined;
    let kill: ChildProcess['kill'] | undefined;
    let ready = false;
    try {
      db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)');
      db.close();
      writeFileSync(
        preload,
        "import { openSync } from 'node:fs'; globalThis.heldFile = openSync(process.argv[2], 'r'); " +
          "process.stdout.write('READER_READY'); setInterval(() => {}, 1000);",
        { mode: 0o600 },
      );
      const failure = await databaseFileIntegrityOk(path, {
        ...options(),
        runChildProcess: (input) =>
          runBoundedChildProcess(
            { ...input, deadlineMs: 300, terminationConfirmationMs: 30 },
            {
              spawn: (command, args, spawnOptions) => {
                child = resources.trackChild(spawn(command, ['--import', preload, ...args], spawnOptions));
                kill = child.kill.bind(child);
                child.kill = () => true;
                child.stdout!.on('data', (chunk: Buffer) => {
                  if (chunk.toString().includes('READER_READY')) ready = true;
                });
                return child;
              },
            },
          ),
      }).catch((error: unknown) => error);
      expect(ready).toBe(true);
      expect(failure).toBeInstanceOf(DatabaseIntegrityChildUnreapedError);
      if (!(failure instanceof DatabaseIntegrityChildUnreapedError) || child === undefined || kill === undefined)
        throw new Error('expected real retained child');
      expect(failure.pid).toBe(child.pid);
      expect(failure.terminationConfirmed).toBe(false);
      expect(statSync(path).size).toBeGreaterThan(0);
      child.kill = kill;
      kill('SIGKILL');
      await failure.settlement;
      expect(failure.terminationConfirmed).toBe(true);
    } finally {
      if (child !== undefined && kill !== undefined) child.kill = kill;
      await resources.close();
      if (db.isOpen) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('preserves an unconfirmed reader through cyclic causal errors until its exact close', async () => {
    let close!: () => void;
    const settlement = new Promise<void>((resolve) => {
      close = resolve;
    });
    const runChildProcess = vi.fn(async () => ({ status: 'TERMINATION_UNCONFIRMED', reason: 'TIMEOUT', pid: 4261, settlement }) as const);
    const error = await databaseFileIntegrityOk('owned-staging.db', { ...options(), runChildProcess }).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(DatabaseIntegrityChildUnreapedError);
    if (!(error instanceof DatabaseIntegrityChildUnreapedError)) throw new Error('expected exact reader');
    expect(error).toMatchObject({ databasePath: 'owned-staging.db', pid: 4261, databaseFileRollbackSafe: false, terminationConfirmed: false });
    expect(runChildProcess).toHaveBeenCalledWith(expect.objectContaining({ retainOnUnconfirmedTermination: true }));
    const aggregate = new AggregateError([error, error], 'outer failure');
    aggregate.cause = aggregate;
    expect(pendingDatabaseChildren(aggregate)).toEqual([error]);
    close();
    await error.settlement;
    expect(error.terminationConfirmed).toBe(true);
    expect(pendingDatabaseChildren(aggregate)).toEqual([]);
  });

  it('validates a SQLite file outside the Core event loop', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-integrity-'));
    const path = join(directory, 'valid.db');
    let db: SqliteDatabase | undefined;
    try {
      expect(() => {
        db = openDatabase(path, 1_000);
      }).not.toThrow();
      expect(db).toBeDefined();
      if (db === undefined) return;
      expect(db.pragmaValue<number>('cache_size')).toBe(-64 * 1024);
      expect(db.pragmaValue<number>('temp_store')).toBe(2);
      db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)');
      expect(await databaseFileIntegrityOk(path, options())).toBe(true);
    } finally {
      runAllCleanups('database integrity fixture cleanup failed', [() => closeOpenDatabase(db), () => rmSync(directory, { recursive: true, force: true })]);
    }
  });

  it('rejects a non-SQLite file without exposing its bytes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-integrity-'));
    const path = join(directory, 'invalid.db');
    try {
      writeFileSync(path, 'not a sqlite database', { mode: 0o600 });
      expect(await databaseFileIntegrityOk(path, options())).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'win32')('scales the bounded deadline with Windows full-file work above 2 GiB', () => {
    const gib = 1024 ** 3;
    expect(databaseIntegrityCheckDeadlineMs(1)).toBe(30_000);
    expect(databaseIntegrityCheckDeadlineMs(2 * gib)).toBe(30_000);
    expect(databaseIntegrityCheckDeadlineMs(2 * gib + 1)).toBe(60_000);
    expect(databaseIntegrityCheckDeadlineMs(8 * gib)).toBe(120_000);
  });

  it('forwards the caller deadline and cancellation signal to the bounded child owner', async () => {
    const controller = new AbortController();
    controller.abort();
    const runChildProcess = vi.fn(async () => ({ status: 'ABORTED', terminationConfirmed: true }) as const);

    await expect(
      databaseFileIntegrityOk('not-opened.db', {
        deadlineMs: 123,
        signal: controller.signal,
        runChildProcess,
      }),
    ).rejects.toThrow('SQLITE_INTEGRITY_CHECK_ABORTED');
    expect(runChildProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        deadlineMs: 123,
        signal: controller.signal,
        stdin: null,
        stdoutLimitBytes: 1024,
        stderrLimitBytes: 1024,
      }),
    );
  });

  it('maps spawn failure without exposing child output or the database path', async () => {
    await expect(
      databaseFileIntegrityOk('sensitive-name.db', {
        ...options(),
        runChildProcess: async () => ({ status: 'SPAWN_FAILED', reason: 'sensitive child detail' }),
      }),
    ).rejects.toThrow('SQLITE_INTEGRITY_CHECK_SPAWN_FAILED');
  });
});

describe('SQLite writer policy', () => {
  it('keeps direct pragma reads and transient scratch durability at the baseline policy', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-darwin-scratch-policy-'));
    const path = join(directory, 'scratch.db');
    let driver: Database.Database | undefined;
    let scratch: SqliteDatabase | undefined;
    try {
      driver = new Database(':memory:');
      const direct = new SqliteDatabase(driver);
      driver.pragma('user_version = 7');
      const pragma = vi.spyOn(driver, 'pragma');
      const prepare = vi.spyOn(driver, 'prepare');
      writeFileSync(path, '');
      expect(direct.pragmaValue<number>('user_version')).toBe(7);
      expect(pragma).toHaveBeenCalledWith('user_version', { simple: true });
      expect(prepare).not.toHaveBeenCalled();
      scratch = openTransientScratchDatabase({ filePath: path, busyTimeoutMs: 1_000, maximumBytes: 1024 * 1024 });
      expect(scratch.pragmaValue<number>('synchronous')).toBe(2);
    } finally {
      runAllCleanups('transient scratch fixture cleanup failed', [
        () => driver?.close(),
        () => closeOpenDatabase(scratch),
        () => rmSync(directory, { recursive: true, force: true }),
      ]);
    }
  });

  it('keeps FULL durability, a bounded automatic interval and an explicit zero-baseline checkpoint', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-writer-policy-'));
    const path = join(directory, 'writer.db');
    let db: SqliteDatabase | undefined;
    const expectPolicy = () => {
      if (db === undefined) throw new Error('writer policy database was not initialized');
      const pageSize = db.pragmaValue<number>('page_size');
      expect(pageSize).toBe(4 * 1024);
      expect(db.pragmaValue<string>('journal_mode')).toBe('wal');
      expect(db.pragmaValue<number>('synchronous')).toBe(2);
      expect(db.pragmaValue<number>('wal_autocheckpoint')).toBe((12 * 1024 * 1024) / pageSize);
    };
    try {
      db = openDatabase(path, 1_000);
      const activeDatabase = db;
      activeDatabase.enableWriteAheadLog();
      activeDatabase.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)');
      activeDatabase.transaction(() => {
        activeDatabase.run('INSERT INTO sample VALUES (1)');
        expect(() =>
          activeDatabase.transaction(() => {
            activeDatabase.run('INSERT INTO sample VALUES (2)');
            throw new Error('ROLL_BACK_INNER');
          }),
        ).toThrow('ROLL_BACK_INNER');
        expect(activeDatabase.all('SELECT id FROM sample')).toEqual([{ id: 1 }]);
      });
      expectPolicy();
      expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
      db.checkpointWriteAheadLog();
      expect(statSync(`${path}-wal`).size).toBe(0);

      db.close();
      db = openDatabase(path, 1_000);
      db.enableWriteAheadLog();
      expectPolicy();
      expect(db.all('SELECT id FROM sample')).toEqual([{ id: 1 }]);
    } finally {
      runAllCleanups('writer policy fixture cleanup failed', [() => closeOpenDatabase(db), () => rmSync(directory, { recursive: true, force: true })]);
    }
  });

  it.runIf(process.platform === 'win32')('keeps Windows page geometry and explicit checkpoint ownership in the Windows adapter', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-windows-writer-policy-'));
    const databaseRoot = join(directory, ...Array.from({ length: 12 }, () => 'windows-database-owner'));
    const path = join(databaseRoot, 'writer.db');
    expect(path.length).toBeGreaterThan(260);
    let db: SqliteDatabase | undefined;
    try {
      mkdirSync(databaseRoot, { recursive: true });
      db = openWindowsDatabase(path, 1_000);
      db.enableWriteAheadLog();
      expect(db.pragmaValue<number>('page_size')).toBe(8 * 1024);
      expect(db.pragmaValue<number>('cache_size')).toBe(-128 * 1024);
      expect(db.pragmaValue<number>('synchronous')).toBe(2);
      expect(db.pragmaValue<number>('wal_autocheckpoint')).toBe(0);
      expect(db.pragmaValue<number>('temp_store')).toBe(2);
    } finally {
      runAllCleanups('Windows writer policy fixture cleanup failed', [() => closeOpenDatabase(db), () => rmSync(directory, { recursive: true, force: true })]);
    }
  });

  it.runIf(process.platform === 'win32')('preserves the page geometry of an existing Windows database', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-existing-page-size-'));
    const path = join(directory, 'existing.db');
    let seed: SqliteDatabase | undefined;
    let db: SqliteDatabase | undefined;
    try {
      writeFileSync(path, '');
      seed = openWindowsTransientScratchDatabase({ filePath: path, busyTimeoutMs: 1_000, maximumBytes: 1024 * 1024 });
      expect(seed.pragmaValue<number>('synchronous')).toBe(0);
      seed.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)');
      seed.close();
      db = openWindowsDatabase(path, 1_000);
      expect(db.pragmaValue<number>('page_size')).toBe(4 * 1024);
    } finally {
      runAllCleanups('existing Windows page-size fixture cleanup failed', [
        () => closeOpenDatabase(seed),
        () => closeOpenDatabase(db),
        () => rmSync(directory, { recursive: true, force: true }),
      ]);
    }
  });
});
