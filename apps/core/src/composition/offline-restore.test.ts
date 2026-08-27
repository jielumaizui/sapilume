import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { MacosPlatformAdapter } from '../platform/macos-platform.js';
import { baselineDatabasePhysicalFiles, createBackup } from './backup-restore.js';
import { canonicalDataUseScopeJson, dataUseScopeAllAny } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { restoreOfflineBackup } from './offline-restore.js';
import { defaultMigrationsDir } from './paths.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { resolveInstallLayout } from './install-layout.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { nativeLockDurability } from './native-lock-durability.js';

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
    sourceDb.run(`INSERT INTO app_installations VALUES ('archive-installation',43119,1,NULL,NULL)`);
    sourceDb.run(`INSERT INTO uc_users VALUES ('user-1','zh','done',1,1)`);
    sourceDb.run(
      `INSERT INTO dl_data_use_grants
      (permission_id,use_kind,user_id,scope_json,state,generation,retention_policy,created_at_ms,updated_at_ms)
      VALUES ('grant-1','NEW_FILE_IMPORT','user-1',?,'granted',1,'SESSION',1,1)`,
      canonicalDataUseScopeJson(dataUseScopeAllAny()),
    );
    const backup = await createBackup(
      {
        dataDir: sourceDir,
        dbPath: join(sourceDir, 'sapilume.db'),
        credentials,
        installationId: 'archive-installation',
        migrationsDir: defaultMigrationsDir,
        sqliteBusyTimeoutMs: 1_000,
        physicalFiles: baselineDatabasePhysicalFiles,
      },
      sourceDb,
    );
    sourceDb.close();

    const targetDir = temporaryDirectory();
    const layout = resolveInstallLayout({ HOME: join(targetDir, 'home') }, targetDir);
    const lifecycle = lifecyclePayloadFixture(targetDir, 'ACTIVE');
    if (lifecycle.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture is not active');
    mkdirSync(lifecycle.launcherControl.installationState.activePair.dataDir, { recursive: true });
    mkdirSync(layout.controlRoot, { recursive: true });
    const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'INSTALLER', nativeLockDurability);
    new InstallationLifecycleStore(layout.lifecycleStorePath).create(lifecycle, baton);
    baton.release();
    const result = await restoreOfflineBackup({
      layout,
      backupPath: backup.path,
      platform: new MacosPlatformAdapter(credentials),
    });
    expect(result.mergedCurrentState).toBe(false);
    const restored = openDatabase(join(lifecycle.launcherControl.installationState.activePair.dataDir, 'sapilume.db'), 1_000);
    expect(restored.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual({ count: 0 });
    expect(restored.get('SELECT restore_epoch FROM sl_schema_metadata')).toEqual({ restore_epoch: 1 });
    restored.close();
  });
});
