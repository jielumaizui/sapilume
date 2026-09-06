import { basename, dirname, join } from 'node:path';
import { config } from '../config.js';
import { acquireProcessDirectoryLock, type ProcessDirectoryLock } from './process-directory-lock.js';
import { nativeLockDurability } from './native-lock-durability.js';

export class InstallerOperationInProgress extends Error {
  readonly code = 'INSTALLER_OPERATION_IN_PROGRESS';

  constructor(
    readonly dataDir: string,
    readonly ownerPid: number | null,
  ) {
    super(ownerPid === null ? `another Sapilume installer operation owns ${dataDir}` : `Sapilume installer process ${ownerPid} already owns ${dataDir}`);
    this.name = 'InstallerOperationInProgress';
  }
}

export class InstallerOperationLockInvalid extends Error {
  readonly code = 'INSTALLER_OPERATION_LOCK_INVALID';

  constructor(
    readonly path: string,
    detail: string,
    cause?: unknown,
  ) {
    super(`Sapilume installer lock is invalid at ${path}: ${detail}`);
    this.name = 'InstallerOperationLockInvalid';
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

const installerOperationLockArbitrationPath = (canonicalDataDir: string): string =>
  join(dirname(canonicalDataDir), `.${basename(canonicalDataDir)}.sapilume-installer-lock.arbitration`);

export function acquireInstallerOperationLock(dataDir: string): ProcessDirectoryLock {
  return acquireProcessDirectoryLock(
    dataDir,
    {
      lockDirectoryName: '.sapilume-installer.lock',
      arbitrationPath: installerOperationLockArbitrationPath,
      publicationGraceMs: config.coreInstanceLockPublicationGraceMs.value,
      inProgress: (canonicalDataDir, ownerPid) => new InstallerOperationInProgress(canonicalDataDir, ownerPid),
      invalid: (path, detail, cause) => new InstallerOperationLockInvalid(path, detail, cause),
    },
    nativeLockDurability,
  );
}
