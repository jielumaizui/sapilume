import { coreInstanceLockPolicy } from './core-instance-lock-policy.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { acquireProcessDirectoryLock, type ProcessDirectoryLock } from './process-directory-lock.js';

export { CoreAlreadyRunning, CoreInstanceLockInvalid, coreInstanceLockArbitrationPath } from './core-instance-lock-policy.js';

export interface CoreInstanceLock extends ProcessDirectoryLock {}

/** Owns one canonical data directory before SQLite is opened. */
export function acquireCoreInstanceLock(requestedDataDir: string, expectedParent?: { readonly dev: bigint; readonly ino: bigint }): CoreInstanceLock {
  return acquireProcessDirectoryLock(requestedDataDir, coreInstanceLockPolicy, nativeLockDurability, expectedParent);
}
