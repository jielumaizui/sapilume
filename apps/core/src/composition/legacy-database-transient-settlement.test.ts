import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { settleLegacyDatabaseTransients } from './legacy-database-transient-settlement.js';
import { classifyLegacyInstallationRoot } from './legacy-installation-snapshot.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('legacy SQLite transient settlement', () => {
  it('lets SQLite checkpoint and remove identity-pinned WAL sidecars before reclassification', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-legacy-sqlite-settlement-'));
    roots.push(root);
    const path = join(root, 'sapilume.db');
    const database = openDatabase(path, 5_000);
    database.exec('CREATE TABLE owner_probe (value TEXT NOT NULL)');
    database.enableWriteAheadLog();
    database.run('INSERT INTO owner_probe (value) VALUES (?)', 'preserved');
    const wal = readFileSync(`${path}-wal`);
    const shm = readFileSync(`${path}-shm`);
    database.close();
    writeFileSync(`${path}-wal`, wal, { mode: 0o644 });
    writeFileSync(`${path}-shm`, shm, { mode: 0o644 });

    const snapshot = classifyLegacyInstallationRoot(root, { permitDatabaseTransients: true })!;
    const restoreDatabaseMode = settleLegacyDatabaseTransients(snapshot);

    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(existsSync(`${path}-shm`)).toBe(false);
    expect(classifyLegacyInstallationRoot(root)?.databaseTransients).toEqual([]);
    const verify = openDatabase(path, 5_000);
    expect(verify.get<{ value: string }>('SELECT value FROM owner_probe')?.value).toBe('preserved');
    verify.close();
    restoreDatabaseMode();
    const recovered = openDatabase(path, 5_000);
    expect(recovered.pragmaValue<string>('journal_mode')).toBe('wal');
    recovered.close();
  });

  it('rejects a sidecar replaced after classification before opening SQLite', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-legacy-sqlite-settlement-'));
    roots.push(root);
    const path = join(root, 'sapilume.db');
    const database = openDatabase(path, 5_000);
    database.exec('CREATE TABLE owner_probe (value TEXT NOT NULL)');
    database.enableWriteAheadLog();
    database.run('INSERT INTO owner_probe (value) VALUES (?)', 'preserved');
    const wal = readFileSync(`${path}-wal`);
    const shm = readFileSync(`${path}-shm`);
    database.close();
    writeFileSync(`${path}-wal`, wal, { mode: 0o644 });
    writeFileSync(`${path}-shm`, shm, { mode: 0o644 });
    const snapshot = classifyLegacyInstallationRoot(root, { permitDatabaseTransients: true })!;
    rmSync(`${path}-shm`);
    writeFileSync(`${path}-shm`, shm, { mode: 0o644 });

    expect(() => settleLegacyDatabaseTransients(snapshot)).toThrow('identity changed before SQLite settlement');
    expect(existsSync(`${path}-wal`)).toBe(true);
  });
});
