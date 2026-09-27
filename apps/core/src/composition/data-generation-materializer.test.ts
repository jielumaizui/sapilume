import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { materializeDataGeneration } from './data-generation-materializer.js';
import { defaultMigrationsDir } from './paths.js';

const roots: string[] = [];
const databases: SqliteDatabase[] = [];
afterEach(() => {
  runAllCleanups('data generation materializer fixture cleanup failed', [
    ...databases
      .splice(0)
      .reverse()
      .map((database) => () => database.close()),
    ...roots
      .splice(0)
      .reverse()
      .map((root) => () => rmSync(root, { recursive: true, force: true })),
  ]);
});

describe('data generation materializer', () => {
  it('creates one generation and persists its exact SQLite binding', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-data-generation-'));
    roots.push(root);
    const installationId = randomUUID();
    const dataGenerationId = randomUUID();
    const activePairBindingId = randomUUID().replaceAll('-', '');
    const result = materializeDataGeneration({
      generationsRoot: join(root, 'generations'),
      dataGenerationId,
      activePairBindingId,
      installationId,
      controlCenterPort: 43119,
      migrationsDir: defaultMigrationsDir,
      platform: 'darwin',
    });
    expect(result.schemaVersion).toBe(51);
    expect(readdirSync(result.dataDir)).toEqual(['data-generation-owner.scj1', 'sapilume.db']);
    // POSIX attests the exact 0o600; Windows synthesizes 0o666 for an owner-writable file.
    expect(Number(lstatSync(join(result.dataDir, 'sapilume.db'), { bigint: true }).mode & 0o777n)).toBe(process.platform === 'win32' ? 0o666 : 0o600);
    const database = openDatabase(join(result.dataDir, 'sapilume.db'), 5_000);
    databases.push(database);
    expect(new SqliteInstallationRepository(database).get()).toMatchObject({
      installationId,
      dataGenerationId,
      activePairBindingId,
      controlCenterPort: 43119,
    });
  });
});
