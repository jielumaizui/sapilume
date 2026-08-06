import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkpointTruncate,
  databaseReadable,
} from '../adapters/sqlite/backup-restore-support.js';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { config } from '../config.js';
import type { PlatformAdapter } from '../platform/platform-adapter.js';
import { ActivityLog } from '../support/activity-log.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import { defaultMigrationsDir } from './paths.js';
import {
  RestoreSwitchFailed,
  adoptStagedDatabase,
  applyCurrentSafetyStateOrDefaultDeny,
  cleanupStagedRestore,
  recoverInterruptedSwitch,
  sealStagedDatabase,
  stageRestoredDatabase,
  type BackupRestorePreview,
  type StagedRestore,
} from './backup-restore.js';

export interface OfflineRestoreResult {
  backup: BackupRestorePreview;
  /** false: the current database was unreadable/missing, permissions are default-deny. */
  mergedCurrentState: boolean;
}

/**
 * Offline restore (F0-10): the only entry point that works when the current
 * database is so damaged the core cannot boot. The instance lock guarantees
 * no running core is serving the same data directory; a running core must
 * restore through the Control Center instead. After the file switch the
 * restored database is opened and migrated once to prove it boots, and the
 * restore is recorded in its activity log.
 */
export async function restoreOfflineBackup(input: {
  dataDir?: string | undefined;
  backupPath: string;
  confirmReintroduceOldData: boolean;
  platform: PlatformAdapter;
  migrationsDir?: string | undefined;
}): Promise<OfflineRestoreResult> {
  const requestedDataDir =
    input.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? input.platform.defaultDataDir();
  const lock = acquireCoreInstanceLock(requestedDataDir);
  let result: OfflineRestoreResult;
  try {
    const dataDir = lock.dataDir;
    const dbPath = join(dataDir, 'sapilume.db');
    // A crash inside an earlier restore switch leaves only the pre-restore
    // copy; recover it before judging readability.
    recoverInterruptedSwitch(dbPath);
    const migrationsDir = input.migrationsDir ?? defaultMigrationsDir;
    const busyTimeoutMs = config.sqliteBusyTimeoutMs.value;

    const exists = existsSync(dbPath);
    let currentDb: SqliteDatabase | null = null;
    if (exists) {
      let candidate: SqliteDatabase | null = null;
      try {
        candidate = openDatabase(dbPath, busyTimeoutMs);
        if (databaseReadable(candidate)) {
          currentDb = candidate;
          candidate = null;
        }
      } catch {
        currentDb = null;
      } finally {
        if (candidate !== null && candidate.isOpen) {
          candidate.close();
        }
      }
    }

    let staged: StagedRestore;
    try {
      staged = await stageRestoredDatabase(
        {
          dataDir,
          dbPath,
          credentials: input.platform.credentials,
          migrationsDir,
          sqliteBusyTimeoutMs: busyTimeoutMs,
        },
        input.backupPath,
      );
    } catch (error) {
      cleanupAndRethrow(error, 'offline restore staging failed and the current database stayed open', [
        () => {
          if (currentDb !== null && currentDb.isOpen) {
            currentDb.close();
          }
        },
      ]);
    }

    let outcome: 'merged' | 'default-deny';
    try {
      outcome = applyCurrentSafetyStateOrDefaultDeny(
        staged.stagingDb,
        { db: currentDb, exists },
        {
          confirmReintroduceOldData: input.confirmReintroduceOldData,
          preview: staged.preview,
        },
        {
          requestedDataDir,
          // The offline path cannot trust the current database's identity;
          // staging reconciliation never runs the failure projection anyway.
          installationId: null,
          credentials: input.platform.credentials,
        },
      );
      sealStagedDatabase(staged);
      if (currentDb !== null) {
        if (outcome === 'merged') {
          checkpointTruncate(currentDb);
        } else {
          try {
            checkpointTruncate(currentDb);
          } catch {
            // The explicitly confirmed unreadable-current path still preserves
            // the main file and WAL/SHM set as its exact rollback image.
          }
        }
        currentDb.close();
      }

      try {
        adoptStagedDatabase(dbPath, staged.stagingPath, (adoptedPath) => {
          const verify = openDatabase(adoptedPath, busyTimeoutMs);
          try {
            runMigrations(verify, migrationsDir);
            new ActivityLog(verify).record(
              'BACKUP_RESTORED',
              'backup',
              input.backupPath,
              outcome === 'merged'
                ? `restored backup from ${new Date(staged.preview.createdAtMs).toISOString()}`
                : `restored backup from ${new Date(staged.preview.createdAtMs).toISOString()} with default-deny permissions (offline, current database unreadable or absent)`,
            );
          } catch (error) {
            cleanupAndRethrow(error, 'restored database validation failed and its handle stayed open', [
              () => verify.close(),
            ]);
          }
          verify.close();
        });
      } catch (error) {
        throw new RestoreSwitchFailed(error);
      }
    } catch (error) {
      cleanupAndRethrow(error, 'offline restore failed and one or more resources remained', [
        () => {
          if (staged.stagingDb.isOpen) {
            staged.stagingDb.close();
          }
        },
        () => cleanupStagedRestore(staged.stagingPath),
        () => {
          if (currentDb !== null && currentDb.isOpen) {
            currentDb.close();
          }
        },
      ]);
    }
    result = { backup: staged.preview, mergedCurrentState: outcome === 'merged' };
  } catch (error) {
    cleanupAndRethrow(error, 'offline restore failed and its instance lock could not release', [
      () => lock.release(),
    ]);
  }
  lock.release();
  return result;
}
