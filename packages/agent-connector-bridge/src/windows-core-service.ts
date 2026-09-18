import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from './core-service.js';
import { windowsDesktopNative, type WindowsCoreTaskRecord, type WindowsDesktopNative } from './windows-desktop.js';

export interface WindowsCoreServiceLocation {
  readonly definitionRef: string;
  readonly serviceId: string;
}

/** One canonical per-user Task Scheduler registration for the Windows Core. */
export function defaultWindowsCoreServiceLocation(): WindowsCoreServiceLocation {
  return { definitionRef: '\\Sapilume.Core', serviceId: 'Sapilume.Core' };
}

interface WindowsTaskDefinition {
  readonly metadata: string;
  readonly program: string;
  readonly arguments: string;
  readonly workingDirectory: string;
  readonly policy: WindowsTaskPolicy;
}

interface WindowsTaskPolicy {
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

const WINDOWS_CORE_TASK_POLICY: WindowsTaskPolicy = {
  executionTimeLimit: 'PT0S',
  multipleInstances: 1,
  principalCurrentUser: true,
  interactiveTokenLogon: true,
  leastPrivilegeRunLevel: true,
  taskEnabled: true,
  allowDemandStart: true,
  startWhenAvailable: true,
  disallowStartIfOnBatteries: false,
  stopIfGoingOnBatteries: false,
  runOnlyIfIdle: false,
  runOnlyIfNetworkAvailable: false,
  wakeToRun: false,
  allowHardTerminate: true,
  taskHidden: false,
  singleCurrentUserLogonTrigger: true,
  zeroDelayLogonTrigger: true,
  unboundedLogonTrigger: true,
  noLogonTriggerStartBoundary: true,
  noLogonTriggerEndBoundary: true,
  noLogonTriggerRepetition: true,
};

const WINDOWS_TASK_STOP_TIMEOUT_MS = 6_000;
const WINDOWS_TASK_STOP_POLL_INTERVAL_MS = 100;

interface WindowsTaskMetadata {
  readonly version: number;
  readonly serviceId: string;
  readonly program: string;
  readonly arguments: string;
  readonly workingDirectory: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  readonly definitionFingerprint: string;
}

function quoteWindowsArgument(argument: string): string {
  if (argument.length === 0) return '""';
  if (!/[\s"]/u.test(argument)) return argument;
  let quoted = '"';
  let slashes = 0;
  for (const character of argument) {
    if (character === '\\') {
      slashes += 1;
    } else if (character === '"') {
      quoted += '\\'.repeat(slashes * 2 + 1);
      quoted += '"';
      slashes = 0;
    } else {
      quoted += '\\'.repeat(slashes);
      quoted += character;
      slashes = 0;
    }
  }
  return `${quoted}${'\\'.repeat(slashes * 2)}"`;
}

function taskDefinition(serviceId: string, descriptor: CoreServiceDescriptor): WindowsTaskDefinition {
  const [program, ...argumentsList] = descriptor.programArguments;
  if (program === undefined || !win32.isAbsolute(program)) {
    throw new Error('WINDOWS_CORE_SERVICE_PROGRAM_REQUIRED');
  }
  const entrypoint = argumentsList[0];
  if (entrypoint === undefined || !win32.isAbsolute(entrypoint)) {
    throw new Error('WINDOWS_CORE_SERVICE_ENTRYPOINT_REQUIRED');
  }
  if (Object.keys(descriptor.environment).length > 0) {
    throw new Error('WINDOWS_CORE_SERVICE_ENVIRONMENT_UNSUPPORTED');
  }
  const workingDirectory = win32.dirname(entrypoint);
  const argumentsText = argumentsList.map(quoteWindowsArgument).join(' ');
  const metadataFields = {
    version: 1,
    serviceId,
    program,
    arguments: argumentsText,
    workingDirectory,
    stdoutPath: descriptor.stdoutPath,
    stderrPath: descriptor.stderrPath,
  };
  const metadata = JSON.stringify({
    ...metadataFields,
    definitionFingerprint: createHash('sha256').update(JSON.stringify(metadataFields)).digest('hex'),
  });
  return {
    metadata,
    program,
    arguments: argumentsText,
    workingDirectory,
    policy: WINDOWS_CORE_TASK_POLICY,
  };
}

function serializeTaskDefinition(definition: WindowsTaskDefinition): string {
  return JSON.stringify(definition);
}

function fromRecord(record: WindowsCoreTaskRecord): WindowsTaskDefinition {
  return {
    metadata: record.metadata,
    program: record.program,
    arguments: record.arguments,
    workingDirectory: record.workingDirectory,
    policy: {
      executionTimeLimit: record.executionTimeLimit,
      multipleInstances: record.multipleInstances,
      principalCurrentUser: record.principalCurrentUser,
      interactiveTokenLogon: record.interactiveTokenLogon,
      leastPrivilegeRunLevel: record.leastPrivilegeRunLevel,
      taskEnabled: record.taskEnabled,
      allowDemandStart: record.allowDemandStart,
      startWhenAvailable: record.startWhenAvailable,
      disallowStartIfOnBatteries: record.disallowStartIfOnBatteries,
      stopIfGoingOnBatteries: record.stopIfGoingOnBatteries,
      runOnlyIfIdle: record.runOnlyIfIdle,
      runOnlyIfNetworkAvailable: record.runOnlyIfNetworkAvailable,
      wakeToRun: record.wakeToRun,
      allowHardTerminate: record.allowHardTerminate,
      taskHidden: record.taskHidden,
      singleCurrentUserLogonTrigger: record.singleCurrentUserLogonTrigger,
      zeroDelayLogonTrigger: record.zeroDelayLogonTrigger,
      unboundedLogonTrigger: record.unboundedLogonTrigger,
      noLogonTriggerStartBoundary: record.noLogonTriggerStartBoundary,
      noLogonTriggerEndBoundary: record.noLogonTriggerEndBoundary,
      noLogonTriggerRepetition: record.noLogonTriggerRepetition,
    },
  };
}

function hasOwnedTaskMetadata(serviceId: string, record: WindowsCoreTaskRecord): boolean {
  try {
    const metadata = JSON.parse(record.metadata) as Partial<WindowsTaskMetadata>;
    const metadataFields = {
      version: metadata.version,
      serviceId: metadata.serviceId,
      program: metadata.program,
      arguments: metadata.arguments,
      workingDirectory: metadata.workingDirectory,
      stdoutPath: metadata.stdoutPath,
      stderrPath: metadata.stderrPath,
    };
    return (
      metadata.version === 1 &&
      metadata.serviceId === serviceId &&
      metadata.program === record.program &&
      metadata.arguments === record.arguments &&
      metadata.workingDirectory === record.workingDirectory &&
      typeof metadata.stdoutPath === 'string' &&
      typeof metadata.stderrPath === 'string' &&
      record.principalCurrentUser &&
      metadata.definitionFingerprint === createHash('sha256').update(JSON.stringify(metadataFields)).digest('hex')
    );
  } catch {
    return false;
  }
}

function hasExactTaskPolicy(record: WindowsCoreTaskRecord): boolean {
  return Object.entries(WINDOWS_CORE_TASK_POLICY).every(([field, expected]) => record[field as keyof WindowsTaskPolicy] === expected);
}

function sameTaskDefinition(
  left: Pick<WindowsCoreTaskRecord, 'program' | 'arguments' | 'workingDirectory' | 'metadata'>,
  right: Pick<WindowsCoreTaskRecord, 'program' | 'arguments' | 'workingDirectory' | 'metadata'>,
): boolean {
  return (
    left.program === right.program && left.arguments === right.arguments && left.workingDirectory === right.workingDirectory && left.metadata === right.metadata
  );
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Native Windows Task Scheduler owner. It never shells out, never writes a
 * task XML file, and lets the native boundary reject a foreign same-name task
 * before an install, repair, or uninstall changes it.
 */
export class WindowsCoreService implements CoreServiceController {
  readonly serviceKind = 'windows-task' as const;
  readonly definitionPath: string;
  readonly serviceId: string;

  constructor(
    location: WindowsCoreServiceLocation = defaultWindowsCoreServiceLocation(),
    private readonly native: Pick<
      WindowsDesktopNative,
      | 'describeWindowsCoreTask'
      | 'installWindowsCoreTask'
      | 'replaceWindowsCoreTaskIfExact'
      | 'runWindowsCoreTask'
      | 'stopWindowsCoreTask'
      | 'removeWindowsCoreTaskIfExact'
    > = windowsDesktopNative,
  ) {
    this.definitionPath = location.definitionRef;
    this.serviceId = location.serviceId;
  }

  renderDefinition(descriptor: CoreServiceDescriptor): string {
    return serializeTaskDefinition(taskDefinition(this.serviceId, descriptor));
  }

  readInstalledDefinition(): string | null {
    const record = this.native.describeWindowsCoreTask(this.definitionPath);
    return record === null ? null : serializeTaskDefinition(fromRecord(record));
  }

  private installedMetadataOwnedTask(): WindowsCoreTaskRecord | null {
    const task = this.native.describeWindowsCoreTask(this.definitionPath);
    if (task === null) return null;
    if (!hasOwnedTaskMetadata(this.serviceId, task)) {
      throw new Error('WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION');
    }
    return task;
  }

  private installedExactOwnedTask(): WindowsCoreTaskRecord | null {
    const task = this.installedMetadataOwnedTask();
    if (task !== null && !hasExactTaskPolicy(task)) {
      throw new Error('WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION');
    }
    return task;
  }

  private installedExactTask(descriptor: CoreServiceDescriptor): WindowsCoreTaskRecord | null {
    const task = this.installedExactOwnedTask();
    if (task === null) return null;
    const definition = taskDefinition(this.serviceId, descriptor);
    if (
      task.program !== definition.program ||
      task.arguments !== definition.arguments ||
      task.workingDirectory !== definition.workingDirectory ||
      task.metadata !== definition.metadata
    ) {
      throw new Error('WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION');
    }
    return task;
  }

  private runTask(task: WindowsCoreTaskRecord): void {
    this.native.runWindowsCoreTask(this.definitionPath, task.program, task.arguments, task.workingDirectory, task.metadata);
  }

  private stopTask(task: WindowsCoreTaskRecord): void {
    this.native.stopWindowsCoreTask(this.definitionPath, task.program, task.arguments, task.workingDirectory, task.metadata);
  }

  private async waitUntilTaskStopped(expected: WindowsCoreTaskRecord): Promise<WindowsCoreTaskRecord> {
    const deadline = Date.now() + WINDOWS_TASK_STOP_TIMEOUT_MS;
    for (;;) {
      const current = this.installedExactOwnedTask();
      if (current === null || !sameTaskDefinition(current, expected)) {
        throw new Error('WINDOWS_CORE_SERVICE_CHANGED_DURING_STOP');
      }
      if (current.pid === null) return current;
      if (Date.now() >= deadline) throw new Error('WINDOWS_CORE_SERVICE_STOP_TIMEOUT');
      await sleep(WINDOWS_TASK_STOP_POLL_INTERVAL_MS);
    }
  }

  private async stopRunningTask(task: WindowsCoreTaskRecord): Promise<WindowsCoreTaskRecord> {
    if (task.pid === null) return task;
    this.stopTask(task);
    return this.waitUntilTaskStopped(task);
  }

  private async restartTask(task: WindowsCoreTaskRecord): Promise<void> {
    const stopped = await this.stopRunningTask(task);
    this.runTask(stopped);
  }

  async install(descriptor: CoreServiceDescriptor): Promise<void> {
    const definition = taskDefinition(this.serviceId, descriptor);
    const previous = this.installedMetadataOwnedTask();
    if (previous === null) {
      this.native.installWindowsCoreTask(this.definitionPath, definition.program, definition.arguments, definition.workingDirectory, definition.metadata);
    } else {
      this.native.replaceWindowsCoreTaskIfExact(
        this.definitionPath,
        previous.program,
        previous.arguments,
        previous.workingDirectory,
        previous.metadata,
        definition.program,
        definition.arguments,
        definition.workingDirectory,
        definition.metadata,
      );
    }
    const task = this.installedExactTask(descriptor);
    if (task === null) throw new Error('WINDOWS_CORE_SERVICE_MISSING_AFTER_INSTALL');
    await this.restartTask(task);
  }

  async kickstart(): Promise<void> {
    const task = this.installedExactOwnedTask();
    if (task === null) throw new Error('WINDOWS_CORE_SERVICE_MISSING');
    await this.restartTask(task);
  }

  /** Queue one exact task launch before the current Core retires for a portable restore. */
  queueRestartAfterCurrentExit(currentPid: number): void {
    const task = this.installedExactOwnedTask();
    if (task === null || task.pid !== currentPid) throw new Error('WINDOWS_CORE_SERVICE_RESTART_OWNER_CHANGED');
    this.runTask(task);
  }

  async activateExisting(): Promise<boolean> {
    const task = this.installedExactOwnedTask();
    if (task === null) return false;
    await this.restartTask(task);
    return true;
  }

  async unload(descriptor: CoreServiceDescriptor): Promise<void> {
    const task = this.installedExactTask(descriptor);
    if (task !== null) await this.stopRunningTask(task);
  }

  removeDefinition(descriptor: CoreServiceDescriptor): void {
    const definition = taskDefinition(this.serviceId, descriptor);
    this.native.removeWindowsCoreTaskIfExact(this.definitionPath, definition.program, definition.arguments, definition.workingDirectory, definition.metadata);
  }

  async uninstall(descriptor: CoreServiceDescriptor): Promise<void> {
    await this.unload(descriptor);
    this.removeDefinition(descriptor);
  }

  async isLoaded(): Promise<boolean> {
    return (await this.loadedPid()) !== null;
  }

  async loadedPid(): Promise<number | null> {
    return this.installedExactOwnedTask()?.pid ?? null;
  }

  async ownsRuntime(runtime: { readonly pid: number; readonly parentPid?: number | undefined }): Promise<boolean> {
    const taskEnginePid = await this.loadedPid();
    return taskEnginePid !== null && runtime.pid === taskEnginePid;
  }

  uninstallRecoveryAction(): string {
    return 'Resolve the reported Sapilume-owned Windows task error, then re-run `sapilume uninstall`.';
  }
}
