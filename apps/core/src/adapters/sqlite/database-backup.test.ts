import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sealWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { directoryIdentity, reserveOwnerOnlyRegularFile } from '../../composition/fs-target-discipline.js';
import { databaseBackupEntrypoint } from '../../composition/paths.js';
import { cleanupAndRethrow, runAllCleanups } from '../../support/resource-cleanup.js';
import { TestProcessResourceOwner } from '../../test-support/test-process-resource-owner.js';
import { openDatabase as openBaselineDatabase, SqliteDatabase } from './database.js';
import { backupDatabaseFileOnWindows } from './database-backup-process.js';
import { DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS } from './database-child-process-entry-lifecycle.js';
import { DatabaseChildUnreapedError } from './database-child-process-supervisor.js';
import { databaseSourceIdentity } from './database-source-identity.js';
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

const TEST_CHILD_CLOSE_DEADLINE_MS = DATABASE_CHILD_PARENT_DISCONNECT_DEADLINE_MS + 1_000;
const IPC_DISCONNECT_TEST_LIFECYCLE_DEADLINE_MS = TEST_CHILD_CLOSE_DEADLINE_MS + 5_000;

function largeBackupDriver(sourcePath: string): { readonly driver: Database.Database; readonly isOpen: () => boolean } {
  const driver = new Database(sourcePath);
  try {
    driver.pragma('busy_timeout = 1000');
    driver.exec('CREATE TABLE payload (bytes BLOB NOT NULL); INSERT INTO payload VALUES (zeroblob(17825792))');
    return { driver, isOpen: () => driver.open };
  } catch (error) {
    cleanupAndRethrow(error, 'large backup driver initialization failed', [() => driver.close()]);
  }
}

