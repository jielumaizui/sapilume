import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { databaseReadable, restorableDatabaseLogicalIssue } from '../adapters/sqlite/backup-restore-support.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { databasePlatformPolicyFor } from './database-platform-policy.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { config } from '../config.js';
import type { InstallLifecyclePlatformAdapter } from '../platform/platform-adapter.js';
import { ActivityLog } from '../support/activity-log.js';
import type { InstallLayout } from './install-layout.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { defaultMigrationsDir } from './paths.js';
import { databaseSwitchPlatformPolicyFor } from './database-switch-platform-policy.js';
import {
  RestoreSwitchFailed,
  assertCurrentRestoreFence,
  reconcileStagedRestore,
  sealStagedDatabase,
  stageRestoredDatabase,
  type BackupRestorePreview,
} from './backup-restore.js';

export interface OfflineRestoreResult {
  backup: BackupRestorePreview;
  mergedCurrentState: boolean;
}

export async function restoreOfflineBackup(input: {
  layout: InstallLayout;
  backupPath: string;
  platform: InstallLifecyclePlatformAdapter;
  migrationsDir?: string | undefined;
}): Promise<OfflineRestoreResult> {
  const lock = acquireInstallationLifecycleLock(input.layout.controlRoot, 'INSTALLER', nativeLockDurability);
  const databaseSwitch = databaseSwitchPlatformPolicyFor(input.platform.kind);
  const databasePolicy = databasePlatformPolicyFor(input.platform.kind);
  let currentDb: SqliteDatabase | null = null;
  let staged: Awaited<ReturnType<typeof stageRestoredDatabase>> | null = null;
  let primaryFailure: unknown = undefined;
  let failed = false;
  try {
    const lifecycleStore = new InstallationLifecycleStore(input.layout.lifecycleStorePath);
    const lifecycle = lifecycleStore.read();
    if (
      lifecycle === null ||
      lifecycle.coordinatorPayload.currentOperation !== null ||
      lifecycle.launcherControl.operationControl !== null ||
      lifecycle.launcherControl.installationState.mode !== 'ACTIVE' ||
      lifecycle.launcherControl.applicationBarrier.mode !== 'OPEN' ||
      lifecycle.launcherControl.operationalHealth !== 'HEALTHY'
    ) {
      throw new Error('OFFLINE_RESTORE_REQUIRES_ONE_STABLE_ACTIVE_LIFECYCLE');
    }
    const pair = lifecycle.launcherControl.installationState.activePair;
    const dataDir = pair.dataDir;
    const dbPath = join(dataDir, 'sapilume.db');
    databaseSwitch.recover(dbPath);
    const migrationsDir = input.migrationsDir ?? defaultMigrationsDir;
    const busyTimeoutMs = config.sqliteBusyTimeoutMs.value;

    if (existsSync(dbPath)) {
      const candidate = databasePolicy.openDatabase(dbPath, busyTimeoutMs);
      if (databaseReadable(candidate)) currentDb = candidate;
      else candidate.close();
    }
    const currentInstallation = currentDb?.get<{
      installation_id: string;
      control_center_port: number;
      data_generation_id: string | null;
      active_pair_binding_id: string | null;
    }>(`SELECT installation_id, control_center_port, data_generation_id, active_pair_binding_id
        FROM app_installations`);
    const installationId = lifecycle.launcherControl.installationId;
    const controlCenterPort = lifecycle.launcherControl.controlCenterPort;
    if (
      currentInstallation !== undefined &&
      (currentInstallation.installation_id !== installationId ||
        currentInstallation.control_center_port !== controlCenterPort ||
        currentInstallation.data_generation_id !== pair.dataGenerationId ||
        currentInstallation.active_pair_binding_id !== pair.activePairBindingId)
    )
      throw new Error('OFFLINE_RESTORE_ACTIVE_PAIR_BINDING_MISMATCH');

    staged = await stageRestoredDatabase(
      {
        dataDir,
        dbPath,
        credentials: input.platform.credentials,
        migrationsDir,
        sqliteBusyTimeoutMs: busyTimeoutMs,
        physicalFiles: databaseSwitch.physicalFiles,
        databasePolicy,
      },
      input.backupPath,
    );
    const reconciliation = reconcileStagedRestore({
      staged,
      currentDb,
      installationId,
      controlCenterPort,
      credentials: input.platform.credentials,
    });
    new SqliteInstallationRepository(staged.stagingDb).bindActivePair({
      installationId,
      controlCenterPort,
      dataGenerationId: pair.dataGenerationId,
      activePairBindingId: pair.activePairBindingId,
    });
    if (currentDb !== null && reconciliation.snapshot !== null) {
      assertCurrentRestoreFence(currentDb, reconciliation.snapshot);
    }
    await sealStagedDatabase(staged);
    if (currentDb !== null) {
      currentDb.checkpointWriteAheadLog();
      currentDb.close();
      currentDb = null;
    }

    try {
      const validateAdoptedDatabase = (adoptedPath: string): void => {
        const verify = databasePolicy.openDatabase(adoptedPath, busyTimeoutMs);
        try {
          runMigrations(verify, migrationsDir);
          const issue = restorableDatabaseLogicalIssue(verify, installationId);
          if (issue !== null) throw new Error(`RESTORED_DATABASE_STATE_CORRUPT: ${issue}`);
          new SqliteInstallationRepository(verify).assertActivePairBinding({
            installationId,
            controlCenterPort,
            dataGenerationId: pair.dataGenerationId,
            activePairBindingId: pair.activePairBindingId,
          });
          new ActivityLog(verify).record(
            'BACKUP_RESTORED',
            'backup',
            input.backupPath,
            reconciliation.outcome === 'merged'
              ? `restored global backup from ${new Date(staged!.preview.createdAtMs).toISOString()}`
              : `restored global backup with default-deny authorization from ${new Date(staged!.preview.createdAtMs).toISOString()}`,
          );
          verify.checkpointWriteAheadLog();
        } finally {
          verify.close();
        }
      };
      await databaseSwitch.adopt(dbPath, staged.stagingPath, validateAdoptedDatabase);
    } catch (error) {
      throw new RestoreSwitchFailed(error);
    }
    return { backup: staged.preview, mergedCurrentState: reconciliation.outcome === 'merged' };
  } catch (error) {
    primaryFailure = error;
    failed = true;
    throw error;
  } finally {
    const cleanups: Array<() => void> = [
      () => {
        if (currentDb?.isOpen) currentDb.close();
      },
      () => {
        if (staged?.stagingDb.isOpen) staged.stagingDb.close();
      },
      () => {
        if (staged !== null) databaseSwitch.physicalFiles.cleanupDatabaseFileSet(staged.stagingPath);
      },
      () => {
        if (lock.isHeld()) lock.release();
      },
    ];
    databasePolicy.settleOperation({ failed, primary: primaryFailure, cleanups });
  }
}
