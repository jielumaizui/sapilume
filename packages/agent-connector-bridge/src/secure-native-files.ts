import { createRequire } from 'node:module';

/** Native create owned a profile but could not roll it back; its recovery ledger must be retained. */
export const WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED = 'WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED' as const;
export const WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED = 'WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED' as const;

export interface WindowsOfficeSandboxRollbackFailure extends Error {
  readonly code: typeof WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED;
}

export interface WindowsOfficeSandboxCleanupFailure extends Error {
  readonly code: typeof WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED;
}

/** One exact Office launcher process handle, pinned before any worker IPC is trusted. */
export interface WindowsOfficeSandboxProcessPin {
  readonly startedAt: string;
  readonly handle: object;
}

/** Classifies only the native rollback failure that transfers recovery ownership to Core. */
export function isWindowsOfficeSandboxRollbackFailure(error: unknown): error is WindowsOfficeSandboxRollbackFailure {
  return error instanceof Error && (error as Error & { readonly code?: unknown }).code === WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED;
}

/** Classifies only a native Windows cleanup failure for bounded OS-jitter retry. */
export function isWindowsOfficeSandboxCleanupFailure(error: unknown): error is WindowsOfficeSandboxCleanupFailure {
  return error instanceof Error && (error as Error & { readonly code?: unknown }).code === WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED;
}

const WINDOWS_OFFICE_SANDBOX_PROFILE_DELETE_ATTEMPTS = 200;
const WINDOWS_OFFICE_SANDBOX_PROFILE_DELETE_RETRY_MS = 25;

/** Waits only for the bounded Windows release window after the exact Office process graph has settled. */
export async function deleteWindowsOfficeSandboxProfileWithReleaseWait(deleteProfile: () => void): Promise<void> {
  for (let attempt = 1; attempt <= WINDOWS_OFFICE_SANDBOX_PROFILE_DELETE_ATTEMPTS; attempt += 1) {
    try {
      deleteProfile();
      return;
    } catch (error) {
      if (!isWindowsOfficeSandboxCleanupFailure(error) || attempt === WINDOWS_OFFICE_SANDBOX_PROFILE_DELETE_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, WINDOWS_OFFICE_SANDBOX_PROFILE_DELETE_RETRY_MS));
    }
  }
}

/** Native type-tagged lifetime; callers cannot fabricate a valid handle. */
export interface NativeDirectoryScanHandle {
  readonly directoryScanHandle: unique symbol;
}

export interface NativeDirectoryEntrySnapshot {
  readonly kind: 'DIRECTORY' | 'FILE' | 'OTHER';
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly birthtimeNs?: bigint;
}

/** Issued only inside the pinned, synchronous native unlink on a local APFS mount. */
export interface NativeLocalUnlinkWitness {
  readonly kind: 'DARWIN_APFS_UNLINK_V1';
  readonly path: string;
  readonly parentDev: string;
  readonly parentIno: string;
  readonly fileDev: string;
  readonly fileIno: string;
}

export type NativeUnlinkIntent = (witness: NativeLocalUnlinkWitness | null) => void;

