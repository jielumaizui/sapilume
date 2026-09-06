import { basename, dirname, join } from 'node:path';
import { config } from '../config.js';
import { acquireProcessDirectoryLock, type ProcessDirectoryLock } from './process-directory-lock.js';
import { nativeLockDurability } from './native-lock-durability.js';

export class CoreAlreadyRunning extends Error {
  readonly code = 'CORE_ALREADY_RUNNING';

  constructor(
    readonly dataDir: string,
    readonly ownerPid: number | null,
  ) {
    super(ownerPid === null ? `another Sapilume core owns ${dataDir}` : `Sapilume core process ${ownerPid} already owns ${dataDir}`);
    this.name = 'CoreAlreadyRunning';
  }
}

/** The reserved lock path exists, but is not a lock Sapilume can safely own or clean. */
export class CoreInstanceLockInvalid extends Error {
  readonly code = 'CORE_INSTANCE_LOCK_INVALID';

  constructor(
    readonly path: string,
    detail: string,
    cause?: unknown,
  ) {
    super(`Sapilume core lock is invalid at ${path}: ${detail}`);
    this.name = 'CoreInstanceLockInvalid';
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

export interface CoreInstanceLock extends ProcessDirectoryLock {}

export const coreInstanceLockArbitrationPath = (canonicalDataDir: string): string =>
  join(dirname(canonicalDataDir), `.${basename(canonicalDataDir)}.sapilume-core-lock.arbitration`);

/** Owns one canonical data directory before SQLite is opened. */
export function acquireCoreInstanceLock(requestedDataDir: string): CoreInstanceLock {
  return acquireProcessDirectoryLock(
    requestedDataDir,
    {
      lockDirectoryName: '.sapilume-core.lock',
      arbitrationPath: coreInstanceLockArbitrationPath,
      publicationGraceMs: config.coreInstanceLockPublicationGraceMs.value,
      inProgress: (dataDir, ownerPid) => new CoreAlreadyRunning(dataDir, ownerPid),
      invalid: (path, detail, cause) => new CoreInstanceLockInvalid(path, detail, cause),
    },
    nativeLockDurability,
  );
}
