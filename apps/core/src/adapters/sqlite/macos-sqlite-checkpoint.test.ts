import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { macOSDatabasePlatformPolicy } from '../../composition/database-platform-policy.js';
import { requireSqliteCheckpointPort } from './database-checkpoint-contract.js';
import { openMacOSDatabase } from './macos-sqlite-database.js';

it.runIf(process.platform === 'darwin')('publishes real WAL bytes through the production macOS child while the Core loop advances', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-macos-checkpoint-'));
  const path = join(directory, 'writer.db');
  const database = macOSDatabasePlatformPolicy.openDatabase(path, 1_000);
  const checkpoint = requireSqliteCheckpointPort(database);
  let timer: NodeJS.Timeout | undefined;
  try {
    database.enableWriteAheadLog();
    expect(database.pragmaValue('synchronous')).toBe(2);
    expect(database.pragmaValue('page_size')).toBe(4096);
    expect(database.pragmaValue('cache_size')).toBe(-64 * 1024);
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY, bytes BLOB NOT NULL)');
    database.run('INSERT INTO payload VALUES (1, ?)', Buffer.alloc(18 * 1024 * 1024, 0x63));
    let beats = 0;
    timer = setInterval(() => {
      beats += 1;
    }, 1);
    checkpoint.enableAutomaticWriteAheadLogCheckpoints();
    await checkpoint.waitForWriteAheadLogCheckpoint();
    expect(beats).toBeGreaterThan(0);
    const proofPath = join(directory, 'checkpoint-proof.db');
    copyFileSync(path, proofPath);
    const proof = new Database(proofPath, { readonly: true, fileMustExist: true });
    try {
      expect(proof.prepare('SELECT id, length(bytes) AS bytes FROM payload').get()).toEqual({ id: 1, bytes: 18 * 1024 * 1024 });
      expect(proof.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      proof.close();
    }
    await checkpoint.drainWriteAheadLogCheckpoint();
    expect(() => database.run("INSERT INTO payload VALUES (2, X'01')")).toThrow('SQLITE_WRITE_DURING_CHECKPOINT_DRAIN');
    database.close();
  } finally {
    if (timer !== undefined) clearInterval(timer);
    if (database.isOpen) {
      await checkpoint.drainWriteAheadLogCheckpoint();
      database.close();
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(['exhaust', 'return'] as const)('keeps macOS lazy mutation semantics and publishes only after native cursor %s', async (ending) => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-macos-checkpoint-iterator-'));
  const checkpointFile = vi.fn(async () => ({ busy: 0, log: 0, checkpointed: 0, journalMode: 'wal' as const, synchronous: 2 as const }));
  const database = openMacOSDatabase(join(directory, 'writer.db'), 1_000, { checkpointFile });
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    expect(database.runMany('INSERT INTO payload VALUES (?)', [[1], [2]])).toBe(2);
    database.enableAutomaticWriteAheadLogCheckpoints();
    await database.waitForWriteAheadLogCheckpoint();
    checkpointFile.mockClear();
    const iterator = database.iterate<{ id: number }>('UPDATE payload SET id = id + 10 RETURNING id');
    expect(database.all('SELECT id FROM payload ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
    expect(iterator.next()).toEqual({ done: false, value: { id: 11 } });
    await expect(database.waitForWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_CHECKPOINT_DURING_MUTATING_ITERATOR');
    await expect(database.drainWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_CHECKPOINT_DURING_MUTATING_ITERATOR');
    expect(() => database.close()).toThrow('SQLITE_CHECKPOINT_DURING_MUTATING_ITERATOR');
    expect(checkpointFile).not.toHaveBeenCalled();
    if (ending === 'return') iterator.return!();
    else expect([...iterator]).toEqual([{ id: 12 }]);
    expect(database.all('SELECT id FROM payload ORDER BY id')).toEqual([{ id: 11 }, { id: 12 }]);
    await database.waitForWriteAheadLogCheckpoint();
    expect(checkpointFile).toHaveBeenCalledOnce();
    iterator.return!();
    await database.waitForWriteAheadLogCheckpoint();
    expect(checkpointFile).toHaveBeenCalledOnce();
    await database.drainWriteAheadLogCheckpoint();
    database.close();
  } finally {
    if (database.isOpen) {
      await database.drainWriteAheadLogCheckpoint();
      database.close();
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

it('retains partial macOS bulk writes on failure and resets a failed mutating cursor before later writes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-macos-checkpoint-partial-'));
  const database = openMacOSDatabase(join(directory, 'writer.db'), 1_000, {
    checkpointFile: async () => ({ busy: 0, log: 0, checkpointed: 0, journalMode: 'wal', synchronous: 2 }),
  });
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.enableAutomaticWriteAheadLogCheckpoints();
    expect(() => database.runMany('INSERT INTO payload VALUES (?)', [[1], [2], [2], [3]])).toThrow();
    expect(database.all('SELECT id FROM payload ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
    const iterator = database.iterate('INSERT INTO payload VALUES (1) RETURNING id');
    expect(() => iterator.next()).toThrow();
    await database.waitForWriteAheadLogCheckpoint();
    database.run('INSERT INTO payload VALUES (3)');
    expect(database.all('SELECT id FROM payload ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    await database.drainWriteAheadLogCheckpoint();
    database.close();
  } finally {
    if (database.isOpen) {
      await database.drainWriteAheadLogCheckpoint();
      database.close();
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
