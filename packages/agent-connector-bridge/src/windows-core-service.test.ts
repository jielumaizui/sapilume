import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CoreServiceDescriptor } from './core-service.js';
import { WindowsCoreService } from './windows-core-service.js';
import type { WindowsCoreTaskRecord } from './windows-desktop.js';

function descriptor(): CoreServiceDescriptor {
  return {
    programArguments: [
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\Program Files\\Sapilume\\core\\main.js',
      'serve',
      '--data-dir',
      'C:\\Users\\Ada Example\\AppData\\Local\\Sapilume',
    ],
    environment: {},
    stdoutPath: 'C:\\Users\\Ada Example\\AppData\\Local\\Sapilume\\logs\\core.stdout.log',
    stderrPath: 'C:\\Users\\Ada Example\\AppData\\Local\\Sapilume\\logs\\core.stderr.log',
  };
}

const exactTaskPolicy = {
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
} as const;

function hasExactTaskPolicy(task: WindowsCoreTaskRecord): boolean {
  return Object.entries(exactTaskPolicy).every(([field, expected]) => task[field as keyof typeof exactTaskPolicy] === expected);
}

function taskRecord(overrides: Partial<WindowsCoreTaskRecord>): WindowsCoreTaskRecord {
  return {
    program: 'C:\\Windows\\System32\\cmd.exe',
    arguments: '/c foreign',
    workingDirectory: 'C:\\Windows',
    metadata: 'foreign',
    pid: null,
    ...exactTaskPolicy,
    ...overrides,
  };
}

class FakeWindowsTaskNative {
  task: WindowsCoreTaskRecord | null = null;
  readonly calls: string[] = [];

  describeWindowsCoreTask = (): WindowsCoreTaskRecord | null => this.task;

  installWindowsCoreTask = (_definitionRef: string, program: string, argumentsText: string, workingDirectory: string, metadata: string): void => {
    if (this.task !== null) {
      const error = new Error('existing task');
      Object.assign(error, { code: 'WINDOWS_CORE_SERVICE_ALREADY_EXISTS' });
      throw error;
    }
    this.calls.push('install');
    this.task = taskRecord({
      program,
      arguments: argumentsText,
      workingDirectory,
      metadata,
    });
  };

  replaceWindowsCoreTaskIfExact = (
    _definitionRef: string,
    previousProgram: string,
    previousArguments: string,
    previousWorkingDirectory: string,
    previousMetadata: string,
    program: string,
    argumentsText: string,
    workingDirectory: string,
    metadata: string,
  ): void => {
    if (
      this.task === null ||
      this.task.program !== previousProgram ||
      this.task.arguments !== previousArguments ||
      this.task.workingDirectory !== previousWorkingDirectory ||
      this.task.metadata !== previousMetadata
    ) {
      const error = new Error('changed task');
      Object.assign(error, { code: 'WINDOWS_CORE_SERVICE_CHANGED_DURING_REPAIR' });
      throw error;
    }
    this.calls.push('replace');
    this.task = taskRecord({
      program,
      arguments: argumentsText,
      workingDirectory,
      metadata,
      pid: this.task.pid,
    });
  };

  runWindowsCoreTask = (_definitionRef: string, program: string, argumentsText: string, workingDirectory: string, metadata: string): void => {
    if (this.task === null) throw new Error('missing task');
    if (
      this.task.program !== program ||
      this.task.arguments !== argumentsText ||
      this.task.workingDirectory !== workingDirectory ||
      this.task.metadata !== metadata ||
      !hasExactTaskPolicy(this.task)
    )
      throw new Error('changed task');
    this.calls.push('run');
    this.task = { ...this.task, pid: 4242 };
  };

  stopWindowsCoreTask = (_definitionRef: string, program: string, argumentsText: string, workingDirectory: string, metadata: string): void => {
    this.calls.push('stop');
    if (this.task !== null) {
      if (
        this.task.program !== program ||
        this.task.arguments !== argumentsText ||
        this.task.workingDirectory !== workingDirectory ||
        this.task.metadata !== metadata ||
        !hasExactTaskPolicy(this.task)
      )
        throw new Error('changed task');
      this.task = { ...this.task, pid: null };
    }
  };

