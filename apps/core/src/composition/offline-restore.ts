import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkpointTruncate,
  databaseReadable,
  restorableDatabaseLogicalIssue,
} from '../adapters/sqlite/backup-restore-support.js';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { config } from '../config.js';
import type { PlatformAdapter } from '../platform/platform-adapter.js';
import { ActivityLog } from '../support/activity-log.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import { defaultMigrationsDir } from './paths.js';
import {
  RestoreSwitchFailed,
  adoptStagedDatabase,
  assertCurrentRestoreFence,
  cleanupStagedRestore,
  recoverInterruptedSwitch,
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
  dataDir?: string | undefined;
  backupPath: string;
  platform: PlatformAdapter;
  migrationsDir?: string | undefined;
}): Promise<OfflineRestoreResult> {
  const requestedDataDir = input.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? input.platform.defaultDataDir();
  const lock = acquireCoreInstanceLock(requestedDataDir);
  let currentDb: SqliteDatabase | null = null;
  let staged: Awaited<ReturnType<typeof stageRestoredDatabase>> | null = null;
  try {
    const dataDir = lock.dataDir;
    const dbPath = join(dataDir, 'sapilume.db');
    recoverInterruptedSwitch(dbPath);
    const migrationsDir = input.migrationsDir ?? defaultMigrationsDir;
    const busyTimeoutMs = config.sqliteBusyTimeoutMs.value;

    if (existsSync(dbPath)) {
      const candidate = openDatabase(dbPath, busyTimeoutMs);
      if (databaseReadable(candidate)) currentDb = candidate;
      else candidate.close();
    }
    const currentInstallation = currentDb?.get<{
      installation_id: string;
      control_center_port: number;
    }>('SELECT installation_id, control_center_port FROM app_installations');
    const installationId = currentInstallation?.installation_id ?? randomUUID();
    const controlCenterPort = currentInstallation?.control_center_port ?? config.controlCenterDefaultPort.value;

    staged = await stageRestoredDatabase(
      { dataDir, dbPath, credentials: input.platform.credentials, migrationsDir, sqliteBusyTimeoutMs: busyTimeoutMs },
      input.backupPath,
    );
    const reconciliation = reconcileStagedRestore({
      staged,
      currentDb,
      installationId,
      controlCenterPort,
    });
    if (currentDb !== null && reconciliation.snapshot !== null) {
      assertCurrentRestoreFence(currentDb, reconciliation.snapshot);
    }
    await sealStagedDatabase(staged);
    if (currentDb !== null) {
      checkpointTruncate(currentDb);
      currentDb.close();
      currentDb = null;
    }

    try {
      await adoptStagedDatabase(dbPath, staged.stagingPath, (adoptedPath) => {
        const verify = openDatabase(adoptedPath, busyTimeoutMs);
        try {
          runMigrations(verify, migrationsDir);
          const issue = restorableDatabaseLogicalIssue(verify, installationId);
          if (issue !== null) throw new Error(`RESTORED_DATABASE_STATE_CORRUPT: ${issue}`);
          new ActivityLog(verify).record(
            'BACKUP_RESTORED',
            'backup',
            input.backupPath,
            reconciliation.outcome === 'merged'
              ? `restored global backup from ${new Date(staged!.preview.createdAtMs).toISOString()}`
              : `restored global backup with default-deny authorization from ${new Date(staged!.preview.createdAtMs).toISOString()}`,
          );
          checkpointTruncate(verify);
        } finally {
          verify.close();
        }
      });
    } catch (error) {
      throw new RestoreSwitchFailed(error);
    }
    return { backup: staged.preview, mergedCurrentState: reconciliation.outcome === 'merged' };
  } finally {
    if (currentDb?.isOpen) currentDb.close();
    if (staged?.stagingDb.isOpen) staged.stagingDb.close();
    if (staged !== null) cleanupStagedRestore(staged.stagingPath);
    lock.release();
  }
}
