import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertCapabilityRuntimeQuiescent } from '../adapters/capability-runtime/quickjs-fence.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { coreInstanceLockArbitrationPath, coreInstanceLockPolicy } from './core-instance-lock-policy.js';
import {
  acquireProcessDirectoryArbitration,
  acquireProcessDirectoryLock,
  assertProcessDirectoryLockIdle,
  type ProcessDirectoryArbitration,
  type ProcessDirectoryLock,
  type ProcessDirectoryLockDurability,
  type ProcessDirectoryLockPolicy,
} from './process-directory-lock.js';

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

/** The same default-root key is shared with legacy Core before any root/control mutation. */
export function acquireInstallationRootArbitration(
  installationRoot: string,
  role: InstallationLifecycleLockRole,
  durability: ProcessDirectoryLockDurability,
): ProcessDirectoryArbitration {
  mkdirSync(dirname(installationRoot), { recursive: true, mode: 0o700 });
  return acquireProcessDirectoryArbitration(
    installationRoot,
    {
      ...coreInstanceLockPolicy,
      inProgress: (_root, pid) => new InstallationLifecycleInProgress(join(installationRoot, 'control'), pid, role),
      invalid: (path, detail, cause) => new InstallationLifecycleLockInvalid(path, detail, cause),
    },
    durability,
  );
}

function lifecycleLockPolicy(role: InstallationLifecycleLockRole): ProcessDirectoryLockPolicy {
  return {
    lockDirectoryName: 'installation-lifecycle.lock',
    inProgress: (root, pid) => new InstallationLifecycleInProgress(root, pid, role),
    invalid: (path, detail, cause) => new InstallationLifecycleLockInvalid(path, detail, cause),
  };
}

export function assertInstallationLifecycleIdle(rootLock: ProcessDirectoryLock, durability: ProcessDirectoryLockDurability): void {
  rootLock.arbitration.assertHeldFor(rootLock.dataDir, coreInstanceLockArbitrationPath(rootLock.dataDir));
  assertProcessDirectoryLockIdle(join(rootLock.dataDir, 'control'), lifecycleLockPolicy('INSTALLER'), durability);
}

/** Both typed consumers use the existing single process-directory-lock algorithm. */
export function acquireInstallationLifecycleLock(
  controlRoot: string,
  role: InstallationLifecycleLockRole,
  durability: ProcessDirectoryLockDurability,
  rootArbitration?: ProcessDirectoryArbitration,
): InstallationLifecycleLockBaton {
  const gate = rootArbitration ?? acquireInstallationRootArbitration(dirname(controlRoot), role, durability);
  let baton: InstallationLifecycleLockBaton;
  try {
    gate.assertHeldFor(dirname(controlRoot), coreInstanceLockArbitrationPath(gate.directory));
    baton = acquireProcessDirectoryLock(controlRoot, lifecycleLockPolicy(role), durability);
    if (role === 'INSTALLER') {
      try {
        assertCapabilityRuntimeQuiescent(join(controlRoot, 'runtime'), durability);
        assertCapabilityRuntimeQuiescent(dirname(controlRoot), durability);
      } catch (error) {
        cleanupAndRethrow(error, 'capability child exclusion and installer lock release failed', [() => baton.release()]);
      }
    }
  } catch (error) {
    if (rootArbitration === undefined) cleanupAndRethrow(error, 'lifecycle acquisition and root gate release failed', [() => gate.release()]);
    throw error;
  }
  if (rootArbitration === undefined) {
    try {
      gate.release();
    } catch (error) {
      cleanupAndRethrow(error, 'root gate release and lifecycle cleanup failed', [() => baton.release()]);
    }
  }
  return baton;
}
