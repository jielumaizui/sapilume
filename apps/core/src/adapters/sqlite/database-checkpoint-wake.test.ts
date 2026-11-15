import { mkdtempSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { CheckpointSqliteDatabase } from './checkpoint-sqlite-database.js';
import { SQLITE_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES } from './database-checkpoint-publication.js';

async function withPublication(operation: (database: CheckpointSqliteDatabase, calls: number[], path: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-checkpoint-wake-'));
  const path = join(directory, 'writer.db');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(0);
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
  const calls: number[] = [];
  const database = new CheckpointSqliteDatabase(new Database(path), {
    checkpointFile: async () => {
      calls.push(performance.now());
      return { busy: 0, log: 0, checkpointed: 0, journalMode: 'wal', synchronous: 2 };
    },
  });
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload(id INTEGER PRIMARY KEY)');
    database.checkpointWriteAheadLog();
    database.enableAutomaticWriteAheadLogCheckpoints();
    await operation(database, calls, path);
  } finally {
    try {
      await database.drainWriteAheadLogCheckpoint();
      database.close();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

it('keeps the scheduled quiet wake while directory writes extend its deadline', async () => {
  await withPublication(async (database, calls) => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    database.run('INSERT INTO payload VALUES (?)', 0);
    await vi.advanceTimersByTimeAsync(0);
    for (let id = 1; id <= 20; id += 1) {
      await vi.advanceTimersByTimeAsync(10);
      database.run('INSERT INTO payload VALUES (?)', id);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(timers).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(249);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([450]);
    expect(database.get('SELECT count(*) AS n FROM payload')).toEqual({ n: 21 });
    await database.waitForWriteAheadLogCheckpoint();
    expect(calls).toEqual([450]);
  });
});

it('publishes the latest generation at the original maximum deferral under sustained writes', async () => {
  await withPublication(async (database, calls) => {
    database.run('INSERT INTO payload VALUES (?)', 0);
    await vi.advanceTimersByTimeAsync(0);
    for (let id = 1; id <= 39; id += 1) {
      await vi.advanceTimersByTimeAsync(200);
      database.run('INSERT INTO payload VALUES (?)', id);
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(199);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([8_000]);
    await database.waitForWriteAheadLogCheckpoint();
    expect(calls).toEqual([8_000]);
  });
});

it.each([false, true])('keeps explicit force immediate and honors the interval with physical high-water %s', async (highWater) => {
  await withPublication(async (database, calls, path) => {
    database.run('INSERT INTO payload VALUES (?)', 0);
    await vi.advanceTimersByTimeAsync(0);
    await database.waitForWriteAheadLogCheckpoint();
    expect(calls).toEqual([0]);
    database.run('INSERT INTO payload VALUES (?)', 1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10);
    if (highWater) truncateSync(`${path}-wal`, SQLITE_CHECKPOINT_PHYSICAL_WAL_EMERGENCY_BYTES);
    database.run('INSERT INTO payload VALUES (?)', 2);
    await vi.advanceTimersByTimeAsync(0);
    const dueAt = highWater ? 260 : 1_000;
    await vi.advanceTimersByTimeAsync(dueAt - 11);
    expect(calls).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([0, dueAt]);
    await database.waitForWriteAheadLogCheckpoint();
    expect(calls).toEqual([0, dueAt]);
  });
});