  removeWindowsCoreTaskIfExact = (_definitionRef: string, program: string, argumentsText: string, workingDirectory: string, metadata: string): void => {
    this.calls.push('remove');
    if (
      this.task === null ||
      this.task.program !== program ||
      this.task.arguments !== argumentsText ||
      this.task.workingDirectory !== workingDirectory ||
      this.task.metadata !== metadata ||
      !hasExactTaskPolicy(this.task)
    ) {
      throw new Error('changed task');
    }
    this.task = null;
  };
}

describe('Windows Core service', () => {
  it('writes one executable action with correctly quoted Windows arguments', async () => {
    const native = new FakeWindowsTaskNative();
    const service = new WindowsCoreService(undefined, native);

    await service.install(descriptor());

    expect(native.task).toMatchObject({
      program: 'C:\\Program Files\\nodejs\\node.exe',
      arguments: '"C:\\Program Files\\Sapilume\\core\\main.js" serve --data-dir "C:\\Users\\Ada Example\\AppData\\Local\\Sapilume"',
      workingDirectory: 'C:\\Program Files\\Sapilume\\core',
    });
  });

  it('never starts a missing task and starts an exact installed task through the native owner', async () => {
    const native = new FakeWindowsTaskNative();
    const service = new WindowsCoreService(undefined, native);

    await expect(service.activateExisting()).resolves.toBe(false);
    await service.install(descriptor());
    await expect(service.activateExisting()).resolves.toBe(true);

    expect(native.calls).toEqual(['install', 'run', 'stop', 'run']);
    await expect(service.loadedPid()).resolves.toBe(4242);
    await expect(service.ownsRuntime({ pid: 4242, parentPid: 9876 })).resolves.toBe(true);
    await expect(service.ownsRuntime({ pid: 9876, parentPid: 4242 })).resolves.toBe(false);
    await expect(service.isLoaded()).resolves.toBe(true);
    await service.unload(descriptor());
    await expect(service.isLoaded()).resolves.toBe(false);
    expect(service.readInstalledDefinition()).not.toBeNull();
  });

  it('queues a portable restore restart only for the current exact task process', async () => {
    const native = new FakeWindowsTaskNative();
    const service = new WindowsCoreService(undefined, native);
    await service.install(descriptor());
    expect(() => service.queueRestartAfterCurrentExit(9876)).toThrow('WINDOWS_CORE_SERVICE_RESTART_OWNER_CHANGED');
    expect(native.calls).toEqual(['install', 'run']);

    service.queueRestartAfterCurrentExit(4242);
    expect(native.calls).toEqual(['install', 'run', 'run']);
    native.task = { ...native.task!, multipleInstances: 2 };
    expect(() => service.queueRestartAfterCurrentExit(4242)).toThrow('WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION');
    expect(native.calls).toEqual(['install', 'run', 'run']);
  });

  it('only removes the exact owned definition after stopping it', async () => {
    const native = new FakeWindowsTaskNative();
    const service = new WindowsCoreService(undefined, native);
    await service.install(descriptor());

    await service.uninstall(descriptor());

    expect(native.calls).toEqual(['install', 'run', 'stop', 'remove']);
    expect(native.task).toBeNull();
  });

  it('does not stop a same-name task whose independently valid descriptor changed', async () => {
    const native = new FakeWindowsTaskNative();
    const service = new WindowsCoreService(undefined, native);
    await service.install(descriptor());
    const metadata = JSON.parse(native.task!.metadata) as Record<string, unknown>;
    metadata.program = 'C:\\Program Files\\Other Core\\node.exe';
    metadata.definitionFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          version: metadata.version,
          serviceId: metadata.serviceId,
          program: metadata.program,
          arguments: metadata.arguments,
          workingDirectory: metadata.workingDirectory,
          stdoutPath: metadata.stdoutPath,
          stderrPath: metadata.stderrPath,
        }),
      )
      .digest('hex');
    native.task = {
      ...native.task!,
      program: metadata.program as string,
      metadata: JSON.stringify(metadata),
    };

    await expect(service.unload(descriptor())).rejects.toThrow('WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION');
    expect(native.calls).toEqual(['install', 'run']);
    expect(native.task?.pid).toBe(4242);
  });

  it('rejects a Task Scheduler settings drift before activating the task', async () => {
    const native = new FakeWindowsTaskNative();
    const service = new WindowsCoreService(undefined, native);
    await service.install(descriptor());
    native.task = { ...native.task!, multipleInstances: 0 };

    await expect(service.activateExisting()).rejects.toThrow('WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION');
    expect(native.calls).toEqual(['install', 'run']);
  });

  it('repairs an owned descriptor and Task Scheduler policy drift through compare-and-replace', async () => {
    const native = new FakeWindowsTaskNative();
    const service = new WindowsCoreService(undefined, native);
    await service.install(descriptor());
    native.task = { ...native.task!, disallowStartIfOnBatteries: true };
    const changedDescriptor = {
      ...descriptor(),
      programArguments: [...descriptor().programArguments, '--port', '4500'],
    };

    await service.install(changedDescriptor);

    expect(native.calls).toEqual(['install', 'run', 'replace', 'stop', 'run']);
    expect(native.task).toMatchObject({
      arguments: '"C:\\Program Files\\Sapilume\\core\\main.js" serve --data-dir "C:\\Users\\Ada Example\\AppData\\Local\\Sapilume" --port 4500',
      disallowStartIfOnBatteries: false,
      stopIfGoingOnBatteries: false,
      pid: 4242,
    });
  });

  it('refuses a changed or foreign task rather than overwriting or deleting it', async () => {
    const native = new FakeWindowsTaskNative();
    const service = new WindowsCoreService(undefined, native);
    native.task = taskRecord({});

    await expect(service.install(descriptor())).rejects.toThrow('WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION');
    expect(() => service.removeDefinition(descriptor())).toThrow('changed task');
    expect(native.task.program).toBe('C:\\Windows\\System32\\cmd.exe');
  });

  it('refuses to activate a same-name task without Sapilume ownership metadata', async () => {
    const native = new FakeWindowsTaskNative();
    const service = new WindowsCoreService(undefined, native);
    native.task = taskRecord({
      program: 'C:\\Windows\\System32\\notepad.exe',
      arguments: '',
      workingDirectory: 'C:\\Windows',
      metadata: JSON.stringify({
        version: 1,
        serviceId: 'other',
        program: 'C:\\Windows\\System32\\notepad.exe',
        arguments: '',
        workingDirectory: 'C:\\Windows',
      }),
    });

    await expect(service.activateExisting()).rejects.toThrow('WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION');
    expect(native.calls).toEqual([]);
  });

  it('rejects unsupported environment injection instead of silently losing it', () => {
    const service = new WindowsCoreService(undefined, new FakeWindowsTaskNative());
    expect(() => service.renderDefinition({ ...descriptor(), environment: { PATH: 'changed' } })).toThrow('WINDOWS_CORE_SERVICE_ENVIRONMENT_UNSUPPORTED');
  });

  it('requires an absolute Windows executable and Core entrypoint', () => {
    const service = new WindowsCoreService(undefined, new FakeWindowsTaskNative());
    expect(() =>
      service.renderDefinition({
        ...descriptor(),
        programArguments: ['node.exe', 'C:\\Program Files\\Sapilume\\core\\main.js'],
      }),
    ).toThrow('WINDOWS_CORE_SERVICE_PROGRAM_REQUIRED');
    expect(() =>
      service.renderDefinition({
        ...descriptor(),
        programArguments: ['C:\\Program Files\\nodejs\\node.exe', 'core\\main.js'],
      }),
    ).toThrow('WINDOWS_CORE_SERVICE_ENTRYPOINT_REQUIRED');
  });
});
