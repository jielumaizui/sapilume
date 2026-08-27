import { assertWindowsOwnerOnlyPath, sealWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import type { BackupSnapshotSecurity } from './backup-restore.js';

/** Finalizes one closed rollback snapshot as an explicit protected Windows file. */
export const windowsBackupSnapshotSecurity: BackupSnapshotSecurity = Object.freeze({
  finalizeClosedSnapshot(path: string) {
    sealWindowsOwnerOnlyPath(path, false);
    assertWindowsOwnerOnlyPath(path, false);
  },
});
