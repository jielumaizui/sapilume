import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, opendirSync, readSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { NativeDirectoryIdentity, NativeRegularFileIdentity, secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';

import { cleanupAndRethrow, runAllCleanups } from '../support/resource-cleanup.js';

interface LockOwner {
  readonly pid: number;
  readonly token: string;
  readonly acquiredAtMs: number;
  readonly processIdentity: string;
}

const LOCK_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const ARBITRATION_CONTRACT = 'SAPILUME_PROCESS_DIRECTORY_LOCK_ARBITRATION_V1\n';
const MAX_RECOVERED_LOCK_RESIDUES = 64;

export interface ProcessDirectoryLock {
  readonly dataDir: string;
  readonly arbitration: ProcessDirectoryArbitration;
  isHeld(): boolean;
  /** Rebinds only the same physical token parent after its owner renames it. */
  relocate(parent: string): void;
  /** Keep the live token while a managed child acquires the root gate. */
  yieldArbitration(): void;
  reacquireArbitration(): void;
  /** Proves this lease, arbitration and at most one exact terminal Store are the entire parent. */
  assertOnlyAdministrativeEntries(terminalStore?: NativeRegularFileIdentity): void;
  syncDirectory(path: string): void;
  syncRegularFile(path: string): void;
  release(relocatedParent?: string): void;
}

export interface ProcessDirectoryLockPolicy {
  readonly lockDirectoryName: string;
  readonly arbitrationPath?: ((canonicalParent: string) => string) | undefined;
  inProgress(dataDir: string, ownerPid: number | null): Error;
  invalid(path: string, detail: string, cause?: unknown): Error;
}

export interface ProcessDirectoryLockDurability
  extends Pick<
    typeof secureNativeFiles,
    | 'describeDirectory'
    | 'describeOwnerOnlyRegularFile'
    | 'openOwnerOnlyRegularFile'
    | 'ownerOnlyDirectoryEntries'
    | 'removeOwnerOnlyArtifactRegularFile'
    | 'removeOwnerOnlyDirectory'
    | 'createOwnerOnlyDirectory'
    | 'createOwnerOnlyRegularFile'
  > {
  createFileIfMissingOrExact(path: string, content: string, ...parentIdentity: [] | [dev: bigint, ino: bigint]): boolean;
  /** Acquires a non-blocking exclusive OS lock held until closeSync(descriptor). */
  lockRegularFile(path: string, expectedContent: string): number;
  syncDirectory(path: string): void;
  syncRegularFile(path: string): void;
  /** Windows-only native process identity (UTC creation time, 'O' format); the POSIX branch keeps its own /bin/ps owner. */
  windowsProcessIdentity?(pid: number): string | null;
  /** Installer-only child exclusion; the stable launcher's CORE role never probes child fences. */
  acquireProcessFence?(path: string): number | null;
}

function sameIdentity(
  left: { readonly dev: number | bigint; readonly ino: number | bigint },
  right: { readonly dev: number | bigint; readonly ino: number | bigint },
): boolean {
  return BigInt(left.dev) === BigInt(right.dev) && BigInt(left.ino) === BigInt(right.ino);
}

function directoryStat(path: string, policy: ProcessDirectoryLockPolicy, durability: ProcessDirectoryLockDurability): NativeDirectoryIdentity | null {
  try {
    return durability.describeDirectory(path, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof Error && error.name.endsWith('Invalid')) throw error;
    throw policy.invalid(path, 'lock path cannot be inspected', error);
  }
}

function parentDirectoryStat(path: string, policy: ProcessDirectoryLockPolicy, durability: ProcessDirectoryLockDurability): NativeDirectoryIdentity | null {
  try {
    return durability.describeDirectory(path, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof Error && error.name.endsWith('Invalid')) throw error;
    throw policy.invalid(path, 'lock parent cannot be inspected', error);
  }
}

function sameFile(left: NativeRegularFileIdentity, right: NativeRegularFileIdentity): boolean {
  return sameIdentity(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.changeNs === right.changeNs;
}

function parseOwner(
  path: string,
  policy: ProcessDirectoryLockPolicy,
  durability: ProcessDirectoryLockDurability,
): { readonly owner: LockOwner; readonly file: NativeRegularFileIdentity } {
  let descriptor: number | null = null;
  try {
    const pathStat = durability.describeOwnerOnlyRegularFile(path, true);
    if (pathStat.size < 1 || pathStat.size > 512) {
      throw policy.invalid(path, 'owner record is not one owner-only bounded regular file');
    }
    descriptor = durability.openOwnerOnlyRegularFile(path, pathStat.dev, pathStat.ino, pathStat.size, pathStat.mtimeNs, pathStat.changeNs, true);
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || !sameIdentity(pathStat, opened) || opened.size !== BigInt(pathStat.size)) {
      throw policy.invalid(path, 'owner record identity changed while opening');
    }
    // An extending writer cannot turn a bounded owner record into an unbounded read.
    const bytes = Buffer.alloc(513);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(descriptor, bytes, size, bytes.length - size, size);
      if (count === 0) break;
      size += count;
    }
    if (size !== pathStat.size || !sameFile(pathStat, durability.describeOwnerOnlyRegularFile(path, true))) {
      throw policy.invalid(path, 'owner record changed while reading');
    }
    const raw = bytes.subarray(0, size).toString('utf8');
    const value = JSON.parse(raw) as Partial<LockOwner>;
    if (
      !Number.isSafeInteger(value.pid) ||
      value.pid! <= 0 ||
      // A Windows owner record names a DWORD process id; a wider value is a
      // foreign or corrupted record, never an owner to probe natively.
      (process.platform === 'win32' && value.pid! > 4294967295) ||
      typeof value.token !== 'string' ||
      !LOCK_TOKEN.test(value.token) ||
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
    return { owner: value as LockOwner, file: pathStat };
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
    if (identity !== null && (identity.length === 0 || identity.length > 128 || /[\r\n\0]/u.test(identity))) {
      throw new Error('WINDOWS_PROCESS_IDENTITY_OWNER_INVALID');
    }
    return identity;
  }
  const result = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 1_000, maxBuffer: 1024, killSignal: 'SIGKILL' });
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

