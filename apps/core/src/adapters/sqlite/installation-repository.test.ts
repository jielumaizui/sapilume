import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { SqliteInstallationRepository } from './installation-repository.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('SQLite active-pair binding projection', () => {
  it('binds and verifies only the exact lifecycle-store projection tuple', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-installation-binding-'));
    roots.push(root);
    const db = openDatabase(join(root, 'sapilume.db'), 1000);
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
    db.close();
  });
});
