import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sealWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import type Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { directoryIdentity, reserveOwnerOnlyRegularFile } from '../../composition/fs-target-discipline.js';
import { databaseBackupEntrypoint } from '../../composition/paths.js';
import { cleanupAndRethrow, runAllCleanups } from '../../support/resource-cleanup.js';
import { TestProcessResourceOwner } from '../../test-support/test-process-resource-owner.js';
import { openDatabase as openBaselineDatabase, SqliteDatabase } from './database.js';
import { backupDatabaseFileOnWindows } from './database-backup-process.js';
import { DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS } from './database-child-process-entry-lifecycle.js';
import { WindowsDatabaseChildUnreapedError, windowsDatabaseSourceIdentity } from './database-child-process-supervisor.js';
import { openWindowsDatabase, WindowsSqliteDatabase } from './windows-sqlite-database.js';
import { windowsSqliteFileSetPaths } from './windows-sqlite-physical-files.js';

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    if (process.platform === 'win32') sealWindowsOwnerOnlyPath(directory, true);
    return directory;
  } catch (error) {
    cleanupAndRethrow(error, 'database backup temporary directory initialization failed', [() => removeTemporaryDirectory(directory)]);
  }
}

function removeTemporaryDirectory(directory: string): void {
  rmSync(directory, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 5 : 0, retryDelay: 100 });
}

function closeOpenDatabase(database: SqliteDatabase | undefined): void {
  if (database?.isOpen === true) database.close();
}

function cleanupDatabaseFixture(message: string, directory: string, databases: ReadonlyArray<SqliteDatabase | undefined>): void {
  runAllCleanups(message, [...databases.map((database) => () => closeOpenDatabase(database)), () => removeTemporaryDirectory(directory)]);
}

const TEST_CHILD_SETTLEMENT_DEADLINE_MS = DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS + 1_000;
const IPC_DISCONNECT_TEST_LIFECYCLE_DEADLINE_MS = TEST_CHILD_SETTLEMENT_DEADLINE_MS + 5_000;

function waitForChildSettlement(
  child: ChildProcess,
  deadlineMs = TEST_CHILD_SETTLEMENT_DEADLINE_MS,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const finish = (result: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | Error): void => {
      clearTimeout(timer);
      child.off('error', onError);
      child.off('exit', onSettlement);
      child.off('close', onSettlement);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const onError = (error: Error): void => finish(error);
    const onSettlement = (code: number | null, signal: NodeJS.Signals | null): void => finish({ code, signal });
    const timer = setTimeout(() => finish(new Error('test child settlement deadline expired')), deadlineMs);
    child.once('error', onError);
    child.once('exit', onSettlement);
    child.once('close', onSettlement);
  });
}

async function withOwnedTestChild<T>(create: () => ChildProcess, body: (child: ChildProcess) => Promise<T>): Promise<T> {
  const resources = new TestProcessResourceOwner();
  let primaryFailure: unknown;
  let primaryFailed = false;
  try {
    return await body(resources.trackChild(create()));
  } catch (error) {
    primaryFailed = true;
    primaryFailure = error;
    throw error;
  } finally {
    try {
      await resources.close();
    } catch (cleanupFailure) {
      if (primaryFailed) throw new AggregateError([primaryFailure, cleanupFailure], 'database backup child fixture cleanup failed');
      throw cleanupFailure;
    }
  }
}

function fakeLargeBackupDriver(sourcePath: string): { readonly driver: Database.Database; readonly isOpen: () => boolean } {
  writeFileSync(sourcePath, 'source');
  let open = true;
  return {
    driver: {
      name: sourcePath,
      get open() {
        return open;
      },
      prepare: vi.fn((sql: string) => ({
        readonly: true,
        reader: true,
        get: () => ({
          value: (
            {
              'PRAGMA page_size': 4096,
              'PRAGMA page_count': 4097,
              'PRAGMA busy_timeout': 1000,
            } as Record<string, number>
          )[sql],
        }),
      })),
      close: vi.fn(() => {
        open = false;
      }),
    } as unknown as Database.Database,
    isOpen: () => open,
  };
}