function lockEntries(path: string, policy: ProcessDirectoryLockPolicy, durability: ProcessDirectoryLockDurability): readonly string[] {
  let entries: readonly string[];
  try {
    entries = durability.ownerOnlyDirectoryEntries(path, 2);
  } catch (error) {
    throw policy.invalid(path, 'lock directory entries cannot be verified', error);
  }
  if (entries.length > 1 || (entries.length === 1 && entries[0] !== 'owner.json')) {
    throw policy.invalid(path, 'lock directory contains unknown entries');
  }
  return entries;
}

function removeExactLockDirectory(
  path: string,
  parent: NativeDirectoryIdentity,
  expected: NativeDirectoryIdentity,
  token: string,
  allowEmpty: boolean,
  policy: ProcessDirectoryLockPolicy,
  durability: ProcessDirectoryLockDurability,
): void {
  const current = directoryStat(path, policy, durability);
  const currentParent = parentDirectoryStat(dirname(path), policy, durability);
  if (current === null || currentParent === null || !sameIdentity(current, expected) || !sameIdentity(currentParent, parent)) {
    throw policy.invalid(path, 'lock cleanup directory or parent identity changed');
  }
  const entries = lockEntries(path, policy, durability);
  if (entries.length === 0) {
    if (!allowEmpty) throw policy.invalid(path, 'canonical lock owner is absent');
  } else {
    const record = parseOwner(join(path, 'owner.json'), policy, durability);
    if (record.owner.token !== token) throw policy.invalid(path, 'lock cleanup owner token differs from its directory');
    // Validate every entry before removing the evidence needed by a later retry.
    lockEntries(path, policy, durability);
    const rechecked = directoryStat(path, policy, durability);
    if (rechecked === null || !sameIdentity(rechecked, expected)) throw policy.invalid(path, 'lock directory changed before owner removal');
    const file = record.file;
    durability.removeOwnerOnlyArtifactRegularFile(file.path, file.dev, file.ino, file.size, file.mtimeNs, file.changeNs, false);
  }
  durability.removeOwnerOnlyDirectory(path, expected.dev, expected.ino, parent.dev, parent.ino);
}

