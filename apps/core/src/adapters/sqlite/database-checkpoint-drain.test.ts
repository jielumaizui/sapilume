import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { checkpointDatabaseFile } from './database-checkpoint-process.js';
import { openMacOSDatabase } from './macos-sqlite-database.js';
import { openWindowsDatabase } from './windows-sqlite-database.js';

it.runIf(process.platform === 'darwin' || process.platform === 'win32').each([
  ['macOS', openMacOSDatabase],
  ['Windows', openWindowsDatabase],
] as const)('drains pending %s publication with one real child and no premature close', async (_platform, open) => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-checkpoint-final-'));
  try {
    for (const pending of ['queued', 'waiting'] as const) {
      const path = join(directory, `${pending}.db`);
      const modes: string[] = [];
      const database = open(path, 1_000, {
        checkpointFile: async (...args) => {
          modes.push(args[2]);
          return checkpointDatabaseFile(...args);
        },
      });
      try {
        database.enableWriteAheadLog();
        database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
        database.enableAutomaticWriteAheadLogCheckpoints();
        database.run('INSERT INTO payload VALUES (1, ?)', pending);
        if (pending === 'waiting') await nextTurn();
        expect(modes).toEqual([]);
        const draining = database.drainWriteAheadLogCheckpoint();
        expect(() => database.close()).toThrow('SQLITE_CHECKPOINT_ACTIVE_ON_CLOSE');
        expect(() => database.run('INSERT INTO payload VALUES (2, ?)', pending)).toThrow('SQLITE_WRITE_DURING_CHECKPOINT_DRAIN');
        await draining;
        expect(statSync(`${path}-wal`).size).toBe(0);
        const proofPath = `${path}.proof`;
        copyFileSync(path, proofPath);
        const proof = new Database(proofPath, { readonly: true, fileMustExist: true });
        try {
          expect(proof.prepare('SELECT * FROM payload').all()).toEqual([{ id: 1, value: pending }]);
          expect(proof.pragma('integrity_check', { simple: true })).toBe('ok');
        } finally {
          proof.close();
        }
        await database.drainWriteAheadLogCheckpoint();
        expect(modes).toEqual(['TRUNCATE']);
      } finally {
        await database.drainWriteAheadLogCheckpoint();
        database.close();
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.runIf(process.platform === 'darwin' || process.platform === 'win32').each([
  ['macOS', openMacOSDatabase],
  ['Windows', openWindowsDatabase],
] as const)('settles an already active %s publication before the final child', async (_platform, open) => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-checkpoint-active-final-'));
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let releaseCheckpoint!: () => void;
  const release = new Promise<void>((resolve) => {
    releaseCheckpoint = resolve;
  });
  const modes: string[] = [];
  const database = open(join(directory, 'writer.db'), 1_000, {
    checkpointFile: async (...args) => {
      modes.push(args[2]);
      const result = await checkpointDatabaseFile(...args);
      if (args[2] === 'PASSIVE') {
        markStarted();
        await release;
      }
      return result;
    },
  });
  try {
    database.enableWriteAheadLog();
    database.exec('CREATE TABLE payload (id INTEGER PRIMARY KEY)');
    database.enableAutomaticWriteAheadLogCheckpoints();
    const publication = database.waitForWriteAheadLogCheckpoint();
    await started;
    let drained = false;
    const drain = database.drainWriteAheadLogCheckpoint().then(() => {
      drained = true;
    });
    await nextTurn();
    expect(drained).toBe(false);
    expect(modes).toEqual(['PASSIVE']);
    expect(() => database.close()).toThrow('SQLITE_CHECKPOINT_ACTIVE_ON_CLOSE');
    releaseCheckpoint();
    await publication;
    await drain;
    expect(modes).toEqual(['PASSIVE', 'TRUNCATE']);
    expect(drained).toBe(true);
  } finally {
    releaseCheckpoint();
    await database.drainWriteAheadLogCheckpoint();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
