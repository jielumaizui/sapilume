import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { databaseReadable, restorableDatabaseLogicalIssue } from '../adapters/sqlite/backup-restore-support.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { pendingDatabaseChildren } from '../adapters/sqlite/database-integrity.js';
import { databasePlatformPolicyFor } from './database-platform-policy.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { config } from '../config.js';
import type { InstallLifecyclePlatformAdapter } from '../platform/platform-adapter.js';
import { ActivityLog } from '../support/activity-log.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import type { InstallLayout } from './install-layout.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { defaultMigrationsDir } from './paths.js';
import { databaseSwitchPlatformPolicyFor } from './database-switch-platform-policy.js';
import { type AdoptedDatabaseCommit, databaseFileRollbackBlocked, RestoreCommittedCompletionFailed } from './database-switch-contract.js';
import { BackupFileRetirementFailed } from './database-switch-contract.js';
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
  cleanupPending: boolean;
}

export async function restoreOfflineBackup(input: {
  layout: InstallLayout;
  backupPath: string;
  platform: InstallLifecyclePlatformAdapter;
  migrationsDir?: string | undefined;
  signal?: AbortSignal | undefined;
}): Promise<OfflineRestoreResult> {
  const lock = acquireInstallationLifecycleLock(input.layout.controlRoot, 'INSTALLER', nativeLockDurability);
  const databaseSwitch = databaseSwitchPlatformPolicyFor(input.platform.kind);
  const databasePolicy = databasePlatformPolicyFor(input.platform.kind);
  let currentDb: SqliteDatabase | null = null;
  let staged: Awaited<ReturnType<typeof stageRestoredDatabase>> | null = null;
  const validator: { database: SqliteDatabase | null } = { database: null };
  let adoption: AdoptedDatabaseCommit | null = null;
  let failedStage: BackupFileRetirementFailed | null = null;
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
      currentDb = databasePolicy.openDatabase(dbPath, busyTimeoutMs);
      if (!databaseReadable(currentDb)) {
        currentDb.close();
        currentDb = null;
      }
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
      undefined,
      input.signal,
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
    await sealStagedDatabase(staged, input.signal);
    input.signal?.throwIfAborted();
    if (currentDb !== null) {
      currentDb.checkpointWriteAheadLog();
      currentDb.close();
      currentDb = null;
    }

    try {
      const validateAdoptedDatabase = (adoptedPath: string): void => {
        const verify = databasePolicy.openDatabase(adoptedPath, busyTimeoutMs);
        validator.database = verify;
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
        } catch (error) {
          cleanupAndRethrow(error, 'restored database validation and close both failed', [() => verify.close()]);
        }
        verify.close();
      };
      adoption = await databaseSwitch.adopt(
        dbPath,
        staged.stagingPath,
        validateAdoptedDatabase,
        () => validator.database === null || !validator.database.isOpen,
      );
    } catch (error) {
      throw new RestoreSwitchFailed(error);
    }
    return { backup: staged.preview, mergedCurrentState: reconciliation.outcome === 'merged', cleanupPending: adoption.cleanupPending !== null };
  } catch (error) {
    if (error instanceof BackupFileRetirementFailed) failedStage = error;
    primaryFailure = error;
    failed = true;
    throw error;
  } finally {
    const failures: unknown[] = [];
    const readers = pendingDatabaseChildren(primaryFailure);
    const handles = [currentDb, staged?.stagingDb, validator.database, failedStage?.database];
    // One final close attempt for every registered handle. File cleanup and
    // serialization release depend on observed retirement, not on exceptions.
    for (const database of handles) {
      try {
        if (database?.isOpen) database.close();
      } catch (error) {
        failures.push(error);
      }
    }
    if (adoption === null && staged !== null && !staged.stagingDb.isOpen && !databaseFileRollbackBlocked(primaryFailure)) {
      try {
        databaseSwitch.physicalFiles.cleanupDatabaseFileSet(staged.stagingPath);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failedStage !== null && !failedStage.database.isOpen && readers.length === 0) {
      try {
        databaseSwitch.physicalFiles.cleanupDatabaseFileSet(failedStage.databasePath);
      } catch (error) {
        failures.push(error);
      }
    }
    if (readers.length > 0) {
      failures.push(...readers);
      // Keep the original lifecycle owner until exact close. Failed scratch
      // files remain for the existing locked startup sweep.
      void Promise.all(readers.map((reader) => reader.settlement)).then(() => {
        const lateFailures: unknown[] = [];
        for (const database of handles) {
          try {
            if (database?.isOpen) database.close();
          } catch (error) {
            lateFailures.push(error);
          }
        }
        if (handles.every((database) => database?.isOpen !== true)) {
          try {
            lock.release();
          } catch (error) {
            lateFailures.push(error);
          }
        }
        if (lateFailures.length > 0) {
          process.stderr.write('[sapilume] offline restore retirement after database child close failed; files retained\n');
          process.exitCode = 1;
        }
      });
    } else if (handles.every((database) => database?.isOpen !== true)) {
      try {
        lock.release();
      } catch (error) {
        failures.push(error);
      }
    } else {
      failures.push(new Error('OFFLINE_RESTORE_DATABASE_RETIREMENT_INCOMPLETE: files and lifecycle lock retained until process exit'));
    }
    if (failures.length > 0) {
      const failure = new AggregateError(failed ? [primaryFailure, ...failures] : failures, 'offline restore cleanup was incomplete');
      if (adoption !== null) throw new RestoreCommittedCompletionFailed(failure);
      throw failure;
    }
  }
}
