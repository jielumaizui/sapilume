import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CoreServiceDescriptor } from './core-service.js';
import { WindowsCoreService } from './windows-core-service.js';
import { WindowsCredentialManager, windowsDesktopNative } from './windows-desktop.js';

const nativeWindowsCi = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1';

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function readRuntime(path: string): Promise<{ readonly pid: number; readonly parentPid: number } | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as { readonly pid: number; readonly parentPid: number };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function waitForRuntime(path: string): Promise<{ readonly pid: number; readonly parentPid: number }> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const runtime = await readRuntime(path);
    if (runtime !== null) return runtime;
    await wait(250);
  }
  throw new Error('Windows Core Task did not publish its runner-temporary runtime record');
}

describe.skipIf(!nativeWindowsCi)('Windows desktop native remote-CI integration', () => {
  it('metadata-inspects a temporary credential without returning its secret', () => {
    const credentials = new WindowsCredentialManager();
    const credentialService = `windows-ci-inspect-${randomUUID()}`;
    const sentinel = `native-inspect-secret-${randomUUID()}`;
    try {
      credentials.create(credentialService, 'installation', sentinel);
      const observation = credentials.inspect(credentialService, 'installation');
      expect(observation).toBe(true);
      expect(JSON.stringify(observation)).not.toContain(sentinel);
    } finally {
      credentials.delete(credentialService, 'installation');
    }
    expect(credentials.inspect(credentialService, 'installation')).toBe(false);
  });

  it('round-trips a runner credential and installs, attributes, stops, and exactly removes one runner task', async () => {
    const temporaryDir = await mkdtemp(join(tmpdir(), 'sapilume-windows-core-'));
    const nonce = randomUUID();
    const credentialService = `windows-ci-${nonce}`;
    const credentials = new WindowsCredentialManager();
    const runtimePath = join(temporaryDir, 'runtime.json');
    const scriptPath = join(temporaryDir, 'core-task.mjs');
    const descriptor: CoreServiceDescriptor = {
      programArguments: [process.execPath, scriptPath],
      environment: {},
      stdoutPath: join(temporaryDir, 'stdout.log'),
      stderrPath: join(temporaryDir, 'stderr.log'),
    };
    const service = new WindowsCoreService({
      definitionRef: `\\Sapilume.Core.CI.${nonce}`,
      serviceId: 'Sapilume.Core.CI',
    });

    const failures: unknown[] = [];
    try {
      await writeFile(
        scriptPath,
        [
          `import { writeFileSync } from 'node:fs';`,
          `writeFileSync(${JSON.stringify(runtimePath)}, JSON.stringify({ pid: process.pid, parentPid: process.ppid }));`,
          `setTimeout(() => {}, 60_000);`,
          '',
        ].join('\n'),
        'utf8',
      );
      credentials.create(credentialService, 'installation', 'runner-secret-✓');
      expect(credentials.inspect(credentialService, 'installation')).toBe(true);
      expect(credentials.read(credentialService, 'installation')).toBe('runner-secret-✓');
      expect(() => credentials.create(credentialService, 'installation', 'replacement')).toThrow('SECURE_CREDENTIAL_ALREADY_EXISTS');
      expect(() => credentials.create(credentialService, 'empty', '')).toThrow('WINDOWS_CREDENTIAL_INVALID');

      await service.install(descriptor);
      expect(windowsDesktopNative.describeWindowsCoreTask(service.definitionPath)).toMatchObject({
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
      });
      const runtime = await waitForRuntime(runtimePath);
      await expect(service.ownsRuntime(runtime)).resolves.toBe(true);
      await expect(service.loadedPid()).resolves.toBe(runtime.pid);

      await service.uninstall(descriptor);
      expect(service.readInstalledDefinition()).toBeNull();
      credentials.delete(credentialService, 'installation');
      expect(credentials.inspect(credentialService, 'installation')).toBe(false);
      expect(credentials.read(credentialService, 'installation')).toBeNull();
    } catch (error) {
      failures.push(error);
    } finally {
      for (const cleanup of [
        () => service.uninstall(descriptor),
        () => credentials.delete(credentialService, 'installation'),
        () => rm(temporaryDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
      ]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Windows desktop task test and cleanup failed');
  }, 40_000);

  it('preserves a foreign same-name task and removes it only through its exact native descriptor', async () => {
    const temporaryDir = await mkdtemp(join(tmpdir(), 'sapilume-windows-foreign-task-'));
    const nonce = randomUUID();
    const definitionRef = `\\Sapilume.Core.Foreign.CI.${nonce}`;
    const descriptor: CoreServiceDescriptor = {
      programArguments: [process.execPath, join(temporaryDir, 'unused.mjs')],
      environment: {},
      stdoutPath: join(temporaryDir, 'stdout.log'),
      stderrPath: join(temporaryDir, 'stderr.log'),
    };
    const service = new WindowsCoreService({ definitionRef, serviceId: 'Sapilume.Core.CI' });
    const rendered = JSON.parse(service.renderDefinition(descriptor)) as {
      readonly program: string;
      readonly arguments: string;
      readonly workingDirectory: string;
    };
    const foreignMetadata = `foreign-${nonce}`;
    const failures: unknown[] = [];

    try {
      windowsDesktopNative.installWindowsCoreTask(definitionRef, rendered.program, rendered.arguments, rendered.workingDirectory, foreignMetadata);

      await expect(service.install(descriptor)).rejects.toThrow('WINDOWS_CORE_SERVICE_FOREIGN_DEFINITION');
      expect(windowsDesktopNative.describeWindowsCoreTask(definitionRef)?.metadata).toBe(foreignMetadata);
    } catch (error) {
      failures.push(error);
    } finally {
      for (const cleanup of [
        () =>
          windowsDesktopNative.removeWindowsCoreTaskIfExact(definitionRef, rendered.program, rendered.arguments, rendered.workingDirectory, foreignMetadata),
        () => rm(temporaryDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
      ]) {
        try {
          await cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Windows foreign task test and cleanup failed');
    expect(windowsDesktopNative.describeWindowsCoreTask(definitionRef)).toBeNull();
  }, 20_000);
});