function recoverLockResidues(parent: NativeDirectoryIdentity, policy: ProcessDirectoryLockPolicy, durability: ProcessDirectoryLockDurability): void {
  // One streaming pass; only recovery residues consume the budget, never ordinary data files.
  const directory = opendirSync(parent.path, { bufferSize: 32 });
  const prefixes = ['claim', 'stale', 'releasing'].map((phase) => `${policy.lockDirectoryName}.${phase}`);
  let recovered = 0;
  try {
    for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
      const phasePrefix = prefixes.find((name) => entry!.name === name || entry!.name.startsWith(`${name}-`));
      const prefix = phasePrefix === undefined ? undefined : `${phasePrefix}-`;
      if (prefix === undefined) continue;
      const path = join(parent.path, entry.name);
      const token = entry.name.slice(prefix.length);
      if (!LOCK_TOKEN.test(token)) throw policy.invalid(path, 'lock residue suffix is not a canonical owner token');
      if (recovered === MAX_RECOVERED_LOCK_RESIDUES) throw policy.invalid(path, 'lock residue recovery budget exhausted');
      const stat = directoryStat(path, policy, durability);
      if (stat === null) throw policy.invalid(path, 'lock residue disappeared during recovery');
      const entries = lockEntries(path, policy, durability);
      if (entries.length !== 0) {
        const { owner } = parseOwner(join(path, 'owner.json'), policy, durability);
        if (owner.token !== token) throw policy.invalid(path, 'lock residue owner token differs from its suffix');
        if (ownerIsAlive(owner, durability)) throw policy.inProgress(parent.path, owner.pid);
      }
      removeExactLockDirectory(path, parent, stat, token, true, policy, durability);
      durability.syncDirectory(parent.path);
      recovered += 1;
    }
  } finally {
    directory.closeSync();
  }
}

function publishCandidate(
  parent: NativeDirectoryIdentity,
  lockDir: string,
  token: string,
  policy: ProcessDirectoryLockPolicy,
  durability: ProcessDirectoryLockDurability,
): { readonly owner: LockOwner; readonly stat: NativeDirectoryIdentity } | null {
  const candidate = `${lockDir}.claim-${token}`;
  const processIdentity = systemProcessIdentity(process.pid, durability);
  if (processIdentity === null) throw policy.invalid(parent.path, 'current process identity is unavailable');
  const owner: LockOwner = { pid: process.pid, token, acquiredAtMs: Date.now(), processIdentity };
  let candidateIdentity: NativeDirectoryIdentity | null = null;
  const removeCandidate = (): void => {
    const owned = candidateIdentity;
    candidateIdentity = null;
    if (owned !== null) removeExactLockDirectory(candidate, parent, owned, token, true, policy, durability);
  };
  try {
    candidateIdentity = durability.createOwnerOnlyDirectory(parent.path, parent.dev, parent.ino, basename(candidate), false);
    const descriptor = durability.createOwnerOnlyRegularFile(candidate, candidateIdentity.dev, candidateIdentity.ino, 'owner.json');
    try {
      writeFileSync(descriptor, JSON.stringify(owner), 'utf8');
    } finally {
      closeSync(descriptor);
    }
    durability.syncRegularFile(join(candidate, 'owner.json'));
    durability.syncDirectory(candidate);
    // Node's directory rename may replace an existing empty directory on
    // POSIX. An ownerless reserved path is corruption, never a publish target.
    if (directoryStat(lockDir, policy, durability) !== null) {
      removeCandidate();
      return null;
    }
    try {
      renameSync(candidate, lockDir);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      removeCandidate();
      return null;
    }
    candidateIdentity = null;
    durability.syncDirectory(parent.path);
    const stat = directoryStat(lockDir, policy, durability);
    const { owner: reopened } = parseOwner(join(lockDir, 'owner.json'), policy, durability);
    if (stat === null || reopened.token !== token || reopened.pid !== process.pid || reopened.processIdentity !== processIdentity) {
      throw policy.invalid(lockDir, 'published lock did not reopen with the exact owner');
    }
    return { owner, stat };
  } catch (error) {
    cleanupAndRethrow(error, 'process lock publication and candidate cleanup failed', [removeCandidate]);
  }
}