describe('SqliteDatabase backup', () => {
  it.each([
    [512, 8_192],
    [4_096, 1_024],
    [65_536, 64],
  ])('returns a positive bounded page batch for %i-byte pages after reporting progress', async (pageSize, expectedPages) => {
    const onProgress = vi.fn();
    let requestedPages: number | undefined;
    const driver = new Database(':memory:');
    try {
      driver.pragma(`page_size = ${pageSize}`);
      vi.spyOn(driver, 'backup').mockImplementation(async (_filePath, options) => {
        if (options?.progress === undefined) throw new Error('backup progress callback missing');
        requestedPages = options.progress({ totalPages: 32_768, remainingPages: 32_768 });
        return { totalPages: 32_768, remainingPages: 0 };
      });

      await new SqliteDatabase(driver).backup('/tmp/sapilume-backup-test.db', onProgress);

      expect(onProgress).toHaveBeenCalledWith({ totalPages: 32_768, remainingPages: 32_768 });
      expect(requestedPages).toBe(expectedPages);
    } finally {
      driver.close();
    }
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
        const identity = databaseSourceIdentity(sourcePath);
        const target = reserveOwnerOnlyRegularFile({
          parent: directoryIdentity(directory, (detail) => new Error(detail)),
          leafName: 'snapshot.db',
          invalid: (detail) => new Error(detail),
        });
        const resources = new TestProcessResourceOwner();
        const child = resources.trackChild(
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
        );
        try {
          child.disconnect();
          expect(await resources.waitForChildClose(child, TEST_CHILD_CLOSE_DEADLINE_MS)).toBe(true);
          expect({ code: child.exitCode, signal: child.signalCode }).toEqual({ code: 70, signal: null });
        } finally {
          await resources.close();
        }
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
      const identity = databaseSourceIdentity(sourcePath);
      const target = reserveOwnerOnlyRegularFile({
        parent: directoryIdentity(directory, (detail) => new Error(detail)),
        leafName: 'snapshot.db',
        invalid: (detail) => new Error(detail),
      });
      const resources = new TestProcessResourceOwner();
      const child = resources.trackChild(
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
      );
      try {
        expect(await resources.waitForChildClose(child, TEST_CHILD_CLOSE_DEADLINE_MS)).toBe(true);
        expect({ code: child.exitCode, signal: child.signalCode }).toEqual({ code: 64, signal: null });
      } finally {
        await resources.close();
      }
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
      throw new DatabaseChildUnreapedError('BACKUP', settlement, new Error('SQLITE_BACKUP_PROCESS_TIMEOUT'));
    });
    const { driver, isOpen } = largeBackupDriver(join(directory, 'source.db'));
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
      throw new DatabaseChildUnreapedError('BACKUP', settlement, new Error('SQLITE_BACKUP_PROCESS_TIMEOUT'));
    });
    const { driver, isOpen } = largeBackupDriver(join(directory, 'source.db'));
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
    const { driver, isOpen } = largeBackupDriver(join(directory, 'source.db'));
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
    const { driver, isOpen } = largeBackupDriver(join(directory, 'source.db'));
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
    let concurrentWriteFailure: unknown;
    let concurrentWriteFailed = false;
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
        try {
          activeSource.run('INSERT INTO sample (value) VALUES (?)', Buffer.alloc(128 * 1024, concurrentWrites));
          concurrentWrites += 1;
        } catch (error) {
          concurrentWriteFailed = true;
          concurrentWriteFailure = error;
          clearInterval(concurrentWriter);
          concurrentWriter = undefined;
        }
      }, 1);
      await activeSource.backup(snapshotPath, undefined, (residentBytes) => workerResidentBytes.push(residentBytes));
      if (concurrentWriteFailed) throw concurrentWriteFailure;
      snapshot = openWindowsDatabase(snapshotPath, 5_000);

      expect(snapshot.get<{ bytes: number }>('SELECT length(value) AS bytes FROM sample WHERE id = 1')).toEqual({ bytes: 64 * 1024 * 1024 });
      expect(concurrentWrites).toBeGreaterThan(0);
      expect(workerResidentBytes.length).toBeGreaterThan(0);
      expect(Math.max(...workerResidentBytes)).toBeLessThanOrEqual(256 * 1024 * 1024);
    } catch (error) {
      primaryFailed = true;
      primaryFailure =
        concurrentWriteFailed && error !== concurrentWriteFailure
          ? new AggregateError([error, concurrentWriteFailure], 'live WAL backup and concurrent write failed')
          : error;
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

  it('bounds each real snapshot step while preserving the complete payload', async () => {
    const directory = temporaryDirectory('sapilume-sqlite-backup-step-');
    const openHostDatabase = process.platform === 'win32' ? openWindowsDatabase : openBaselineDatabase;
    let source: SqliteDatabase | undefined;
    let restored: SqliteDatabase | undefined;
    try {
      source = openHostDatabase(join(directory, 'source.db'), 1_000);
      source.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, value BLOB NOT NULL)');
      const payload = Buffer.alloc(8 * 1024 * 1024, 0x5a);
      source.run('INSERT INTO sample (value) VALUES (?)', payload);
      const pageSize = source.pragmaValue<number>('page_size');
      const totalPages = source.pragmaValue<number>('page_count');
      // The baseline owner uses the adopted 4 MiB batch; Windows retains its
      // independently bounded 1 MiB snapshot path.
      const maxStepBytes = (process.platform === 'win32' ? 1 : 4) * 1024 * 1024;
      const progress: Array<{ totalPages: number; remainingPages: number }> = [];
      const snapshotPath = join(directory, 'snapshot.db');

      await source.backup(snapshotPath, (update) => progress.push(update));
      restored = openHostDatabase(snapshotPath, 1_000);

      expect(restored.pragmaValue<string>('integrity_check')).toBe('ok');
      expect(Buffer.compare(restored.get<{ value: Buffer }>('SELECT value FROM sample WHERE id = 1')!.value, payload)).toBe(0);
      expect(progress.length).toBeGreaterThan(1);
      let previousRemaining = totalPages;
      for (const update of progress) {
        expect(update.totalPages).toBe(totalPages);
        expect(update.remainingPages).toBeLessThanOrEqual(previousRemaining);
        expect((previousRemaining - update.remainingPages) * pageSize).toBeLessThanOrEqual(maxStepBytes);
        previousRemaining = update.remainingPages;
      }
      expect(previousRemaining * pageSize).toBeLessThanOrEqual(maxStepBytes);
    } finally {
      cleanupDatabaseFixture('bounded snapshot fixture cleanup failed', directory, [restored, source]);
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
