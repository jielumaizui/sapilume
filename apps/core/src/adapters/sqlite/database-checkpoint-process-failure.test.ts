import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { checkpointDatabaseFile, parseDatabaseCheckpointResult } from './database-checkpoint-process.js';
import { WindowsSqliteDatabase } from './windows-sqlite-database.js';

function removeTestDirectory(directory: string): void {
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function checkpointResult(busy = 0, log = 0, checkpointed = 0) {
  return parseDatabaseCheckpointResult({ type: 'complete', busy, log, checkpointed, journalMode: 'wal', synchronous: 2 });
}

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'stops after a second incomplete result and requires explicit recovery before another write',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-incomplete-'));
    let driver: Database.Database | null = null;
    let database: WindowsSqliteDatabase | null = null;
    let passiveCalls = 0;
    let complete = false;
    const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
      if (mode === 'TRUNCATE') return checkpointResult();
      passiveCalls += 1;
      return complete ? checkpointResult() : checkpointResult(0, 2, 1);
    });
    try {
      driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
      const openedDatabase = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
      database = openedDatabase;
      openedDatabase.enableWriteAheadLog();
      openedDatabase.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
      openedDatabase.enableAutomaticWriteAheadLogCheckpoints();
      openedDatabase.run('INSERT INTO payload VALUES (1)');

      await expect(openedDatabase.waitForWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_CHECKPOINT_BURST_EXHAUSTED');
      expect(passiveCalls).toBe(2);
      await Promise.resolve();
      expect(passiveCalls).toBe(2);
      expect(openedDatabase.transaction(() => openedDatabase.all('SELECT id FROM payload'))).toEqual([{ id: 1 }]);
      expect(() => openedDatabase.transaction(() => openedDatabase.run('INSERT INTO payload VALUES (2)'))).toThrow('SQLITE_CHECKPOINT_RECOVERY_REQUIRED');
      expect(passiveCalls).toBe(2);
      let refused: unknown;
      try {
        openedDatabase.run('INSERT INTO payload VALUES (2)');
      } catch (error) {
        refused = error;
      }
      expect(passiveCalls).toBe(2);

      complete = true;
      expect(() => openedDatabase.run('INSERT INTO payload VALUES (2)')).toThrow('SQLITE_CHECKPOINT_RECOVERY_REQUIRED');
      await openedDatabase.waitForWriteAheadLogCheckpoint();
      expect(passiveCalls).toBe(3);
      openedDatabase.run('INSERT INTO payload VALUES (2)');
      await openedDatabase.waitForWriteAheadLogCheckpoint();
      expect(passiveCalls).toBe(4);
      await openedDatabase.drainWriteAheadLogCheckpoint();
      expect(refused).toBeInstanceOf(Error);
      const cause = (refused as Error).cause;
      expect(cause).toBeInstanceOf(AggregateError);
      expect((cause as AggregateError).errors).toHaveLength(2);
      for (const error of (cause as AggregateError).errors) {
        expect(error.message).toBe('SQLITE_CHECKPOINT_PROCESS_INCOMPLETE:PASSIVE:0:2:1');
      }
    } catch (error) {
      productionResourceCleanupPolicy.rethrow(error, 'checkpoint recovery fixture and cleanup failed', [
        () => {
          if (database !== null) database.close();
          else driver?.close();
        },
        () => removeTestDirectory(directory),
      ]);
    }
    productionResourceCleanupPolicy.run('checkpoint recovery fixture cleanup failed', [
      () => {
        if (database !== null) database.close();
        else driver?.close();
      },
      () => removeTestDirectory(directory),
    ]);
  },
);

it.runIf(process.platform === 'win32' || process.platform === 'darwin')('rejects a checkpoint child connection that is not already in WAL mode', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-policy-'));
  const path = join(directory, 'delete-journal.db');
  let database: Database.Database | null = null;
  try {
    database = new Database(toNamespacedPath(path));
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.close();
    database = null;
    await expect(checkpointDatabaseFile(path, 1_000, 'PASSIVE')).rejects.toThrow('SQLITE_CHECKPOINT_PROCESS_FAILED');
  } catch (error) {
    productionResourceCleanupPolicy.rethrow(error, 'checkpoint policy fixture and cleanup failed', [
      () => database?.close(),
      () => removeTestDirectory(directory),
    ]);
  }
  productionResourceCleanupPolicy.run('checkpoint policy fixture cleanup failed', [() => database?.close(), () => removeTestDirectory(directory)]);
});

it.runIf(process.platform === 'win32' || process.platform === 'darwin')('rejects a missing checkpoint source before spawning a child', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-failure-'));
  try {
    await expect(checkpointDatabaseFile(join(directory, 'missing.db'), 100, 'PASSIVE')).rejects.toThrow('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
  } finally {
    removeTestDirectory(directory);
  }
});
