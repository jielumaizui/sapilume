import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { canonicalDataUseScopeJson, dataUseScopeAllAny } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { MacosPlatformAdapter } from '../platform/macos-platform.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { baselineDatabasePhysicalFiles, createBackup } from './backup-restore.js';
import { resolveInstallLayout } from './install-layout.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { restoreOfflineBackup } from './offline-restore.js';
import { defaultMigrationsDir } from './paths.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];
const batons: InstallationLifecycleLockBaton[] = [];
function temporaryDirectory() {
  const directory = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-offline-global-'), directories);
  return directory;
}
afterEach(() => {
  const failures: unknown[] = [];
  for (const database of databases.splice(0).reverse()) {
    try {
      if (database.isOpen) database.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const baton of batons.splice(0).reverse()) {
    try {
      if (baton.isHeld()) baton.release();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const directory of directories.splice(0).reverse()) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'offline restore fixture cleanup failed');
});

function closeTrackedDatabase(database: SqliteDatabase): void {
  database.close();
  const index = databases.indexOf(database);
  if (index >= 0) databases.splice(index, 1);
}

function releaseTrackedBaton(baton: InstallationLifecycleLockBaton): void {
  baton.release();
  const index = batons.indexOf(baton);
  if (index >= 0) batons.splice(index, 1);
}

describe('offline global restore', () => {
  it('restores to a fresh data directory with default-deny authorization', async () => {
    const credentials = new InMemorySecureCredentialStore();
    const sourceDir = temporaryDirectory();
    const sourceDb = openDatabase(join(sourceDir, 'sapilume.db'), 1_000);
    databases.push(sourceDb);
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
    closeTrackedDatabase(sourceDb);

    const targetDir = temporaryDirectory();
    const layout = resolveInstallLayout({ HOME: join(targetDir, 'home') }, targetDir);
    const lifecycle = lifecyclePayloadFixture(targetDir, 'ACTIVE');
    if (lifecycle.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture is not active');
    mkdirSync(lifecycle.launcherControl.installationState.activePair.dataDir, { recursive: true });
    mkdirSync(layout.controlRoot, { recursive: true });
    const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'INSTALLER', nativeLockDurability);
    batons.push(baton);
    new InstallationLifecycleStore(layout.lifecycleStorePath).create(lifecycle, baton);
    releaseTrackedBaton(baton);
    const result = await restoreOfflineBackup({
      layout,
      backupPath: backup.path,
      platform: new MacosPlatformAdapter(credentials),
    });
    expect(result.mergedCurrentState).toBe(false);
    const restored = openDatabase(join(lifecycle.launcherControl.installationState.activePair.dataDir, 'sapilume.db'), 1_000);
    databases.push(restored);
    expect(restored.get('SELECT count(*) AS count FROM dl_data_use_grants')).toEqual({ count: 0 });
    expect(restored.get('SELECT restore_epoch FROM sl_schema_metadata')).toEqual({ restore_epoch: 1 });
    closeTrackedDatabase(restored);
  });
});