describe('SqliteDatabase backup', () => {
  it('returns a positive bounded page batch after reporting progress', async () => {
    const onProgress = vi.fn();
    let requestedPages: number | undefined;
    const driver = {
      name: ':memory:',
      prepare: vi.fn((sql: string) => ({
        readonly: true,
        reader: true,
        get: () => ({ value: { 'PRAGMA page_size': 4096, 'PRAGMA page_count': 4097, 'PRAGMA busy_timeout': 1000 }[sql] }),
      })),
      pragma: vi.fn(() => 4096),
      backup: vi.fn(
        async (
          _filePath: string,
          options: {
            progress: (progress: { totalPages: number; remainingPages: number }) => number;
          },
        ) => {
          requestedPages = options.progress({ totalPages: 32_768, remainingPages: 32_768 });
        },
      ),
    } as unknown as Database.Database;

    await new SqliteDatabase(driver).backup('/tmp/sapilume-backup-test.db', onProgress);

    expect(onProgress).toHaveBeenCalledWith({ totalPages: 32_768, remainingPages: 32_768 });
    expect(requestedPages).toBe(2_048);
  });

  it.runIf(process.platform === 'win32')('propagates a progress callback failure from the isolated large-snapshot process', async () => {
    const directory = temporaryDirectory('sapilume-sqlite-backup-callback-');
    let source: WindowsSqliteDatabase | undefined;
    try {
      source = openWindowsDatabase(join(directory, 'source.db'), 1_000);
      source.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value BLOB NOT NULL)');
      source.run('INSERT INTO sample (value) VALUES (zeroblob(17825792))');
      await expect(
        source.backup(join(directory, 'snapshot.db'), () => {
          throw new Error('EXPECTED_PROGRESS_FAILURE');
        }),
      ).rejects.toThrow('EXPECTED_PROGRESS_FAILURE');
    } finally {
      cleanupDatabaseFixture('backup progress callback fixture cleanup failed', directory, [source]);
    }
  });

  it.runIf(process.platform === 'win32')('writes only to the exact empty destination reserved by its caller', async () => {
    const directory = temporaryDirectory('sapilume-sqlite-backup-reserved-target-');
    let source: WindowsSqliteDatabase | undefined;
    const invalid = (detail: string): Error => new Error(`TEST_INVALID: ${detail}`);
    try {
      source = openWindowsDatabase(join(directory, 'source.db'), 1_000);
      source.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      source.run('INSERT INTO sample (value) VALUES (?)', 'reserved');
      const target = reserveOwnerOnlyRegularFile({
        parent: directoryIdentity(directory, invalid),
        leafName: 'snapshot.db',
        invalid,
      });

      await source.backupOwnedTarget(target);

      const snapshot = openWindowsDatabase(target.path, 1_000);
      try {
        expect(snapshot.get<{ value: string }>('SELECT value FROM sample WHERE id = 1')).toEqual({ value: 'reserved' });
      } finally {
        snapshot.close();
      }
    } finally {
      cleanupDatabaseFixture('reserved backup target fixture cleanup failed', directory, [source]);
    }
  });

  it.runIf(process.platform === 'win32')('rejects an existing destination without changing its bytes', async () => {
    const directory = temporaryDirectory('sapilume-sqlite-backup-existing-target-');
    let source: WindowsSqliteDatabase | undefined;
    const destinationPath = join(directory, 'snapshot.db');
    try {
      source = openWindowsDatabase(join(directory, 'source.db'), 1_000);
      source.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)');
      writeFileSync(destinationPath, 'foreign');

      await expect(source.backup(destinationPath)).rejects.toThrow('destination physical file set already exists');
      expect(readFileSync(destinationPath, 'utf8')).toBe('foreign');
    } finally {
      cleanupDatabaseFixture('existing backup target fixture cleanup failed', directory, [source]);
    }
  });

  it.runIf(process.platform === 'win32')(
    'reaps a backup entrypoint when its parent disconnects before completion',
    async () => {
      const directory = temporaryDirectory('sapilume-sqlite-backup-ipc-disconnect-');
      const sourcePath = join(directory, 'source.db');
      let source: WindowsSqliteDatabase | undefined;
      try {
        source = openWindowsDatabase(sourcePath, 1_000);
        source.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
        source.run('INSERT INTO sample (value) VALUES (?)', 'source');
        const identity = windowsDatabaseSourceIdentity(sourcePath);
        const target = reserveOwnerOnlyRegularFile({
          parent: directoryIdentity(directory, (detail) => new Error(detail)),
          leafName: 'snapshot.db',
          invalid: (detail) => new Error(detail),
        });
        await withOwnedTestChild(
          () =>
            spawn(
              process.execPath,
              [
                databaseBackupEntrypoint,
                identity.path,
                identity.dev.toString(),
                identity.ino.toString(),
                target.path,
                target.dev.toString(),
                target.ino.toString(),
                String(target.size),
                target.mtimeNs.toString(),
                target.changeNs.toString(),
                '0',
                '1',
              ],
              {
                stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
                windowsHide: true,
              },
            ),
          async (child) => {
            const closed = waitForChildSettlement(child);
            void closed.catch(() => undefined);
            child.disconnect();
            await expect(closed).resolves.toEqual({ code: 70, signal: null });
          },
        );
      } finally {
        cleanupDatabaseFixture('backup IPC disconnect fixture cleanup failed', directory, [source]);
      }
    },
    IPC_DISCONNECT_TEST_LIFECYCLE_DEADLINE_MS,
  );

  it.runIf(process.platform === 'win32')('rejects an extra backup entrypoint argument before opening the database', async () => {
    const directory = temporaryDirectory('sapilume-sqlite-backup-extra-argument-');
    const sourcePath = join(directory, 'source.db');
    let source: WindowsSqliteDatabase | undefined;
    try {
      source = openWindowsDatabase(sourcePath, 1_000);
      source.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY)');
      const identity = windowsDatabaseSourceIdentity(sourcePath);
      const target = reserveOwnerOnlyRegularFile({
        parent: directoryIdentity(directory, (detail) => new Error(detail)),
        leafName: 'snapshot.db',
        invalid: (detail) => new Error(detail),
      });
      await withOwnedTestChild(
        () =>
          spawn(
            process.execPath,
            [
              databaseBackupEntrypoint,
              identity.path,
              identity.dev.toString(),
              identity.ino.toString(),
              target.path,
              target.dev.toString(),
              target.ino.toString(),
              String(target.size),
              target.mtimeNs.toString(),
              target.changeNs.toString(),
              '0',
              '1',
              'EXTRA',
            ],
            { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true },
          ),
        async (child) => {
          await expect(waitForChildSettlement(child)).resolves.toEqual({ code: 64, signal: null });
        },
      );
    } finally {
      cleanupDatabaseFixture('backup extra argument fixture cleanup failed', directory, [source]);
    }
  });

  it.runIf(process.platform === 'win32')('rejects a replaced reserved target before the backup child writes any source bytes', async () => {
    const entrySource = readFileSync(fileURLToPath(new URL('./database-backup-entry.ts', import.meta.url)), 'utf8');
    const reservedTargetGuard = entrySource.indexOf('assertWindowsSqliteReservedBackupTarget(target);');
    const databaseOpen = entrySource.indexOf('const database = new Database(');
    const unchangedTargetGuard = entrySource.indexOf('assertWindowsSqliteBackupTargetIdentityUnchanged(target);');
    const backupStart = entrySource.indexOf('await database.backup(');
    expect(reservedTargetGuard).toBeGreaterThanOrEqual(0);
    expect(reservedTargetGuard).toBeLessThan(databaseOpen);
    expect(unchangedTargetGuard).toBeGreaterThan(databaseOpen);
    expect(unchangedTargetGuard).toBeLessThan(backupStart);

    const directory = temporaryDirectory('sapilume-sqlite-backup-target-replacement-');
    const sourcePath = join(directory, 'source.db');
    let source: WindowsSqliteDatabase | undefined;
    let replacement: SqliteDatabase | undefined;
    try {
      source = openWindowsDatabase(sourcePath, 1_000);
      source.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      source.run('INSERT INTO sample (value) VALUES (?)', 'private source');
      const target = reserveOwnerOnlyRegularFile({
        parent: directoryIdentity(directory, (detail) => new Error(detail)),
        leafName: 'snapshot.db',
        invalid: (detail) => new Error(detail),
      });
      renameSync(target.path, join(directory, 'detached-reservation.db'));
      replacement = openBaselineDatabase(target.path, 1_000);
      replacement.exec('CREATE TABLE sentinel (value TEXT NOT NULL)');
      replacement.run('INSERT INTO sentinel VALUES (?)', 'replacement');
      replacement.close();
      sealWindowsOwnerOnlyPath(target.path, false);
      const replacementBytes = readFileSync(target.path);

      await expect(
        backupDatabaseFileOnWindows({
          sourcePath,
          destinationPath: target.path,
          targetIdentity: target,
          busyTimeoutMs: 0,
          pagesPerStep: 1,
          onProgress: undefined,
          onResourceUsage: undefined,
        }),
      ).rejects.toThrow('SQLITE_BACKUP_PROCESS_FAILED: 1');
      expect(readFileSync(target.path)).toEqual(replacementBytes);
    } finally {
      cleanupDatabaseFixture('replaced backup target fixture cleanup failed', directory, [replacement, source]);
    }
  });

  it.runIf(process.platform === 'win32')('retains an unreaped backup destination and database until exact child settlement', async () => {
    const directory = temporaryDirectory('sapilume-sqlite-backup-unreaped-');
    const destinationPath = join(directory, 'snapshot.db');
    let resolveSettlement!: () => void;
    const settlement = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });
    const backupFile: typeof backupDatabaseFileOnWindows = vi.fn(async (input) => {
      for (const path of windowsSqliteFileSetPaths(input.destinationPath)) writeFileSync(path, 'partial backup');
      throw new WindowsDatabaseChildUnreapedError('BACKUP', settlement, new Error('SQLITE_BACKUP_PROCESS_TIMEOUT'));
    });
    const { driver, isOpen } = fakeLargeBackupDriver(join(directory, 'source.db'));
    const subject = new WindowsSqliteDatabase(driver, { backupFile });

    try {
      await expect(subject.backup(destinationPath)).rejects.toThrow('SQLITE_BACKUP_PROCESS_UNREAPED');
      for (const path of windowsSqliteFileSetPaths(destinationPath)) expect(existsSync(path)).toBe(true);
      await expect(subject.backup(join(directory, 'second-snapshot.db'))).rejects.toThrow('SQLITE_BACKUP_CHILD_UNREAPED');
      expect(backupFile).toHaveBeenCalledOnce();
      expect(() => subject.close()).toThrow('SQLITE_BACKUP_CHILD_UNREAPED');
      expect(isOpen()).toBe(true);

      resolveSettlement();
      await settlement;
      await Promise.resolve();

      for (const path of windowsSqliteFileSetPaths(destinationPath)) expect(existsSync(path)).toBe(false);
      expect(() => subject.close()).not.toThrow();
      expect(isOpen()).toBe(false);
    } finally {
      runAllCleanups('unreaped backup fixture cleanup failed', [
        () => {
          if (isOpen()) driver.close();
        },
        () => removeTemporaryDirectory(directory),
      ]);
    }
  });

  it.runIf(process.platform === 'win32')('consumes a rejected backup settlement and keeps close fail-closed with retained residue', async () => {
    const directory = temporaryDirectory('sapilume-sqlite-backup-settlement-rejection-');
    const destinationPath = join(directory, 'snapshot.db');
    let rejectSettlement!: (error: Error) => void;
    const settlement = new Promise<void>((_resolve, reject) => {
      rejectSettlement = reject;
    });
    const backupFile: typeof backupDatabaseFileOnWindows = vi.fn(async (input) => {
      for (const path of windowsSqliteFileSetPaths(input.destinationPath)) writeFileSync(path, 'partial backup');
      throw new WindowsDatabaseChildUnreapedError('BACKUP', settlement, new Error('SQLITE_BACKUP_PROCESS_TIMEOUT'));
    });
    const { driver, isOpen } = fakeLargeBackupDriver(join(directory, 'source.db'));
    const subject = new WindowsSqliteDatabase(driver, { backupFile });
    const settlementFailure = new Error('BACKUP_SETTLEMENT_REJECTED');

    try {
      await expect(subject.backup(destinationPath)).rejects.toThrow('SQLITE_BACKUP_PROCESS_UNREAPED');
      rejectSettlement(settlementFailure);
      await settlement.catch(() => undefined);
      await Promise.resolve();

      expect(() => subject.close()).toThrow('SQLITE_BACKUP_DESTINATION_CLEANUP_FAILED');
      expect(isOpen()).toBe(true);
      for (const path of windowsSqliteFileSetPaths(destinationPath)) expect(existsSync(path)).toBe(true);
    } finally {
      runAllCleanups('rejected backup settlement fixture cleanup failed', [
        () => {
          if (isOpen()) driver.close();
        },
        () => removeTemporaryDirectory(directory),
      ]);
    }
  });

  it.runIf(process.platform === 'win32')('preserves the backup primary first while attempting the complete physical cleanup set', async () => {
    const directory = temporaryDirectory('sapilume-sqlite-backup-cleanup-order-');
    const destinationPath = join(directory, 'snapshot.db');
    const primary = new Error('BACKUP_PRIMARY');
    const backupFile: typeof backupDatabaseFileOnWindows = vi.fn(async (input) => {
      rmSync(input.destinationPath);
      mkdirSync(input.destinationPath);
      for (const path of windowsSqliteFileSetPaths(destinationPath).slice(1)) writeFileSync(path, 'sidecar');
      throw primary;
    });
    const { driver, isOpen } = fakeLargeBackupDriver(join(directory, 'source.db'));
    const subject = new WindowsSqliteDatabase(driver, { backupFile });
    let failure: unknown;

    try {
      try {
        await subject.backup(destinationPath);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors[0]).toBe(primary);
      for (const path of windowsSqliteFileSetPaths(destinationPath).slice(1)) expect(existsSync(path)).toBe(false);
      subject.close();
    } finally {
      runAllCleanups('backup cleanup ordering fixture cleanup failed', [
        () => {
          if (isOpen()) driver.close();
        },
        () => removeTemporaryDirectory(directory),
      ]);
    }
  });

  it.runIf(process.platform === 'win32')('rejects and cleans a successful child result that retained a physical sidecar', async () => {
    const directory = temporaryDirectory('sapilume-sqlite-backup-success-sidecar-');
    const destinationPath = join(directory, 'snapshot.db');
    const backupFile: typeof backupDatabaseFileOnWindows = vi.fn(async (input) => {
      writeFileSync(input.destinationPath, 'snapshot');
      writeFileSync(`${input.destinationPath}-journal`, 'sidecar');
    });
    const { driver, isOpen } = fakeLargeBackupDriver(join(directory, 'source.db'));
    const subject = new WindowsSqliteDatabase(driver, { backupFile });

    try {
      await expect(subject.backup(destinationPath)).rejects.toThrow('completed backup retained sidecars');
      for (const path of windowsSqliteFileSetPaths(destinationPath)) expect(existsSync(path)).toBe(false);
      subject.close();
    } finally {
      runAllCleanups('backup sidecar fixture cleanup failed', [
        () => {
          if (isOpen()) driver.close();
        },
        () => removeTemporaryDirectory(directory),
      ]);
    }
  });

  it.runIf(process.platform === 'win32')('snapshots a live large WAL through the isolated backup owner', async () => {
    const directory = temporaryDirectory('sapilume-sqlite-backup-live-wal-');
    const sourcePath = join(directory, 'source.db');
    const workerResidentBytes: number[] = [];
    let source: WindowsSqliteDatabase | undefined;
    let snapshot: SqliteDatabase | undefined;
    let concurrentWriter: NodeJS.Timeout | undefined;
    let concurrentWrites = 0;
    let primaryFailure: unknown;
    let primaryFailed = false;
    try {
      const snapshotRoot = join(directory, ...Array.from({ length: 12 }, () => 'portable-snapshot-owner'));
      mkdirSync(snapshotRoot, { recursive: true });
      sealWindowsOwnerOnlyPath(snapshotRoot, true);
      const snapshotPath = join(snapshotRoot, 'snapshot.db');
      expect(snapshotPath.length).toBeGreaterThan(260);
      source = openWindowsDatabase(sourcePath, 5_000);
      const activeSource = source;
      activeSource.enableWriteAheadLog();
      activeSource.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value BLOB NOT NULL)');
      activeSource.enableAutomaticWriteAheadLogCheckpoints();
      activeSource.run('INSERT INTO sample (value) VALUES (?)', Buffer.alloc(64 * 1024 * 1024, 0x61));
      await activeSource.waitForWriteAheadLogCheckpoint();

      concurrentWriter = setInterval(() => {
        if (concurrentWrites >= 20) {
          clearInterval(concurrentWriter);
          concurrentWriter = undefined;
          return;
        }
        activeSource.run('INSERT INTO sample (value) VALUES (?)', Buffer.alloc(128 * 1024, concurrentWrites));
        concurrentWrites += 1;
      }, 1);
      await activeSource.backup(snapshotPath, undefined, (residentBytes) => workerResidentBytes.push(residentBytes));
      snapshot = openWindowsDatabase(snapshotPath, 5_000);

      expect(snapshot.get<{ bytes: number }>('SELECT length(value) AS bytes FROM sample WHERE id = 1')).toEqual({ bytes: 64 * 1024 * 1024 });
      expect(concurrentWrites).toBeGreaterThan(0);
      expect(workerResidentBytes.length).toBeGreaterThan(0);
      expect(Math.max(...workerResidentBytes)).toBeLessThanOrEqual(256 * 1024 * 1024);
    } catch (error) {
      primaryFailed = true;
      primaryFailure = error;
    } finally {
      const cleanupFailures: unknown[] = [];
      if (concurrentWriter !== undefined) clearInterval(concurrentWriter);
      try {
        closeOpenDatabase(snapshot);
      } catch (error) {
        cleanupFailures.push(error);
      }
      if (source !== undefined) {
        try {
          await source.drainWriteAheadLogCheckpoint();
        } catch (error) {
          cleanupFailures.push(error);
        }
        try {
          closeOpenDatabase(source);
        } catch (error) {
          cleanupFailures.push(error);
        }
      }
      try {
        removeTemporaryDirectory(directory);
      } catch (error) {
        cleanupFailures.push(error);
      }
      if (primaryFailed) {
        if (cleanupFailures.length > 0) throw new AggregateError([primaryFailure, ...cleanupFailures], 'live WAL backup fixture cleanup failed');
        throw primaryFailure;
      }
      if (cleanupFailures.length > 0) throw new AggregateError(cleanupFailures, 'live WAL backup fixture cleanup failed');
    }
  });

  it('completes a progress-observed online snapshot with readable content', async () => {
    const directory = temporaryDirectory('sapilume-sqlite-backup-');
    const openHostDatabase = process.platform === 'win32' ? openWindowsDatabase : openBaselineDatabase;
    let source: SqliteDatabase | undefined;
    let restored: SqliteDatabase | undefined;
    try {
      source = openHostDatabase(join(directory, 'source.db'), 1_000);
      const snapshotRoot = process.platform === 'win32' ? join(directory, ...Array.from({ length: 12 }, () => 'small-snapshot-owner')) : directory;
      mkdirSync(snapshotRoot, { recursive: true });
      if (process.platform === 'win32') sealWindowsOwnerOnlyPath(snapshotRoot, true);
      const snapshotPath = join(snapshotRoot, 'snapshot.db');
      if (process.platform === 'win32') expect(snapshotPath.length).toBeGreaterThan(260);
      source.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      source.run('INSERT INTO sample (value) VALUES (?)', 'canonical-owner');
      const progress: Array<{ totalPages: number; remainingPages: number }> = [];

      await source.backup(snapshotPath, (update) => progress.push(update));
      restored = openHostDatabase(snapshotPath, 1_000);

      expect(progress.length).toBeGreaterThan(0);
      expect(progress.at(-1)?.remainingPages).toBeGreaterThan(0);
      expect(restored.get<{ value: string }>('SELECT value FROM sample WHERE id = 1')).toEqual({
        value: 'canonical-owner',
      });
    } finally {
      cleanupDatabaseFixture('online snapshot fixture cleanup failed', directory, [restored, source]);
    }
  });
});
