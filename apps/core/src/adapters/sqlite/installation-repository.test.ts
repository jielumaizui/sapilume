import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { SqliteInstallationRepository } from './installation-repository.js';

const roots: string[] = [];
const databases: SqliteDatabase[] = [];
afterEach(() => {
  const failures: unknown[] = [];
  for (const database of databases.splice(0).reverse()) {
    try {
      database.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0).reverse()) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'installation repository fixture cleanup failed');
});

describe('SQLite active-pair binding projection', () => {
  it('binds and verifies only the exact lifecycle-store projection tuple', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-installation-binding-'));
    roots.push(root);
    const db = openDatabase(join(root, 'sapilume.db'), 1000);
    databases.push(db);
    runMigrations(db, defaultMigrationsDir);
    const repository = new SqliteInstallationRepository(db);
    repository.create(43119, 'installation');
    const binding = {
      installationId: 'installation',
      controlCenterPort: 43119,
      dataGenerationId: 'data-generation',
      activePairBindingId: 'active-pair-binding',
    };
    repository.bindActivePair(binding);

    expect(repository.get()).toMatchObject({
      installationId: 'installation',
      controlCenterPort: 43119,
      dataGenerationId: 'data-generation',
      activePairBindingId: 'active-pair-binding',
    });
    expect(() => repository.assertActivePairBinding(binding)).not.toThrow();
    expect(() => repository.assertActivePairBinding({ ...binding, activePairBindingId: 'foreign' })).toThrow('BINDING_MISMATCH');
    expect(() => repository.bindActivePair({ ...binding, installationId: 'foreign' })).toThrow('BINDING_TARGET_MISMATCH');
  });
});
