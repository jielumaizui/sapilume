import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';
import { cleanupAndRethrow, runAllCleanups } from '../support/resource-cleanup.js';

interface LockOwner {
  pid: number;
  token: string;
  acquiredAtMs: number;
}

export interface ProcessDirectoryLock {
  readonly dataDir: string;
  release(): void;
}

export interface ProcessDirectoryLockPolicy {
  readonly lockDirectoryName: string;
  readonly publicationGraceMs: number;
  inProgress(dataDir: string, ownerPid: number | null): Error;
  invalid(path: string, detail: string, cause?: unknown): Error;
}

function readOwner(ownerFile: string, policy: ProcessDirectoryLockPolicy): LockOwner | null {
  let raw: string;
  try {
    raw = readFileSync(ownerFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw policy.invalid(ownerFile, 'owner record cannot be read', error);
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw policy.invalid(ownerFile, 'owner record is not valid JSON', error);
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    !Number.isInteger((value as Partial<LockOwner>).pid) ||
    ((value as Partial<LockOwner>).pid as number) <= 0 ||
    typeof (value as Partial<LockOwner>).token !== 'string' ||
    ((value as Partial<LockOwner>).token as string).length === 0 ||
    typeof (value as Partial<LockOwner>).acquiredAtMs !== 'number' ||
    !Number.isFinite((value as Partial<LockOwner>).acquiredAtMs)
  ) {
    throw policy.invalid(ownerFile, 'owner record has an invalid shape');
  }
  return value as LockOwner;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function lockDirectoryStat(
  lockDir: string,
  policy: ProcessDirectoryLockPolicy,
): Stats | null {
  let stat: Stats;
  try {
    stat = lstatSync(lockDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw policy.invalid(lockDir, 'lock path cannot be inspected', error);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw policy.invalid(
      lockDir,
      'reserved lock path must be a non-symbolic-link directory',
    );
  }
  return stat;
}

function sameDirectory(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** Removes only the one owner file and then the now-empty reserved directory. */
function removeKnownLockDirectory(lockDir: string): void {
  runAllCleanups('process lock directory could not be removed cleanly', [
    () => rmSync(join(lockDir, 'owner.json'), { force: true }),
    () => rmdirSync(lockDir),
  ]);
}

function restoreUnexpectedRenamedDirectory(
  movedDir: string,
  lockDir: string,
  detail: string,
  policy: ProcessDirectoryLockPolicy,
): never {
  try {
    renameSync(movedDir, lockDir);
  } catch (error) {
    throw policy.invalid(
      movedDir,
      `${detail}; the unexpectedly moved directory also could not be restored`,
      error,
    );
  }
  throw policy.invalid(lockDir, detail);
}

function buildLease(
  dataDir: string,
  lockDir: string,
  ownerFile: string,
  token: string,
  ownedStat: Stats,
  policy: ProcessDirectoryLockPolicy,
): ProcessDirectoryLock {
  let released = false;
  return {
    dataDir,
    release() {
      if (released) {
        return;
      }
      const currentStat = lockDirectoryStat(lockDir, policy);
      if (currentStat === null) {
        released = true;
        return;
      }
      const current = readOwner(ownerFile, policy);
      if (current === null) {
        throw policy.invalid(ownerFile, 'owner record disappeared before release');
      }
      if (current.token !== token || !sameDirectory(currentStat, ownedStat)) {
        // This lease no longer owns the path. Never delete a newer owner.
        released = true;
        return;
      }

      const releasingDir = `${lockDir}.releasing-${token}`;
      renameSync(lockDir, releasingDir);
      const movedStat = lockDirectoryStat(releasingDir, policy);
      if (movedStat === null || !sameDirectory(movedStat, ownedStat)) {
        released = true;
        restoreUnexpectedRenamedDirectory(
          releasingDir,
          lockDir,
          'lock directory changed while it was being released',
          policy,
        );
      }
      // Renaming releases the arbitration path. Cleanup failure remains
      // visible, while a later operation can safely acquire a new lock.
      released = true;
      removeKnownLockDirectory(releasingDir);
    },
  };
}

/**
 * Cross-process directory lock with stale-owner recovery and inode/token
 * guards. It never recursively deletes an unexpected object.
 */
export function acquireProcessDirectoryLock(
  requestedDataDir: string,
  policy: ProcessDirectoryLockPolicy,
): ProcessDirectoryLock {
  mkdirSync(requestedDataDir, { recursive: true });
  const dataDir = realpathSync(requestedDataDir);
  const lockDir = join(dataDir, policy.lockDirectoryName);
  const ownerFile = join(lockDir, 'owner.json');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const token = randomUUID();
    try {
      mkdirSync(lockDir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }

      const observedStat = lockDirectoryStat(lockDir, policy);
      if (observedStat === null) {
        continue;
      }
      const owner = readOwner(ownerFile, policy);
      if (owner !== null && processIsAlive(owner.pid)) {
        throw policy.inProgress(dataDir, owner.pid);
      }
      if (owner === null && Date.now() - observedStat.mtimeMs < policy.publicationGraceMs) {
        throw policy.inProgress(dataDir, null);
      }

      const staleDir = `${lockDir}.stale-${randomUUID()}`;
      try {
        renameSync(lockDir, staleDir);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        throw renameError;
      }
      const movedStat = lockDirectoryStat(staleDir, policy);
      if (movedStat === null || !sameDirectory(movedStat, observedStat)) {
        restoreUnexpectedRenamedDirectory(
          staleDir,
          lockDir,
          'stale-lock arbitration observed a different directory',
          policy,
        );
      }
      removeKnownLockDirectory(staleDir);
      continue;
    }

    try {
      writeFileSync(
        ownerFile,
        JSON.stringify({ pid: process.pid, token, acquiredAtMs: Date.now() } satisfies LockOwner),
        { encoding: 'utf8', flag: 'wx', mode: 0o600 },
      );
    } catch (error) {
      cleanupAndRethrow(error, 'process lock publication failed and its directory remained', [
        () => removeKnownLockDirectory(lockDir),
      ]);
    }
    const ownedStat = lockDirectoryStat(lockDir, policy);
    if (ownedStat === null) {
      throw policy.invalid(lockDir, 'lock disappeared immediately after publication');
    }
    return buildLease(dataDir, lockDir, ownerFile, token, ownedStat, policy);
  }

  throw policy.inProgress(dataDir, null);
}