/** A held OS arbitration capability, independent of the movable token directory. */
export interface ProcessDirectoryArbitration {
  readonly directory: string;
  readonly path: string;
  isHeld(): boolean;
  assertHeld(): void;
  assertHeldFor(directory: string, arbitrationPath: string): void;
  relocate(path: string): void;
  release(): void;
}

class HeldProcessDirectoryArbitration implements ProcessDirectoryArbitration {
  #descriptor: number | null;
  #path: string;
  readonly #parent: NativeDirectoryIdentity;
  readonly #file: { readonly dev: bigint; readonly ino: bigint };

  constructor(
    readonly directory: string,
    path: string,
    descriptor: number,
    parent: NativeDirectoryIdentity,
    private readonly policy: ProcessDirectoryLockPolicy,
    private readonly durability: ProcessDirectoryLockDurability,
  ) {
    this.#path = path;
    this.#descriptor = descriptor;
    this.#parent = parent;
    this.#file = fstatSync(descriptor, { bigint: true });
  }

  assertOriginalPath(directory: string, path: string, parent: NativeDirectoryIdentity): void {
    if (directory !== this.directory || path !== this.#path || !sameIdentity(parent, this.#parent)) {
      throw this.policy.invalid(path, 'arbitration object changed during handoff');
    }
    let file: ReturnType<typeof lstatSync>;
    try {
      file = lstatSync(path, { bigint: true });
    } catch (error) {
      throw this.policy.invalid(path, 'original arbitration is absent during handoff', error);
    }
    if (!file.isFile() || file.isSymbolicLink() || !sameIdentity(file, this.#file)) {
      throw this.policy.invalid(path, 'arbitration object changed during handoff');
    }
  }

  assertSameObject(previous: ProcessDirectoryArbitration): void {
    if (!(previous instanceof HeldProcessDirectoryArbitration) || !sameIdentity(this.#parent, previous.#parent) || !sameIdentity(this.#file, previous.#file)) {
      throw this.policy.invalid(this.#path, 'arbitration object changed during handoff');
    }
  }

  get path(): string {
    return this.#path;
  }
  isHeld(): boolean {
    return this.#descriptor !== null;
  }

  assertHeld(): void {
    const descriptor = this.#descriptor;
    if (descriptor === null) throw this.policy.invalid(this.#path, 'arbitration capability has been released');
    const parent = this.durability.describeDirectory(dirname(this.#path), false);
    const file = lstatSync(this.#path, { bigint: true });
    const opened = fstatSync(descriptor, { bigint: true });
    const bytes = Buffer.alloc(Buffer.byteLength(ARBITRATION_CONTRACT) + 1);
    const size = readSync(descriptor, bytes, 0, bytes.length, 0);
    if (
      !sameIdentity(parent, this.#parent) ||
      !file.isFile() ||
      file.isSymbolicLink() ||
      !sameIdentity(file, opened) ||
      opened.nlink !== 1n ||
      file.size !== BigInt(bytes.length - 1) ||
      size !== bytes.length - 1 ||
      bytes.subarray(0, size).toString('utf8') !== ARBITRATION_CONTRACT
    ) {
      throw this.policy.invalid(this.#path, 'held arbitration identity or bytes changed');
    }
  }

  assertHeldFor(directory: string, arbitrationPath: string): void {
    const canonical = canonicalLockDirectory(directory);
    if (canonical !== this.directory || arbitrationPath !== this.#path) {
      throw this.policy.invalid(directory, 'borrowed arbitration belongs to another canonical directory');
    }
    this.assertHeld();
  }

  relocate(path: string): void {
    const previous = this.#path;
    this.#path = path;
    try {
      this.assertHeld();
    } catch (error) {
      this.#path = previous;
      throw error;
    }
  }

  release(): void {
    const descriptor = this.#descriptor;
    this.#descriptor = null;
    if (descriptor !== null) closeSync(descriptor);
  }
}

function canonicalLockDirectory(path: string): string {
  const absolute = resolve(path);
  return join(realpathSync.native(dirname(absolute)), basename(absolute));
}

function directoryArbitrationPath(directory: string, policy: ProcessDirectoryLockPolicy): string {
  return policy.arbitrationPath?.(directory) ?? join(directory, `${policy.lockDirectoryName}.arbitration`);
}

/** The caller holds the parent admission gate. Inspect an inner owner without creating, recovering or unlinking its evidence. */
export function assertProcessDirectoryLockIdle(directory: string, policy: ProcessDirectoryLockPolicy, durability: ProcessDirectoryLockDurability): void {
  const arbitration = directoryArbitrationPath(directory, policy);
  const token = join(directory, policy.lockDirectoryName);
  if (lstatSync(arbitration, { throwIfNoEntry: false }) === undefined) {
    if (lstatSync(token, { throwIfNoEntry: false }) !== undefined) throw policy.invalid(token, 'lock token has no arbitration file');
    return;
  }
  let fd: number;
  try {
    fd = durability.lockRegularFile(arbitration, ARBITRATION_CONTRACT);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'CONNECTOR_PATH_BUSY') throw policy.inProgress(directory, null);
    throw policy.invalid(arbitration, 'existing arbitration file could not be verified', error);
  }
  try {
    if (directoryStat(token, policy, durability) !== null) {
      const { owner } = parseOwner(join(token, 'owner.json'), policy, durability);
      if (ownerIsAlive(owner, durability)) throw policy.inProgress(directory, owner.pid);
    }
  } finally {
    closeSync(fd);
  }
}

/** Acquire the original key before creating a possibly absent token parent. */
export function acquireProcessDirectoryArbitration(
  requestedDirectory: string,
  policy: ProcessDirectoryLockPolicy,
  durability: ProcessDirectoryLockDurability,
  previous?: ProcessDirectoryArbitration,
): ProcessDirectoryArbitration {
  const directory = canonicalLockDirectory(requestedDirectory);
  const path = directoryArbitrationPath(directory, policy);
  const parent = durability.describeDirectory(dirname(path), false);
  if (previous !== undefined) {
    if (!(previous instanceof HeldProcessDirectoryArbitration)) throw policy.invalid(path, 'arbitration rejoin owner differs');
    previous.assertOriginalPath(directory, path, parent);
  }
  let descriptor: number | null = null;
  let failure: unknown = null;
  for (let attempt = 0; attempt < 3 && descriptor === null; attempt += 1) {
    try {
      descriptor = durability.lockRegularFile(path, ARBITRATION_CONTRACT);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'CONNECTOR_PATH_BUSY') throw policy.inProgress(directory, null);
      if (previous !== undefined) throw policy.invalid(path, 'original arbitration could not be reacquired', error);
      failure = error;
      let absent = false;
      try {
        lstatSync(path);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === 'ENOENT') absent = true;
        else throw policy.invalid(path, 'lock arbitration file could not be inspected', statError);
      }
      if (!absent) throw policy.invalid(path, 'lock arbitration file could not be acquired', error);
      try {
        if (durability.createFileIfMissingOrExact(path, ARBITRATION_CONTRACT, parent.dev, parent.ino)) {
          durability.syncRegularFile(path);
          durability.syncDirectory(dirname(path));
        }
      } catch (creationFailure) {
        failure = creationFailure;
      }
    }
  }
  if (descriptor === null) throw policy.invalid(path, 'lock arbitration file could not be acquired', failure);
  try {
    const lease = new HeldProcessDirectoryArbitration(directory, path, descriptor, parent, policy, durability);
    lease.assertHeld();
    if (previous !== undefined) lease.assertSameObject(previous);
    return lease;
  } catch (error) {
    cleanupAndRethrow(error, 'arbitration acquisition and release failed', [() => closeSync(descriptor)]);
  }
}

function buildLease(
  parent: string,
  ownedParentStat: NativeDirectoryIdentity,
  owner: LockOwner,
  ownedStat: NativeDirectoryIdentity,
  initialArbitration: ProcessDirectoryArbitration,
  policy: ProcessDirectoryLockPolicy,
  durability: ProcessDirectoryLockDurability,
): ProcessDirectoryLock {
  let released = false;
  let yielded = false;
  let arbitration = initialArbitration;
  let leaseParent = parent;
  const stillOwnsAt = (leaseParent: string): boolean => {
    if (released) return false;
    const parentIdentity = parentDirectoryStat(leaseParent, policy, durability);
    if (parentIdentity === null || !sameIdentity(parentIdentity, ownedParentStat)) return false;
    const currentLockDir = join(leaseParent, policy.lockDirectoryName);
    const currentStat = directoryStat(currentLockDir, policy, durability);
    if (currentStat === null || !sameIdentity(currentStat, ownedStat)) return false;
    const { owner: currentOwner } = parseOwner(join(currentLockDir, 'owner.json'), policy, durability);
    return currentOwner.token === owner.token && currentOwner.pid === owner.pid && currentOwner.processIdentity === owner.processIdentity;
  };
  const stillOwns = (): boolean => arbitration.isHeld() && stillOwnsAt(leaseParent);
  return {
    get dataDir() {
      return leaseParent;
    },
    get arbitration() {
      return arbitration;
    },
    isHeld: stillOwns,
    relocate(nextParent) {
      const next = realpathSync.native(nextParent);
      if (!arbitration.isHeld() || !stillOwnsAt(next)) throw policy.invalid(next, 'relocated lock parent or owner identity differs');
      if (dirname(arbitration.path) === leaseParent) arbitration.relocate(join(next, basename(arbitration.path)));
      leaseParent = next;
    },
    yieldArbitration() {
      if (policy.arbitrationPath === undefined || yielded || !stillOwns()) {
        throw policy.invalid(leaseParent, 'arbitration handoff requires the owned external key and live token');
      }
      arbitration.assertHeld();
      yielded = true;
      arbitration.release();
    },
    reacquireArbitration() {
      if (!yielded) {
        arbitration.assertHeld();
        return;
      }
      if (!stillOwnsAt(leaseParent)) throw policy.invalid(leaseParent, 'handoff token changed before arbitration rejoin');
      const acquired = acquireProcessDirectoryArbitration(parent, policy, durability, initialArbitration);
      try {
        if (!stillOwnsAt(leaseParent)) throw policy.invalid(leaseParent, 'handoff token changed during arbitration rejoin');
        arbitration = acquired;
        yielded = false;
      } catch (error) {
        cleanupAndRethrow(error, 'arbitration rejoin and close failed', [() => acquired.release()]);
      }
    },
    assertOnlyAdministrativeEntries(terminalStore) {
      const parent = leaseParent;
      const arbitrationPath = arbitration.path;
      if (!stillOwns() || dirname(arbitrationPath) !== parent) throw policy.invalid(parent, 'administrative check requires this held parent and arbitration');
      arbitration.assertHeld();
      const arbitrationIdentity = lstatSync(arbitrationPath, { bigint: true });
      const assertTerminalStore = (): void => {
        if (terminalStore === undefined) return;
        if (
          realpathSync.native(dirname(terminalStore.path)) !== parent ||
          [policy.lockDirectoryName, basename(arbitrationPath)].includes(basename(terminalStore.path))
        ) {
          throw policy.invalid(parent, 'terminal Store is not a separate direct file');
        }
        const actual = durability.describeOwnerOnlyRegularFile(terminalStore.path, true);
        if (
          !sameIdentity(actual, terminalStore) ||
          actual.size !== terminalStore.size ||
          actual.mtimeNs !== terminalStore.mtimeNs ||
          actual.changeNs !== terminalStore.changeNs
        ) {
          throw policy.invalid(terminalStore.path, 'terminal Store identity changed');
        }
      };
      assertTerminalStore();
      const entries = durability.ownerOnlyDirectoryEntries(parent, terminalStore === undefined ? 3 : 4);
      if (
        entries.length !== (terminalStore === undefined ? 2 : 3) ||
        (terminalStore !== undefined && !entries.includes(basename(terminalStore.path))) ||
        !entries.includes(policy.lockDirectoryName) ||
        !entries.includes(basename(arbitrationPath))
      ) {
        throw policy.invalid(parent, 'fresh installation contains non-administrative entries');
      }
      lockEntries(join(parent, policy.lockDirectoryName), policy, durability);
      assertTerminalStore();
      const rechecked = lstatSync(arbitrationPath, { bigint: true });
      if (
        !stillOwns() ||
        !sameIdentity(arbitrationIdentity, rechecked) ||
        rechecked.size !== arbitrationIdentity.size ||
        rechecked.mtimeNs !== arbitrationIdentity.mtimeNs ||
        rechecked.ctimeNs !== arbitrationIdentity.ctimeNs
      ) {
        throw policy.invalid(parent, 'administrative identity changed while checking');
      }
    },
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
      if (yielded) this.reacquireArbitration();
      runAllCleanups('process lock could not be released cleanly', [
        () => {
          if (relocatedParent !== undefined) this.relocate(relocatedParent);
          const releaseParent = leaseParent;
          const currentLockDir = join(releaseParent, policy.lockDirectoryName);
          if (!stillOwnsAt(releaseParent)) throw policy.invalid(currentLockDir, 'held lock identity or owner token changed before release');
          const releasing = `${currentLockDir}.releasing-${owner.token}`;
          if (directoryStat(releasing, policy, durability) !== null) throw policy.invalid(releasing, 'release destination is already occupied');
          renameSync(currentLockDir, releasing);
          removeExactLockDirectory(releasing, ownedParentStat, ownedStat, owner.token, false, policy, durability);
          durability.syncDirectory(releaseParent);
        },
        () => {
          released = true;
          arbitration.release();
        },
      ]);
    },
  };
}

/** One atomic directory-publication lock owner. Directory mtime is never authority. */
export function acquireProcessDirectoryLock(
  requestedDataDir: string,
  policy: ProcessDirectoryLockPolicy,
  durability: ProcessDirectoryLockDurability,
  expectedParent?: Pick<NativeDirectoryIdentity, 'dev' | 'ino'>,
): ProcessDirectoryLock {
  let arbitration: ProcessDirectoryArbitration | null = null;
  try {
    if (policy.arbitrationPath !== undefined) {
      // Only ancestors are created here. The protected root stays absent while busy.
      if (expectedParent === undefined) mkdirSync(dirname(resolve(requestedDataDir)), { recursive: true, mode: 0o700 });
      arbitration = acquireProcessDirectoryArbitration(requestedDataDir, policy, durability);
    }
    let parentStat: NativeDirectoryIdentity;
    try {
      if (expectedParent === undefined) mkdirSync(requestedDataDir, { recursive: true, mode: 0o700 });
      parentStat = durability.describeDirectory(requestedDataDir, false);
    } catch (error) {
      throw policy.invalid(requestedDataDir, 'lock parent cannot be created or inspected', error);
    }
    if (expectedParent !== undefined && !sameIdentity(parentStat, expectedParent))
      throw policy.invalid(requestedDataDir, 'existing lock parent identity differs');
    const parent = realpathSync.native(requestedDataDir);
    const lockDir = join(parent, policy.lockDirectoryName);
    arbitration ??= acquireProcessDirectoryArbitration(parent, policy, durability);
    const canonicalParent = { ...parentStat, path: parent };
    recoverLockResidues(canonicalParent, policy, durability);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const published = publishCandidate(canonicalParent, lockDir, randomUUID(), policy, durability);
      if (published !== null) {
        const lease = buildLease(parent, parentStat, published.owner, published.stat, arbitration, policy, durability);
        arbitration = null;
        return lease;
      }

      const observedStat = directoryStat(lockDir, policy, durability);
      if (observedStat === null) continue;
      const { owner: observedOwner } = parseOwner(join(lockDir, 'owner.json'), policy, durability);
      if (ownerIsAlive(observedOwner, durability)) throw policy.inProgress(parent, observedOwner.pid);

      const stale = `${lockDir}.stale-${observedOwner.token}`;
      if (directoryStat(stale, policy, durability) !== null) throw policy.invalid(stale, 'stale destination is already occupied');
      try {
        renameSync(lockDir, stale);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw policy.invalid(lockDir, 'stale lock could not be isolated', error);
      }
      const moved = directoryStat(stale, policy, durability);
      const { owner: movedOwner } = parseOwner(join(stale, 'owner.json'), policy, durability);
      if (moved === null || !sameIdentity(moved, observedStat) || movedOwner.token !== observedOwner.token) {
        throw policy.invalid(stale, 'stale-lock arbitration moved a different owner');
      }
      removeExactLockDirectory(stale, canonicalParent, observedStat, observedOwner.token, false, policy, durability);
      durability.syncDirectory(parent);
    }
    throw policy.inProgress(parent, null);
  } finally {
    if (arbitration !== null) arbitration.release();
  }
}
