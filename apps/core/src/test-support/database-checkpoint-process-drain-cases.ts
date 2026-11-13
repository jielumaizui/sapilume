import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { type DatabaseCheckpointResult, parseDatabaseCheckpointResult } from '../adapters/sqlite/database-checkpoint-process.js';
import { openWindowsDatabase as openDatabase, WindowsSqliteDatabase } from '../adapters/sqlite/windows-sqlite-database.js';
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

it.runIf(process.platform === 'win32' || process.platform === 'darwin')('drain settles a deferred small write before authorizing close', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-deferred-drain-'));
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

it.runIf(process.platform === 'win32')('registers a frame-bearing WAL inherited before open', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-inherited-'));
  if (process.platform === 'win32') {
    fixtureDirectories.add(directory);
  }
  const path = join(directory, 'writer.db');
  const seed = new Database(toNamespacedPath(path));
  if (process.platform === 'win32') {
    fixtureDatabases.add(seed);
  }
  let reader: Database.Database | undefined;
  let database: ReturnType<typeof openDatabase> | undefined;
  let drained = false;
  const primaryFailures: unknown[] = [];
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
  } catch (error) {
    primaryFailures.push(error);
    throw error;
  } finally {
    const failures: unknown[] = [...primaryFailures];
    for (const cleanup of [
      () => {
        if (seed.open) seed.close();
      },
      () => {
        if (reader?.open && reader.inTransaction) reader.exec('ROLLBACK');
      },
      () => {
        if (reader?.open) reader.close();
      },
      () => {
        if (database?.isOpen && !drained) return database.drainWriteAheadLogCheckpoint();
      },
      () => {
        if (database?.isOpen) database.close();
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

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'keeps writes fenced after a failed drain and permits an idempotent retry',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-drain-retry-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const path = join(directory, 'writer.db');
    const database = openDatabase(path, 100);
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

it.runIf(process.platform === 'win32')('closes a retired quiesced handle only through a recoverable closed-WAL receipt', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-quiesced-close-'));
  if (process.platform === 'win32') {
    fixtureDirectories.add(directory);
  }
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  if (process.platform === 'win32') {
    fixtureDatabases.add(driver);
  }
  const checkpoint = vi.fn(async () => checkpointResult(0, 1, 0));
  const database = new WindowsSqliteDatabase(driver, { checkpointFile: checkpoint });
  if (process.platform === 'win32') {
    fixtureDatabases.delete(driver);
    fixtureDatabases.add(database);
  }
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.enableAutomaticWriteAheadLogCheckpoints();
    database.run('INSERT INTO payload VALUES (1)');

    await expect(database.drainWriteAheadLogCheckpoint()).rejects.toThrow('SQLITE_CHECKPOINT_BURST_EXHAUSTED');
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(() => database.run('INSERT INTO payload VALUES (2)')).toThrow('SQLITE_CHECKPOINT_RECOVERY_REQUIRED');
    expect(() => database.close()).toThrow('SQLITE_CHECKPOINT_ACTIVE_ON_CLOSE');
    let receipt: ReturnType<typeof database.closeRetiredWriteAheadLog> | undefined;
    expect(() => {
      receipt = database.closeRetiredWriteAheadLog();
    }).not.toThrow();
    expect(receipt).toMatchObject({
      kind: 'WINDOWS_SQLITE_CLOSED_WAL',
      checkpointOutcome: 'QUIESCED',
      writeGeneration: 2n,
      checkpointedWriteGeneration: 0n,
    });
  } finally {
    productionResourceCleanupPolicy.run('checkpoint fixture cleanup failed', [
      () => {
        // The fixture owns this driver; cleanup must not reuse the retirement condition being mutated.
        if (driver.open) driver.close();
        fixtureDatabases.delete(database);
      },
      () => removeTestDirectory(directory),
    ]);
  }
});

it.runIf(process.platform === 'win32')('freezes the identity of every recoverable WAL member when a real reader blocks retirement', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-physical-receipt-'));
  if (process.platform === 'win32') {
    fixtureDirectories.add(directory);
  }
  const path = join(directory, 'writer.db');
  const database = openDatabase(path, 100);
  if (process.platform === 'win32') {
    fixtureDatabases.add(database);
  }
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
    if (process.platform === 'win32') {
      fixtureDatabases.add(recovered);
    }
    try {
      expect(recovered.prepare('SELECT value FROM payload WHERE id = 1').get()).toEqual({ value: 'after' });
    } finally {
      recovered.close();
    }
  } finally {
    productionResourceCleanupPolicy.run('checkpoint fixture cleanup failed', [
      () => {
        if (reader?.open && reader.inTransaction) reader.exec('ROLLBACK');
      },
      () => {
        if (reader?.open) reader.close();
      },
      () => {
        if (database.isOpen) database.closeRetiredWriteAheadLog();
      },
      () => removeTestDirectory(directory),
    ]);
  }
});

it.runIf(process.platform === 'win32' || process.platform === 'darwin')(
  'does not respawn a child from retained WAL file size without a new write generation',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-'));
    if (process.platform === 'win32') {
      fixtureDirectories.add(directory);
    }
    const databaseRoot = join(directory, ...Array.from({ length: 12 }, () => 'checkpoint-database-owner'));
    mkdirSync(databaseRoot, { recursive: true });
    const path = join(databaseRoot, 'writer.db');
    expect(path.length).toBeGreaterThan(260);
    const database = openDatabase(path, 5_000);
    if (process.platform === 'win32') {
      fixtureDatabases.add(database);
    }
    let drained = false;
    const primaryFailures: unknown[] = [];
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
    } catch (error) {
      primaryFailures.push(error);
      throw error;
    } finally {
      const failures: unknown[] = [...primaryFailures];
      for (const cleanup of [
        () => {
          if (!drained) return database.drainWriteAheadLogCheckpoint();
        },
        () => database.close(),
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

it.runIf(process.platform === 'win32')('publishes only an outer committed transaction generation and discards nested rollback writes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-rollback-'));
  if (process.platform === 'win32') {
    fixtureDirectories.add(directory);
  }
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  if (process.platform === 'win32') {
    fixtureDatabases.add(driver);
  }
  const modes: Array<'PASSIVE' | 'TRUNCATE'> = [];
  const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
    modes.push(mode);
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

it.runIf(process.platform === 'win32')('aborts the adapter transaction after implicit SQLite rollback and publishes only the next real commit', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-implicit-rollback-'));
  if (process.platform === 'win32') {
    fixtureDirectories.add(directory);
  }
  const driver = new Database(toNamespacedPath(join(directory, 'writer.db')));
  if (process.platform === 'win32') {
    fixtureDatabases.add(driver);
  }
  const modes: Array<'PASSIVE' | 'TRUNCATE'> = [];
  const checkpoint = vi.fn(async (_path: string, _timeout: number, mode: 'PASSIVE' | 'TRUNCATE') => {
    modes.push(mode);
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

it.runIf(process.platform === 'win32')('retains successful runMany rows across a later statement failure and admits a subsequent write', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-run-many-failure-'));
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

it.runIf(process.platform === 'win32')('rejects checkpoint barriers inside an active transaction without losing its committed generation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-wal-checkpoint-active-transaction-'));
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
  let waitDuringTransaction!: Promise<void>;
  let drainDuringTransaction!: Promise<void>;
  const primaryFailures: unknown[] = [];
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
  } catch (error) {
    primaryFailures.push(error);
    throw error;
  } finally {
    await Promise.allSettled([waitDuringTransaction, drainDuringTransaction]);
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
