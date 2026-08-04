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
      try {
        const candidate = openDatabase(dbPath, busyTimeoutMs);
        if (databaseReadable(candidate)) {
          currentDb = candidate;
        } else {
          candidate.close();
        }
      } catch {
        currentDb = null;
      }
    }

    const staged = await stageRestoredDatabase(
      {
        dataDir,
        dbPath,
        credentials: input.platform.credentials,
        migrationsDir,
        sqliteBusyTimeoutMs: busyTimeoutMs,
      },
      input.backupPath,
    );

    let outcome: 'merged' | 'default-deny';
    try {
      outcome = applyCurrentSafetyStateOrDefaultDeny(
        staged.stagingDb,
        { db: currentDb, exists },
        {
          confirmReintroduceOldData: input.confirmReintroduceOldData,
          preview: staged.preview,
        },
      );
      sealStagedDatabase(staged);
    } catch (error) {
      if (staged.stagingDb.isOpen) {
        staged.stagingDb.close();
      }
      cleanupStagedRestore(staged.stagingPath);
      if (currentDb !== null && currentDb.isOpen) {
        currentDb.close();
      }
      throw error;
    }

    if (currentDb !== null) {
      try {
        checkpointTruncate(currentDb);
      } catch {
        // Best-effort durability for the pre-restore copy.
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
        } finally {
          verify.close();
        }
      });
    } catch (error) {
      cleanupStagedRestore(staged.stagingPath);
      throw new RestoreSwitchFailed(error);
    }
    return { backup: staged.preview, mergedCurrentState: outcome === 'merged' };
  } finally {
    lock.release();
  }
}
