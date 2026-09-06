import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';

import { runAllCleanups } from '../support/resource-cleanup.js';

interface LockOwner {
  readonly pid: number;
  readonly token: string;
  readonly acquiredAtMs: number;
  readonly processIdentity: string;
}

export interface ProcessDirectoryLock {
  readonly dataDir: string;
  isHeld(): boolean;
  syncDirectory(path: string): void;
  syncRegularFile(path: string): void;
  release(relocatedParent?: string): void;
}

export interface ProcessDirectoryLockPolicy {
  readonly lockDirectoryName: string;
  readonly publicationGraceMs?: number;
  readonly arbitrationPath?: ((canonicalParent: string) => string) | undefined;
  inProgress(dataDir: string, ownerPid: number | null): Error;
  invalid(path: string, detail: string, cause?: unknown): Error;
}

export interface ProcessDirectoryLockDurability {
  createFileIfMissingOrExact(path: string, content: string): boolean;
  /** Acquires a non-blocking exclusive OS lock held until closeSync(descriptor). */
  lockRegularFile(path: string, expectedContent: string): number;
  syncDirectory(path: string): void;
  syncRegularFile(path: string): void;
  /** Windows-only native process identity (UTC creation time, 'O' format); the POSIX branch keeps its own /bin/ps owner. */
  windowsProcessIdentity?(pid: number): string | null;
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function directoryStat(path: string, policy: ProcessDirectoryLockPolicy): Stats | null {
  try {
    const metadata = lstatSync(path);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw policy.invalid(path, 'reserved lock path must be a non-symbolic-link directory');
    }
    if (process.platform !== 'win32' && (metadata.mode & 0o7777) !== 0o700) {
      throw policy.invalid(path, 'lock directory must have exact owner-only mode 0700');
    }
    return metadata;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof Error && error.name.endsWith('Invalid')) throw error;
    throw policy.invalid(path, 'lock path cannot be inspected', error);
  }
}

function parentDirectoryStat(path: string, policy: ProcessDirectoryLockPolicy): Stats | null {
  try {
    const metadata = lstatSync(path);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw policy.invalid(path, 'lock parent is not a direct directory');
    return metadata;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof Error && error.name.endsWith('Invalid')) throw error;
    throw policy.invalid(path, 'lock parent cannot be inspected', error);
  }
}

