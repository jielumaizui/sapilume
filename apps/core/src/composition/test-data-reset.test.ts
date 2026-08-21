import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { defaultMigrationsDir } from './paths.js';
import { type ResetTestDataRefused, executeTestDataReset, planTestDataReset } from './test-data-reset.js';

const directories: string[] = [];

function temporaryParent(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-reset-contract-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

function createLegacyFixture(parent: string): string {
  const dataDir = join(parent, 'explicit-test-data');
  mkdirSync(dataDir);
  const database = openDatabase(join(dataDir, 'sapilume.db'), 1_000);
  database.exec(`
    CREATE TABLE app_installations (
      installation_id TEXT PRIMARY KEY,
      control_center_port INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL
    );
    INSERT INTO app_installations VALUES ('test-installation', 43119, 1);
    CREATE TABLE uc_projects (project_id TEXT PRIMARY KEY);
  `);
  database.close();
  return dataDir;
}

describe('explicit test-data reset plan and execute', () => {
  it('binds execute to the unchanged inventory and moves the old directory recoverably', () => {
    const parent = temporaryParent();
    const dataDir = createLegacyFixture(parent);
    const plan = planTestDataReset({ dataDir, defaultProductionDataDir: join(parent, 'production') });

    expect(plan.family).toBe('retired-schema-test');
    expect(plan.installationId).toBe('test-installation');
    expect(plan.inventory.map((item) => item.relativePath)).toEqual(['sapilume.db']);
    expect(plan.planDigest).toMatch(/^[a-f0-9]{64}$/);

    const result = executeTestDataReset({
      dataDir,
      planDigest: plan.planDigest,
      defaultProductionDataDir: join(parent, 'production'),
      migrationsDir: defaultMigrationsDir,
    });
    expect(result.recoveryDirectory).toMatch(/explicit-test-data\.pre-global-/);
    expect(readFileSync(join(result.recoveryDirectory, 'sapilume.db')).byteLength).toBeGreaterThan(0);

    const database = openDatabase(join(dataDir, 'sapilume.db'), 1_000);
    expect(database.get('SELECT schema_family FROM sl_schema_metadata')).toEqual({
      schema_family: 'sapilume-global-v1',
    });
    database.close();
  });

  it('refuses production paths and inventory drift before moving anything', () => {
    const parent = temporaryParent();
    const dataDir = createLegacyFixture(parent);
    expect(() => planTestDataReset({ dataDir, defaultProductionDataDir: dataDir })).toThrowError(
      expect.objectContaining<Partial<ResetTestDataRefused>>({ code: 'RESET_TARGET_REFUSED' }),
    );

    const plan = planTestDataReset({ dataDir, defaultProductionDataDir: join(parent, 'production') });
    const database = openDatabase(join(dataDir, 'sapilume.db'), 1_000);
    database.run('INSERT INTO uc_projects VALUES (?)', 'drift');
    database.close();
    expect(() =>
      executeTestDataReset({
        dataDir,
        planDigest: plan.planDigest,
        defaultProductionDataDir: join(parent, 'production'),
        migrationsDir: defaultMigrationsDir,
      }),
    ).toThrowError(expect.objectContaining<Partial<ResetTestDataRefused>>({ code: 'RESET_PLAN_STALE' }));
  });

  it('builds and verifies the global replacement before moving the locked legacy directory', () => {
    const parent = temporaryParent();
    const dataDir = createLegacyFixture(parent);
    const invalidMigrations = join(parent, 'invalid-migrations');
    mkdirSync(invalidMigrations);
    const plan = planTestDataReset({ dataDir, defaultProductionDataDir: join(parent, 'production') });

    expect(() =>
      executeTestDataReset({
        dataDir,
        planDigest: plan.planDigest,
        defaultProductionDataDir: join(parent, 'production'),
        migrationsDir: invalidMigrations,
      }),
    ).toThrow();

    const database = openDatabase(join(dataDir, 'sapilume.db'), 1_000);
    expect(database.get('SELECT installation_id FROM app_installations')).toEqual({
      installation_id: 'test-installation',
    });
    expect(database.get('SELECT count(*) AS count FROM uc_projects')).toEqual({ count: 0 });
    database.close();
    expect(readdirSync(parent).some((name) => name.includes('.pre-global-'))).toBe(false);
  });
});