interface SecureNativeFiles {
  /** With a parent, name is one relative leaf; otherwise it is an absolute directory path. */
  openDirectoryScan(name: string, dev: bigint, ino: bigint, ...parent: [] | [NativeDirectoryScanHandle]): NativeDirectoryScanHandle;
  closeDirectoryScan(handle: NativeDirectoryScanHandle): void;
  /** POSIX keeps raw byte names for scandir ordering; Windows preserves UTF-16 names in native order. */
  readDirectoryScanPage(handle: NativeDirectoryScanHandle): readonly (string | Buffer)[] | null;
  watchDirectoryScan(root: NativeDirectoryScanHandle, current: NativeDirectoryScanHandle): void;
  directoryScanSawChange(root: NativeDirectoryScanHandle): boolean;
  directoryScanChangeTime(handle: NativeDirectoryScanHandle): bigint;
  /** Native data-change generation; null means unavailable, never proof of no change. */
  directoryScanGeneration(handle: NativeDirectoryScanHandle): number | null;
  /** Only local APFS directories already maintaining recursive statistics return a generation. */
  directoryScanRecursiveGeneration(handle: NativeDirectoryScanHandle): bigint | null;
  directoryScanSmbMount(handle: NativeDirectoryScanHandle): { readonly source: string; readonly path: string } | null;
  statDirectoryScanEntry(handle: NativeDirectoryScanHandle, leaf: string): NativeDirectoryEntrySnapshot;
  assertDirectory(path: string): void;
  ensureDirectory(path: string): void;
  /** Returns a pinned macOS descriptor under an immutable-to-users system path. */
  openMacosProtectedFile(path: string): number;
  readFile(
    path: string,
    maxBytes: number,
  ): {
    readonly content: string;
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: number;
    readonly mtimeMs: number;
  };
  /** Holds one non-blocking exclusive OS lock until the returned descriptor is closed. */
  lockRegularFile(path: string, expectedContent: string): number;
  /** Empty, persistent fence. Only contention returns null; inherited descriptors retain exclusion until every copy closes. Never unlink while in use. */
  acquireProcessFence(path: string): number | null;
  /** With a parent, path is one relative leaf, retaining the same regular-file identity checks. */
  openRegularFileNoFollow(
    path: string,
    dev: bigint,
    ino: bigint,
    size: number,
    mtimeNs: bigint,
    changeNs: bigint,
    requireSingleLink: boolean,
    ...parent: [] | [NativeDirectoryScanHandle]
  ): number;
  appendBoundedFile(path: string, content: string, maxBytes: number, retainedBytes: number): void;
  replaceFile(path: string, content: string): void;
  replaceFileIfExact(path: string, expectedContent: string, content: string): void;
  replaceOwnerOnlyFile(path: string, content: string): void;
  createFileIfMissingOrExact(path: string, content: string, ...parentIdentity: [] | [dev: bigint, ino: bigint]): boolean;
  /** When supplied, verifies the opened parent identity before removing the exact file on either platform. */
  removeFileIfExact(path: string, content: string, ...parentIdentity: [] | [dev: bigint, ino: bigint] | [intent: NativeUnlinkIntent]): void;
  describeDirectory(path: string, ownerOnly: boolean): NativeDirectoryIdentity;
  describePublishDirectory(path: string): NativeDirectoryIdentity;
  ensureOwnerOnlyDirectory(path: string): NativeDirectoryIdentity;
  /** Process locks may use a direct legacy parent; the exclusively created child is always owner-only. */
  createOwnerOnlyDirectory(parentPath: string, dev: bigint, ino: bigint, leafName: string, requireOwnerOnlyParent?: boolean): NativeDirectoryIdentity;
  publishOwnerOnlyDirectory(
    stagingPath: string,
    destinationPath: string,
    dev: bigint,
    ino: bigint,
    parentDev: bigint,
    parentIno: bigint,
  ): NativeDirectoryIdentity;
  ensureOwnerOnlyScratchDirectory(path: string): NativeDirectoryIdentity;
  /** Windows-only sibling publication: source and parent identities must match; destination must be absent. */
  publishWindowsDirectoryIfIdentity(
    stagingPath: string,
    destinationPath: string,
    dev: bigint,
    ino: bigint,
    parentDev: bigint,
    parentIno: bigint,
  ): NativeDirectoryIdentity;
  createOwnerOnlyScratchDirectory(parentPath: string, dev: bigint, ino: bigint, leafName: string): NativeDirectoryIdentity;
  describeOwnerOnlyScratchDirectory(path: string): NativeDirectoryIdentity;
  describeOwnerOnlyRegularFile(path: string, requireSingleLink: boolean): NativeRegularFileIdentity;
  createOwnerOnlyRegularFile(parentPath: string, dev: bigint, ino: bigint, leafName: string): number;
  createOwnerOnlyScratchRegularFile(parentPath: string, dev: bigint, ino: bigint, leafName: string): number;
  stabilizeOwnerOnlyScratchRegularFile(path: string, requireSingleLink: boolean): NativeRegularFileIdentity;
  openOwnerOnlyRegularFile(path: string, dev: bigint, ino: bigint, size: number, mtimeNs: bigint, changeNs: bigint, requireSingleLink: boolean): number;
  removeOwnerOnlyRegularFile(path: string, dev: bigint, ino: bigint, size: number, mtimeNs: bigint, changeNs: bigint): void;
  removeOwnerOnlyArtifactRegularFile(path: string, dev: bigint, ino: bigint, size: number, mtimeNs: bigint, changeNs: bigint, executable: boolean): void;
  ownerOnlyLeafIsAbsent(path: string, dev: bigint, ino: bigint): boolean;
  publishOwnerOnlyRegularFile(
    stagingPath: string,
    destinationPath: string,
    dev: bigint,
    ino: bigint,
    size: number,
    mtimeNs: bigint,
    changeNs: bigint,
    parentDev: bigint,
    parentIno: bigint,
  ): NativeRegularFileIdentity;
  availableBytes(path: string): bigint;
  windowsDirectoryIsWithin(path: string, dev: bigint, ino: bigint, ancestorPath: string, ancestorDev: bigint, ancestorIno: bigint): boolean;
  ownerOnlyDirectoryEntries(path: string, maxEntries: number): readonly string[];
  ownerOnlyScratchDirectoryEntries(path: string, maxEntries: number): readonly string[];
  syncDirectory(path: string): void;
  syncRegularFile(path: string): void;
  removeOwnerOnlyDirectory(path: string, dev: bigint, ino: bigint, parentDev: bigint, parentIno: bigint): void;
  /** Windows-only, nonrecursive removal; both directory identities must still match and the directory must be empty. */
  removeWindowsDirectoryIfIdentity(path: string, dev: bigint, ino: bigint, parentDev: bigint, parentIno: bigint): void;
  removeOwnerOnlyScratchDirectory(path: string, dev: bigint, ino: bigint, parentDev: bigint, parentIno: bigint): void;
  sealWindowsOwnerOnlyPath(path: string, directory: boolean): void;
  assertWindowsOwnerOnlyPath(path: string, directory: boolean): void;
  readWindowsCredential(targetName: string): string | null;
  inspectWindowsCredential(targetName: string): boolean;
  createWindowsCredential(targetName: string, secret: string): void;
  deleteWindowsCredential(targetName: string): void;
  hasMacosCredential(service: string, account: string, keychainPath: string): boolean;
  readMacosCredential(service: string, account: string, keychainPath: string): string | null;
  createMacosCredential(service: string, account: string, secret: string, keychainPath: string, trustedApplicationPaths: readonly string[]): void;
  macosCredentialAccessIsCurrent(service: string, account: string, keychainPath: string, trustedApplicationPaths: readonly string[]): boolean;
  repairMacosCredentialAccess(service: string, account: string, keychainPath: string, trustedApplicationPaths: readonly string[]): void;
  deleteMacosCredential(service: string, account: string, keychainPath: string): void;
  describeWindowsCoreTask(definitionRef: string): WindowsCoreTaskRecord | null;
  installWindowsCoreTask(definitionRef: string, program: string, argumentLine: string, workingDirectory: string, metadata: string): void;
  replaceWindowsCoreTaskIfExact(
    definitionRef: string,
    previousProgram: string,
    previousArgumentLine: string,
    previousWorkingDirectory: string,
    previousMetadata: string,
    program: string,
    argumentLine: string,
    workingDirectory: string,
    metadata: string,
  ): void;
  runWindowsCoreTask(definitionRef: string, program: string, argumentLine: string, workingDirectory: string, metadata: string): void;
  stopWindowsCoreTask(definitionRef: string, program: string, argumentLine: string, workingDirectory: string, metadata: string): void;
  removeWindowsCoreTaskIfExact(definitionRef: string, program: string, argumentLine: string, workingDirectory: string, metadata: string): void;
  windowsProcessIdentity(pid: number): string | null;
  windowsProcessRecord(pid: number): WindowsProcessRecord | null;
  windowsProcessWorkingSet(pid: number): number | null;
  /** Creates an AppContainer profile and atomically seals its dedicated Core-owned workspace. */
  createWindowsOfficeSandboxProfile(profileName: string, workspacePath: string): string;
  /** Re-verifies the supplied profile/workspace binding without repairing drift. */
  assertWindowsOfficeSandboxWorkspace(profileName: string, workspacePath: string): string;
  /** Pins one direct Office launcher by native process handle, parent pid, executable path, and creation identity. */
  pinWindowsOfficeSandboxProcess(pid: number, parentPid: number, launcherPath: string): WindowsOfficeSandboxProcessPin;
  /** Returns the exact native exit code only after the pinned process handle signals and is closed; null means timeout. */
  settleWindowsOfficeSandboxProcess(handle: object, timeoutMs: number): number | null;
  /** Terminates and natively waits one pinned launcher plus its exact AppContainer child. */
  terminateWindowsOfficeSandboxProcess(handle: object, profileName: string): void;
  deleteWindowsOfficeSandboxProfile(profileName: string, workspacePath: string): void;
}

