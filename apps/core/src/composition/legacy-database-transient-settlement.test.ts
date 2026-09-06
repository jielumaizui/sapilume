import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { settleLegacyDatabaseTransients } from './legacy-database-transient-settlement.js';
import { classifyLegacyInstallationRoot } from './legacy-installation-snapshot.js';

const roots: string[] = [];
afterEach(() => {
  runAllCleanups(
    'legacy SQLite settlement fixture cleanup failed',
    roots
      .splice(0)
      .reverse()
      .map((root) => () => rmSync(root, { recursive: true, force: true })),
  );
});

function withDatabase<Result>(path: string, use: (database: SqliteDatabase) => Result): Result {
  const database = openDatabase(path, 5_000);
  try {
    return use(database);
  } finally {
    database.close();
  }
}

describe('legacy SQLite transient settlement', () => {
  it('lets SQLite checkpoint and remove identity-pinned WAL sidecars before reclassification', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-legacy-sqlite-settlement-'));
    roots.push(root);
    const path = join(root, 'sapilume.db');
    const { wal, shm } = withDatabase(path, (database) => {
      database.exec('CREATE TABLE owner_probe (value TEXT NOT NULL)');
      database.enableWriteAheadLog();
      database.run('INSERT INTO owner_probe (value) VALUES (?)', 'preserved');
      return { wal: readFileSync(`${path}-wal`), shm: readFileSync(`${path}-shm`) };
    });
    writeFileSync(`${path}-wal`, wal, { mode: 0o644 });
    writeFileSync(`${path}-shm`, shm, { mode: 0o644 });

    const snapshot = classifyLegacyInstallationRoot(root, { permitDatabaseTransients: true })!;
    const restoreDatabaseMode = settleLegacyDatabaseTransients(snapshot);

    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(existsSync(`${path}-shm`)).toBe(false);
    expect(classifyLegacyInstallationRoot(root)?.databaseTransients).toEqual([]);
    withDatabase(path, (verify) => {
      expect(verify.get<{ value: string }>('SELECT value FROM owner_probe')?.value).toBe('preserved');
    });
    restoreDatabaseMode();
    withDatabase(path, (recovered) => {
      expect(recovered.pragmaValue<string>('journal_mode')).toBe('wal');
    });
  });

  it('rejects a sidecar replaced after classification before opening SQLite', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-legacy-sqlite-settlement-'));
    roots.push(root);
    const path = join(root, 'sapilume.db');
    const { wal, shm } = withDatabase(path, (database) => {
      database.exec('CREATE TABLE owner_probe (value TEXT NOT NULL)');
      database.enableWriteAheadLog();
      database.run('INSERT INTO owner_probe (value) VALUES (?)', 'preserved');
      return { wal: readFileSync(`${path}-wal`), shm: readFileSync(`${path}-shm`) };
    });
    writeFileSync(`${path}-wal`, wal, { mode: 0o644 });
    writeFileSync(`${path}-shm`, shm, { mode: 0o644 });
    const snapshot = classifyLegacyInstallationRoot(root, { permitDatabaseTransients: true })!;
    rmSync(`${path}-shm`);
    writeFileSync(`${path}-shm`, shm, { mode: 0o644 });

    expect(() => settleLegacyDatabaseTransients(snapshot)).toThrow('identity changed before SQLite settlement');
    expect(existsSync(`${path}-wal`)).toBe(true);
  });
});
