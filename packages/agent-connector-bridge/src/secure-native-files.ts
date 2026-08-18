import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

interface SecureNativeFiles {
  assertDirectory(path: string): void;
  ensureDirectory(path: string): void;
  readFile(path: string, maxBytes: number): {
    readonly content: string;
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: number;
    readonly mtimeMs: number;
  };
  appendBoundedFile(path: string, content: string, maxBytes: number, retainedBytes: number): void;
  replaceFile(path: string, content: string): void;
  createFileIfMissingOrExact(path: string, content: string): boolean;
  removeFileIfExact(path: string, content: string): void;
  readWindowsCredential(targetName: string): string | null;
  createWindowsCredential(targetName: string, secret: string): void;
  deleteWindowsCredential(targetName: string): void;
  describeWindowsCoreTask(definitionRef: string): WindowsCoreTaskRecord | null;
  installWindowsCoreTask(
    definitionRef: string,
    program: string,
    argumentLine: string,
    workingDirectory: string,
    metadata: string,
  ): void;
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
  runWindowsCoreTask(
    definitionRef: string,
    program: string,
    argumentLine: string,
    workingDirectory: string,
    metadata: string,
  ): void;
  stopWindowsCoreTask(
    definitionRef: string,
    program: string,
    argumentLine: string,
    workingDirectory: string,
    metadata: string,
  ): void;
  removeWindowsCoreTaskIfExact(
    definitionRef: string,
    program: string,
    argumentLine: string,
    workingDirectory: string,
    metadata: string,
  ): void;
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