export interface NativeDirectoryIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface NativeRegularFileIdentity extends NativeDirectoryIdentity {
  readonly size: number;
  readonly mtimeNs: bigint;
  /** POSIX ctime / Windows ChangeTime; an in-process anti-replacement identity, never a portable receipt field. */
  readonly changeNs: bigint;
}

export interface WindowsCoreTaskRecord {
  readonly program: string;
  readonly arguments: string;
  readonly workingDirectory: string;
  readonly metadata: string;
  readonly pid: number | null;
  /** Task Scheduler settings returned by the native Windows owner. */
  readonly executionTimeLimit: string;
  readonly multipleInstances: number;
  readonly principalCurrentUser: boolean;
  readonly interactiveTokenLogon: boolean;
  readonly leastPrivilegeRunLevel: boolean;
  readonly taskEnabled: boolean;
  readonly allowDemandStart: boolean;
  readonly startWhenAvailable: boolean;
  readonly disallowStartIfOnBatteries: boolean;
  readonly stopIfGoingOnBatteries: boolean;
  readonly runOnlyIfIdle: boolean;
  readonly runOnlyIfNetworkAvailable: boolean;
  readonly wakeToRun: boolean;
  readonly allowHardTerminate: boolean;
  readonly taskHidden: boolean;
  readonly singleCurrentUserLogonTrigger: boolean;
  readonly zeroDelayLogonTrigger: boolean;
  readonly unboundedLogonTrigger: boolean;
  readonly noLogonTriggerStartBoundary: boolean;
  readonly noLogonTriggerEndBoundary: boolean;
  readonly noLogonTriggerRepetition: boolean;
}

export interface WindowsProcessRecord {
  readonly pid: number;
  readonly parentPid: number;
  readonly startedAt: string;
  readonly commandName: string;
}

const require = createRequire(import.meta.url);

export const secureNativeFiles = require('../build/Release/secure_files.node') as SecureNativeFiles;