function parseOwner(path: string, policy: ProcessDirectoryLockPolicy): LockOwner {
  let descriptor: number | null = null;
  try {
    const pathStat = lstatSync(path);
    if (
      pathStat.isSymbolicLink() ||
      !pathStat.isFile() ||
      pathStat.size < 1 ||
      pathStat.size > 512 ||
      (process.platform !== 'win32' && (pathStat.mode & 0o7777) !== 0o600)
    ) {
      throw policy.invalid(path, 'owner record is not one owner-only bounded regular file');
    }
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || !sameIdentity(pathStat, opened) || opened.size !== pathStat.size) {
      throw policy.invalid(path, 'owner record identity changed while opening');
    }
    const raw = readFileSync(descriptor, 'utf8');
    const value = JSON.parse(raw) as Partial<LockOwner>;
    if (
      !Number.isSafeInteger(value.pid) ||
      value.pid! <= 0 ||
      // A Windows owner record names a DWORD process id; a wider value is a
      // foreign or corrupted record, never an owner to probe natively.
      (process.platform === 'win32' && value.pid! > 4294967295) ||
      typeof value.token !== 'string' ||
      !/^[0-9a-f-]{36}$/u.test(value.token) ||
      !Number.isSafeInteger(value.acquiredAtMs) ||
      value.acquiredAtMs! < 0 ||
      typeof value.processIdentity !== 'string' ||
      value.processIdentity.length < 1 ||
      value.processIdentity.length > 128 ||
      /[\r\n\0]/u.test(value.processIdentity) ||
      raw !== JSON.stringify({ pid: value.pid, token: value.token, acquiredAtMs: value.acquiredAtMs, processIdentity: value.processIdentity })
    ) {
      throw policy.invalid(path, 'owner record is not the exact lock-owner contract');
    }
    return value as LockOwner;
  } catch (error) {
    if (error instanceof Error && error.name.endsWith('Invalid')) throw error;
    throw policy.invalid(path, 'owner record cannot be verified', error);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function systemProcessIdentity(pid: number, durability: ProcessDirectoryLockDurability): string | null {
  if (process.platform === 'win32') {
    if (typeof durability.windowsProcessIdentity !== 'function') throw new Error('WINDOWS_PROCESS_IDENTITY_OWNER_UNAVAILABLE');
    const identity = durability.windowsProcessIdentity(pid);
    return identity !== null && identity.length > 0 && identity.length <= 128 && !/[\r\n\0]/u.test(identity) ? identity : null;
  }
  const result = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
  if (result.error !== undefined || result.status !== 0) return null;
  const identity = result.stdout.trim();
  return identity.length > 0 && identity.length <= 128 && !/[\r\n\0]/u.test(identity) ? identity : null;
}

function ownerIsAlive(owner: LockOwner, durability: ProcessDirectoryLockDurability): boolean {
  if (process.platform === 'win32') {
    const identity = systemProcessIdentity(owner.pid, durability);
    return identity !== null && identity === owner.processIdentity;
  }
  const identity = systemProcessIdentity(owner.pid, durability);
  if (identity !== null) return identity === owner.processIdentity;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function removeExactLockDirectory(path: string): void {
  runAllCleanups('process lock directory could not be removed cleanly', [() => unlinkSync(join(path, 'owner.json')), () => rmdirSync(path)]);
}

function publishCandidate(
  parent: string,
  lockDir: string,
  token: string,
  policy: ProcessDirectoryLockPolicy,
  durability: ProcessDirectoryLockDurability,
): { readonly owner: LockOwner; readonly stat: Stats } | null {
  const candidate = `${lockDir}.claim-${token}`;
  const processIdentity = systemProcessIdentity(process.pid, durability);
  if (processIdentity === null) throw policy.invalid(parent, 'current process identity is unavailable');
  const owner: LockOwner = { pid: process.pid, token, acquiredAtMs: Date.now(), processIdentity };
  let candidateExists = false;
  try {
    mkdirSync(candidate, { mode: 0o700 });
    candidateExists = true;
    const descriptor = openSync(join(candidate, 'owner.json'), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      writeFileSync(descriptor, JSON.stringify(owner), 'utf8');
    } finally {
      closeSync(descriptor);
    }
    durability.syncRegularFile(join(candidate, 'owner.json'));
    durability.syncDirectory(candidate);
    // Node's directory rename may replace an existing empty directory on
    // POSIX. An ownerless reserved path is corruption, never a publish target.
    if (directoryStat(lockDir, policy) !== null) return null;
    try {
      renameSync(candidate, lockDir);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      return null;
    }
    candidateExists = false;
    durability.syncDirectory(parent);
    const stat = directoryStat(lockDir, policy);
    const reopened = parseOwner(join(lockDir, 'owner.json'), policy);
    if (stat === null || reopened.token !== token || reopened.pid !== process.pid || reopened.processIdentity !== processIdentity) {
      throw policy.invalid(lockDir, 'published lock did not reopen with the exact owner');
    }
    return { owner, stat };
  } finally {
    if (candidateExists) removeExactLockDirectory(candidate);
  }
}

function buildLease(
  parent: string,
  ownedParentStat: Stats,
  owner: LockOwner,
  ownedStat: Stats,
  arbitrationDescriptor: number,
  policy: ProcessDirectoryLockPolicy,
  durability: ProcessDirectoryLockDurability,
): ProcessDirectoryLock {
  let released = false;
  const stillOwnsAt = (leaseParent: string): boolean => {
    if (released) return false;
    const parentIdentity = parentDirectoryStat(leaseParent, policy);
    if (parentIdentity === null || !sameIdentity(parentIdentity, ownedParentStat)) return false;
    const currentLockDir = join(leaseParent, policy.lockDirectoryName);
    const currentStat = directoryStat(currentLockDir, policy);
    if (currentStat === null || !sameIdentity(currentStat, ownedStat)) return false;
    const currentOwner = parseOwner(join(currentLockDir, 'owner.json'), policy);
    return currentOwner.token === owner.token && currentOwner.pid === owner.pid && currentOwner.processIdentity === owner.processIdentity;
  };
  const stillOwns = (): boolean => stillOwnsAt(parent);
  return {
    dataDir: parent,
    isHeld: stillOwns,
    syncDirectory(path: string) {
      if (!stillOwns()) throw policy.invalid(path, 'lock durability requires the held owner token');
      durability.syncDirectory(path);
    },
    syncRegularFile(path: string) {
      if (!stillOwns()) throw policy.invalid(path, 'lock durability requires the held owner token');
      durability.syncRegularFile(path);
    },
    release(relocatedParent?: string) {
      if (released) return;
      const releaseParent = relocatedParent === undefined ? parent : realpathSync.native(relocatedParent);
      const currentLockDir = join(releaseParent, policy.lockDirectoryName);
      if (!stillOwnsAt(releaseParent)) throw policy.invalid(currentLockDir, 'held lock identity or owner token changed before release');
      const releasing = `${currentLockDir}.releasing-${owner.token}`;
      renameSync(currentLockDir, releasing);
      const moved = directoryStat(releasing, policy);
      if (moved === null || !sameIdentity(moved, ownedStat) || parseOwner(join(releasing, 'owner.json'), policy).token !== owner.token) {
        throw policy.invalid(releasing, 'lock identity changed while releasing');
      }
      released = true;
      runAllCleanups('process lock could not be released cleanly', [
        () => removeExactLockDirectory(releasing),
        () => durability.syncDirectory(releaseParent),
        () => closeSync(arbitrationDescriptor),
      ]);
    },
  };
}

/** One atomic directory-publication lock owner. Directory mtime is never authority. */
export function acquireProcessDirectoryLock(
  requestedDataDir: string,
  policy: ProcessDirectoryLockPolicy,
  durability: ProcessDirectoryLockDurability,
): ProcessDirectoryLock {
  let parentStat: Stats;
  try {
    mkdirSync(requestedDataDir, { recursive: true, mode: 0o700 });
    parentStat = lstatSync(requestedDataDir);
  } catch (error) {
    throw policy.invalid(requestedDataDir, 'lock parent cannot be created or inspected', error);
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw policy.invalid(requestedDataDir, 'lock parent must be a non-symbolic-link directory');
  }
  const parent = realpathSync.native(requestedDataDir);
  const lockDir = join(parent, policy.lockDirectoryName);
  const arbitrationPath = policy.arbitrationPath?.(parent) ?? `${lockDir}.arbitration`;
  const arbitrationContract = 'SAPILUME_PROCESS_DIRECTORY_LOCK_ARBITRATION_V1\n';
  let arbitrationDescriptor: number | null = null;
  try {
    let arbitrationFailure: unknown = null;
    for (let attempt = 0; attempt < 3 && arbitrationDescriptor === null; attempt += 1) {
      try {
        arbitrationDescriptor = durability.lockRegularFile(arbitrationPath, arbitrationContract);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'CONNECTOR_PATH_BUSY') throw policy.inProgress(parent, null);
        arbitrationFailure = error;
        let absent = false;
        try {
          lstatSync(arbitrationPath);
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === 'ENOENT') absent = true;
          else throw policy.invalid(arbitrationPath, 'lock arbitration file could not be inspected', statError);
        }
        if (!absent) throw policy.invalid(arbitrationPath, 'lock arbitration file could not be acquired', error);
        try {
          if (durability.createFileIfMissingOrExact(arbitrationPath, arbitrationContract)) {
            durability.syncRegularFile(arbitrationPath);
            durability.syncDirectory(parent);
          }
        } catch (creationFailure) {
          arbitrationFailure = creationFailure;
        }
      }
    }
    if (arbitrationDescriptor === null) {
      throw policy.invalid(arbitrationPath, 'lock arbitration file could not be acquired', arbitrationFailure);
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const published = publishCandidate(parent, lockDir, randomUUID(), policy, durability);
      if (published !== null) {
        const leaseDescriptor = arbitrationDescriptor;
        arbitrationDescriptor = null;
        return buildLease(parent, parentStat, published.owner, published.stat, leaseDescriptor, policy, durability);
      }

      const observedStat = directoryStat(lockDir, policy);
      if (observedStat === null) continue;
      const observedOwner = parseOwner(join(lockDir, 'owner.json'), policy);
      if (ownerIsAlive(observedOwner, durability)) throw policy.inProgress(parent, observedOwner.pid);

      const stale = `${lockDir}.stale-${observedOwner.token}`;
      try {
        renameSync(lockDir, stale);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw policy.invalid(lockDir, 'stale lock could not be isolated', error);
      }
      const moved = directoryStat(stale, policy);
      const movedOwner = parseOwner(join(stale, 'owner.json'), policy);
      if (moved === null || !sameIdentity(moved, observedStat) || movedOwner.token !== observedOwner.token) {
        throw policy.invalid(stale, 'stale-lock arbitration moved a different owner');
      }
      removeExactLockDirectory(stale);
      durability.syncDirectory(parent);
    }
    throw policy.inProgress(parent, null);
  } finally {
    if (arbitrationDescriptor !== null) closeSync(arbitrationDescriptor);
  }
}
