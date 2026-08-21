import { config } from '../config.js';
import { acquireProcessDirectoryLock, type ProcessDirectoryLock, type ProcessDirectoryLockDurability } from './process-directory-lock.js';

export type InstallationLifecycleLockRole = 'CORE' | 'INSTALLER';
export interface InstallationLifecycleLockBaton extends ProcessDirectoryLock {}

export class InstallationLifecycleInProgress extends Error {
  readonly code = 'INSTALLATION_LIFECYCLE_IN_PROGRESS';

  constructor(
    readonly controlRoot: string,
    readonly ownerPid: number | null,
    readonly role: InstallationLifecycleLockRole,
  ) {
    super(
      ownerPid === null
        ? `another Sapilume process owns the installation lifecycle at ${controlRoot}`
        : `Sapilume process ${ownerPid} owns the installation lifecycle at ${controlRoot}`,
    );
    this.name = 'InstallationLifecycleInProgress';
  }
}

export class InstallationLifecycleLockInvalid extends Error {
  readonly code = 'INSTALLATION_LIFECYCLE_LOCK_INVALID';

  constructor(
    readonly path: string,
    detail: string,
    cause?: unknown,
  ) {
    super(`Sapilume installation lifecycle lock is invalid at ${path}: ${detail}`);
    this.name = 'InstallationLifecycleLockInvalid';
    if (cause !== undefined) this.cause = cause;
  }
}

/** Both typed consumers use the existing single process-directory-lock algorithm. */
export function acquireInstallationLifecycleLock(
  controlRoot: string,
  role: InstallationLifecycleLockRole,
  durability: ProcessDirectoryLockDurability,
): InstallationLifecycleLockBaton {
  return acquireProcessDirectoryLock(
    controlRoot,
    {
      lockDirectoryName: 'installation-lifecycle.lock',
      publicationGraceMs: config.coreInstanceLockPublicationGraceMs.value,
      inProgress: (canonicalControlRoot, ownerPid) => new InstallationLifecycleInProgress(canonicalControlRoot, ownerPid, role),
      invalid: (path, detail, cause) => new InstallationLifecycleLockInvalid(path, detail, cause),
    },
    durability,
  );
}
