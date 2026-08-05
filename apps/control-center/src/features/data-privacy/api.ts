import {
  BackupCreateResponseSchema,
  BackupPreviewSchema,
  BackupRestoreResponseSchema,
} from '@sapilume/core/control-center-contract';
import { ApiCommandError, authenticatedClient } from '../../api/authenticated-client';

export async function createBackup(destinationPath?: string) {
  return BackupCreateResponseSchema.parse(
    await authenticatedClient.postJson(
      '/api/v1/backup/create',
      destinationPath === undefined ? {} : { destinationPath },
    ),
  );
}

export async function restoreBackup(path: string, confirmReintroduceOldData: boolean) {
  return BackupRestoreResponseSchema.parse(
    await authenticatedClient.postJson('/api/v1/backup/restore', {
      path,
      confirmReintroduceOldData,
    }),
  );
}

export function backupPreviewOf(error: unknown) {
  if (error instanceof ApiCommandError && error.code === 'RESTORE_MAY_REINTRODUCE_OLD_DATA') {
    const parsed = BackupPreviewSchema.safeParse(error.details?.['backup']);
    return parsed.success ? parsed.data : null;
  }
  return null;
}
