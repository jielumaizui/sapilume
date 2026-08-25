import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

interface SecureNativeFiles {
  assertDirectory(path: string): void;
  ensureDirectory(path: string): void;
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
  openRegularFileNoFollow(path: string, dev: bigint, ino: bigint, size: number, mtimeNs: bigint, changeNs: bigint, requireSingleLink: boolean): number;
  appendBoundedFile(path: string, content: string, maxBytes: number, retainedBytes: number): void;
  replaceFile(path: string, content: string): void;
  replaceOwnerOnlyFile(path: string, content: string): void;
  createFileIfMissingOrExact(path: string, content: string): boolean;
  removeFileIfExact(path: string, content: string): void;
  describeDirectory(path: string, ownerOnly: boolean): NativeDirectoryIdentity;
  describePublishDirectory(path: string): NativeDirectoryIdentity;
  ensureOwnerOnlyDirectory(path: string): NativeDirectoryIdentity;
  createOwnerOnlyDirectory(parentPath: string, dev: bigint, ino: bigint, leafName: string): NativeDirectoryIdentity;
  publishOwnerOnlyDirectory(
    stagingPath: string,
    destinationPath: string,
    dev: bigint,
    ino: bigint,
    parentDev: bigint,
    parentIno: bigint,
  ): NativeDirectoryIdentity;
  ensureOwnerOnlyScratchDirectory(path: string): NativeDirectoryIdentity;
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
  ownerOnlyDirectoryEntries(path: string, maxEntries: number): readonly string[];
  ownerOnlyScratchDirectoryEntries(path: string, maxEntries: number): readonly string[];
  syncDirectory(path: string): void;
  syncRegularFile(path: string): void;
  removeOwnerOnlyDirectory(path: string, dev: bigint, ino: bigint, parentDev: bigint, parentIno: bigint): void;
  removeOwnerOnlyScratchDirectory(path: string, dev: bigint, ino: bigint, parentDev: bigint, parentIno: bigint): void;
  sealWindowsOwnerOnlyPath(path: string, directory: boolean): void;
  assertWindowsOwnerOnlyPath(path: string, directory: boolean): void;
  readWindowsCredential(targetName: string): string | null;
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

const require = createRequire(import.meta.url);
const bindingPath = fileURLToPath(new URL('../build/Release/secure_files.node', import.meta.url));

export const secureNativeFiles = require(bindingPath) as SecureNativeFiles;
