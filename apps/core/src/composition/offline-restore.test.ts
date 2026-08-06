import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { DataUseKind } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { UserControl } from '../modules/user-control/user-control.js';
import {
  FakePlatformAdapter,
  InMemorySecureCredentialStore,
} from '../platform/platform-adapter.js';
import { createBackup } from './backup-restore.js';
import { restoreOfflineBackup } from './offline-restore.js';
import { defaultMigrationsDir } from './paths.js';
import { startCore, type RunningCore } from './root.js';

function grantOverviewOf(db: SqliteDatabase, useKind: DataUseKind) {
  const overview = new DataLifecycle(new SqliteDataLifecycleRepository(db))
    .listUseOverviews()
    .find((entry) => entry.useKind === useKind);
  if (overview === undefined) {
    throw new Error(`missing use kind ${useKind}`);
  }
  return overview;
}


const NOT_DETECTED_PROBE = {
  probeCodex: () =>
    Promise.resolve({
      cli: { version: null, error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    }),
};

const PLUGIN_NOT_INSTALLED_PROBE = {
  probeCodexPlugin: () =>
    Promise.resolve({
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      definitionDigest: null,
      error: null,
    }),
};

const tempDirs: string[] = [];
const openDbs: SqliteDatabase[] = [];
const running: RunningCore[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.close();
  }
  while (openDbs.length > 0) {
    const db = openDbs.pop() as SqliteDatabase;
    if (db.isOpen) {
      db.close();
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-offline-restore-'));
  tempDirs.push(dir);
  return dir;
}

/** Builds a data directory with a real database and one project, then backs it up. */
async function seedWithBackup(): Promise<{
  backupPath: string;
  credentials: InMemorySecureCredentialStore;
}> {
  const dir = makeDir();
  // One credential store plays the machine Keychain: backup creation and
  // every later restore share it, whatever the data directory is.
  const credentials = new InMemorySecureCredentialStore();
  const platform = new FakePlatformAdapter(dir, credentials);
  const db = openDatabase(join(dir, 'sapilume.db'), 1000);
  openDbs.push(db);
  runMigrations(db, defaultMigrationsDir);
  const userControl = new UserControl(new SqliteUserControlRepository(db));
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
  userControl.createProject('offline-alpha');
  dataLifecycle.grantScopedUse({ useKind: 'NEW_CONVERSATION_CAPTURE', userId: userControl.getState().userId });
  const backup = await createBackup(
    {
      dataDir: dir,
      dbPath: join(dir, 'sapilume.db'),
      credentials: platform.credentials,
      installationId: 'installation-offline',
      migrationsDir: defaultMigrationsDir,
      sqliteBusyTimeoutMs: 1000,
    },
    db,
    undefined,
  );
  db.close();
  return { backupPath: backup.path, credentials };
}

describe('offline restore (current database cannot serve)', () => {
  it('refuses to restore beside a running core', async () => {
    const { backupPath, credentials } = await seedWithBackup();
    const dataDir = makeDir();
    const platform = new FakePlatformAdapter(dataDir, credentials);
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      autoOpen: false,
    });
    running.push(core);

    await expect(
      restoreOfflineBackup({
        dataDir,
        backupPath,
        confirmReintroduceOldData: true,
        platform,
      }),
    ).rejects.toMatchObject({ code: 'CORE_ALREADY_RUNNING' });
  });

  it('restores into a damaged data directory only with explicit confirmation, default-deny', async () => {
    const { backupPath, credentials } = await seedWithBackup();
    const dataDir = makeDir();
    const platform = new FakePlatformAdapter(dataDir, credentials);
    writeFileSync(join(dataDir, 'sapilume.db'), 'CORRUPTED-BEYOND-REPAIR');

    await expect(
      restoreOfflineBackup({
        dataDir,
        backupPath,
        confirmReintroduceOldData: false,
        platform,
      }),
    ).rejects.toMatchObject({ code: 'RESTORE_MAY_REINTRODUCE_OLD_DATA' });

    const result = await restoreOfflineBackup({
      dataDir,
      backupPath,
      confirmReintroduceOldData: true,
      platform,
    });
    expect(result.mergedCurrentState).toBe(false);

    // The restored database boots and carries the backup content with
    // permissions forced to default deny.
    const restored = openDatabase(join(dataDir, 'sapilume.db'), 1000);
    openDbs.push(restored);
    runMigrations(restored, defaultMigrationsDir);
    expect(
      new SqliteUserControlRepository(restored).listProjects().map((project) => project.name),
    ).toEqual(['offline-alpha']);
    const deniedCapture = grantOverviewOf(restored, 'NEW_CONVERSATION_CAPTURE');
    expect(deniedCapture.generation).toBe(3);
    expect(deniedCapture.grants.length).toBeGreaterThan(0);
    expect(deniedCapture.grants.every((grant) => grant.state === 'revoked')).toBe(true);
  });

  it('merges safety state when the current database is readable (core merely stopped)', async () => {
    const { backupPath, credentials } = await seedWithBackup();
    const dataDir = makeDir();
    const platform = new FakePlatformAdapter(dataDir, credentials);

    // Boot a core once so the data directory has a real current database,
    // then stop it (offline restore requires the lock to be free).
    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      autoOpen: false,
    });
    await core.close();
    running.pop();

    const result = await restoreOfflineBackup({
      dataDir,
      backupPath,
      confirmReintroduceOldData: false,
      platform,
    });
    expect(result.mergedCurrentState).toBe(true);

    const restored = openDatabase(join(dataDir, 'sapilume.db'), 1000);
    openDbs.push(restored);
    expect(
      new SqliteUserControlRepository(restored).listProjects().map((project) => project.name),
    ).toEqual(['offline-alpha']);
    // Current db had capture revoked at gen 1; the backup granted it (gen 2).
    // The current (no active grant) state wins the merge: capture stays denied.
    const mergedLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(restored));
    const mergedUserId = new SqliteUserControlRepository(restored).getOrCreate().userId;
    expect(
      mergedLifecycle.checkEligibility({
        useKind: 'NEW_CONVERSATION_CAPTURE',
        scope: {
          userId: mergedUserId,
          agentRegistrationId: null,
          projectId: null,
          sourceId: null,
          operationId: null,
          processingLocation: null,
          providerId: null,
          profileGeneration: null,
        },
      }).eligible,
    ).toBe(false);
  });

  it('restores into a fresh data directory without a confirmation flag', async () => {
    const { backupPath, credentials } = await seedWithBackup();
    const dataDir = makeDir();
    const platform = new FakePlatformAdapter(dataDir, credentials);

    const result = await restoreOfflineBackup({
      dataDir,
      backupPath,
      confirmReintroduceOldData: false,
      platform,
    });
    expect(result.mergedCurrentState).toBe(false);

    const core = await startCore({
      codexProbe: NOT_DETECTED_PROBE,
      codexPluginProbe: PLUGIN_NOT_INSTALLED_PROBE,
      dataDir,
      platform,
      autoOpen: false,
    });
    running.push(core);
    expect(core.url).toContain('http://');
  });
});
