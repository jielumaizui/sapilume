import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { checkpointDatabaseFileOnWindows, parseDatabaseCheckpointResult } from './database-checkpoint-process.js';
import { WindowsSqliteDatabase } from './windows-sqlite-database.js';

function removeTestDirectory(directory: string): void {
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function checkpointResult(busy = 0, log = 0, checkpointed = 0) {
  return parseDatabaseCheckpointResult({ type: 'complete', busy, log, checkpointed, journalMode: 'wal', synchronous: 2 });
}

it.runIf(process.platform === 'win32')('stops after a second incomplete result and requires explicit recovery before another write', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-incomplete-'));
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  let passiveCalls = 0;
  let complete = false;
  const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
    if (mode === 'TRUNCATE') return checkpointResult();
    passiveCalls += 1;
    return complete ? checkpointResult() : checkpointResult(0, 2, 1);
  });
  const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.enableAutomaticWriteAheadLogCheckpoints();
    database.run('INSERT INTO payload VALUES (1)');

    await expect(database.waitForWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_CHECKPOINT_BURST_EXHAUSTED');
    expect(passiveCalls).toBe(2);
    await Promise.resolve();
    expect(passiveCalls).toBe(2);
    expect(database.transaction(() => database.all('SELECT id FROM payload'))).toEqual([{ id: 1 }]);
    expect(() => database.transaction(() => database.run('INSERT INTO payload VALUES (2)'))).toThrow('SQLITE_CHECKPOINT_RECOVERY_REQUIRED');
    expect(passiveCalls).toBe(2);

    complete = true;
    expect(() => database.run('INSERT INTO payload VALUES (2)')).toThrow('SQLITE_CHECKPOINT_RECOVERY_REQUIRED');
    await database.waitForWriteAheadLogCheckpoint();
    expect(passiveCalls).toBe(3);
    database.run('INSERT INTO payload VALUES (2)');
    await database.waitForWriteAheadLogCheckpoint();
    expect(passiveCalls).toBe(4);
    await database.drainWriteAheadLogCheckpoint();
  } finally {
    database.close();
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('rejects a checkpoint child connection that is not already in WAL mode', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-policy-'));
  const path = join(directory, 'delete-journal.db');
  const database = new Database(toNamespacedPath(path));
  try {
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
  } finally {
    database.close();
  }
  try {
    await expect(checkpointDatabaseFileOnWindows(path, 1_000, 'PASSIVE')).rejects.toThrow('SQLITE_CHECKPOINT_PROCESS_FAILED');
  } finally {
    removeTestDirectory(directory);
  }
});

it.runIf(process.platform === 'win32')('observes a checkpoint child failure only after the child is reaped', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-failure-'));
  try {
    await expect(checkpointDatabaseFileOnWindows(join(directory, 'missing.db'), 100, 'PASSIVE')).rejects.toThrow('SQLITE_CHILD_SOURCE_IDENTITY_INVALID');
  } finally {
    removeTestDirectory(directory);
  }
});
