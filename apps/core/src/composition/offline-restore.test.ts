import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { FakePlatformAdapter, InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { createBackup } from './backup-restore.js';
import {
  canonicalDataUseScopeJson,
  dataUseScopeAllAny,
} from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { restoreOfflineBackup } from './offline-restore.js';
import { defaultMigrationsDir } from './paths.js';

const directories: string[] = [];
function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-offline-global-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('offline global restore', () => {
  it('restores to a fresh data directory with default-deny authorization', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const sourceDir = temporaryDirectory();
    const sourceDb = openDatabase(join(sourceDir, 'sapilume.db'), 1_000);
    runMigrations(sourceDb, defaultMigrationsDir);
    sourceDb.run(`INSERT INTO app_installations VALUES ('archive-installation',43119,1)`);
    sourceDb.run(`INSERT INTO uc_users VALUES ('user-1','zh','done',1,1)`);
    sourceDb.run(`INSERT INTO dl_data_use_grants
      (permission_id,use_kind,user_id,scope_json,state,generation,retention_policy,created_at_ms,updated_at_ms)
      VALUES ('grant-1','NEW_FILE_IMPORT','user-1',?,'granted',1,'SESSION',1,1)`,
      canonicalDataUseScopeJson(dataUseScopeAllAny()));
    const backup = await createBackup(
      {
        dataDir: sourceDir,
        dbPath: join(sourceDir, 'sapilume.db'),
        credentials,
        installationId: 'archive-installation',
        migrationsDir: defaultMigrationsDir,
        sqliteBusyTimeoutMs: 1_000,
      },
      sourceDb,
    );
    sourceDb.close();

    const targetDir = temporaryDirectory();
    const result = await restoreOfflineBackup({
      dataDir: targetDir,
      backupPath: backup.path,
      platform: new FakePlatformAdapter(targetDir, credentials),
    });
    expect(result.mergedCurrentState).toBe(false);
    const restored = openDatabase(join(targetDir, 'sapilume.db'), 1_000);
    expect(restored.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual({ count: 0 });
    expect(restored.get('SELECT restore_epoch FROM sl_schema_metadata')).toEqual({ restore_epoch: 1 });
    restored.close();
  });
});
