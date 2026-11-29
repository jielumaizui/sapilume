import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type CoreServiceDescriptor,
  defaultMacosCoreServiceLocation,
  LaunchctlFailed,
  type LaunchctlRunner,
  MacosCoreService,
  ProcessLaunchctlRunner,
} from './macos-core-service.js';

const childProcess = vi.hoisted(() => ({
  execFile:
    vi.fn<
      (
        file: string,
        args: readonly string[],
        options: { readonly timeout: number },
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => void
    >(),
}));

vi.mock('node:child_process', () => childProcess);

const directories: string[] = [];

afterEach(() => {
  childProcess.execFile.mockReset();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-macos-core-service-'));
  directories.push(value);
  return value;
}

function descriptor(root: string): CoreServiceDescriptor {
  return {
    programArguments: [process.execPath, '/opt/sapilume/core/dist/main.js', 'serve'],
    environment: { SAPILUME_DATA_DIR: root },
    stdoutPath: join(root, 'logs', 'core.stdout.log'),
    stderrPath: join(root, 'logs', 'core.stderr.log'),
  };
}

class FakeRunner implements LaunchctlRunner {
  readonly calls: string[][] = [];
  failKickstart = false;
  loaded = false;
  printOutput = '';
  printFailure: Error | null = null;

  run(args: string[]): Promise<string> {
    this.calls.push(args);
    if (args[0] === 'print') {
      if (this.printFailure !== null) return Promise.reject(this.printFailure);
      return this.loaded ? Promise.resolve(this.printOutput) : Promise.reject(new LaunchctlFailed(args, 'Could not find service'));
    }
    if (args[0] === 'kickstart' && this.failKickstart) {
      return Promise.reject(new LaunchctlFailed(args, 'not found'));
    }
    if (args[0] === 'bootstrap') this.loaded = true;
    if (args[0] === 'bootout') this.loaded = false;
    return Promise.resolve('');
  }
}

describe('MacosCoreService ownership boundary', () => {
  it.each([false, true])('restores missing reset definition with previous registration %s', async (wasLoaded) => {
    const root = directory();
    const definitionPath = join(root, 'Library', 'LaunchAgents', 'com.sapilume.core.plist');
    const runner = new FakeRunner();
    const service = new MacosCoreService({ definitionPath, serviceId: 'com.sapilume.core' }, runner);
    await service.restoreAfterReset(descriptor(root), wasLoaded);
    await service.restoreAfterReset(descriptor(root), wasLoaded);
    expect(service.readInstalledDefinition()).toBe(service.renderDefinition(descriptor(root)));
    expect(runner.loaded).toBe(wasLoaded);
    expect(runner.calls.filter(([verb]) => verb !== 'print').map(([verb]) => verb)).toEqual(wasLoaded ? ['bootstrap'] : []);
  });

  it.each([false, true])('preserves a foreign definition with current registration %s', async (loaded) => {
    const root = directory();
    const definitionPath = join(root, 'foreign.plist');
    writeFileSync(definitionPath, 'foreign');
    const runner = new FakeRunner();
    runner.loaded = loaded;
    const service = new MacosCoreService({ definitionPath, serviceId: 'com.sapilume.core' }, runner);
    await expect(service.restoreAfterReset(descriptor(root), true)).rejects.toThrow();
    expect(readFileSync(definitionPath, 'utf8')).toBe('foreign');
    expect(runner.calls.map(([verb]) => verb)).toEqual(['print']);
  });

  it('refuses a symlinked service entry without modifying its target', async () => {
    const root = directory();
    const target = join(root, 'user-owned.plist');
    const definitionPath = join(root, 'Library', 'LaunchAgents', 'com.sapilume.core.plist');
    writeFileSync(target, 'user-owned\n');
    requireDirectory(join(root, 'Library', 'LaunchAgents'));
    symlinkSync(target, definitionPath);
    const service = new MacosCoreService({ definitionPath, serviceId: 'com.sapilume.core' }, new FakeRunner());

    await expect(service.install(descriptor(root))).rejects.toMatchObject({
      code: 'CONNECTOR_PATH_NOT_REGULAR_FILE',
    });
    expect(readFileSync(target, 'utf8')).toBe('user-owned\n');
  });

  it('refuses to delete a non-matching service definition', () => {
    const root = directory();
    const definitionPath = join(root, 'Library', 'LaunchAgents', 'com.sapilume.core.plist');
    requireDirectory(join(root, 'Library', 'LaunchAgents'));
    writeFileSync(definitionPath, 'user-owned\n');
    const service = new MacosCoreService({ definitionPath, serviceId: 'com.sapilume.core' }, new FakeRunner());

    expect(() => service.removeDefinition(descriptor(root))).toThrow(/CONNECTOR_PATH_CONTENT_MISMATCH/u);
    expect(readFileSync(definitionPath, 'utf8')).toBe('user-owned\n');
  });

  it('does not unload a same-label definition that differs from this installation', async () => {
    const root = directory();
    const definitionPath = join(root, 'Library', 'LaunchAgents', 'com.sapilume.core.plist');
    requireDirectory(join(root, 'Library', 'LaunchAgents'));
    writeFileSync(definitionPath, 'user-owned\n');
    const runner = new FakeRunner();
    const service = new MacosCoreService({ definitionPath, serviceId: 'com.sapilume.core' }, runner);

    await expect(service.unload(descriptor(root))).rejects.toThrow('MACOS_CORE_SERVICE_FOREIGN_DEFINITION');
    expect(runner.calls).toEqual([]);
  });

  it('only activates an existing definition and falls back from kickstart to bootstrap', async () => {
    const root = directory();
    const definitionPath = join(root, 'Library', 'LaunchAgents', 'com.sapilume.core.plist');
    requireDirectory(join(root, 'Library', 'LaunchAgents'));
    writeFileSync(definitionPath, 'Sapilume service definition\n');
    const runner = new FakeRunner();
    runner.failKickstart = true;
    const service = new MacosCoreService({ definitionPath, serviceId: 'com.sapilume.core' }, runner, 777);

    await expect(service.activateExisting()).resolves.toBe(true);
    expect(runner.calls.map((args) => args[0])).toEqual(['kickstart', 'bootstrap']);
    expect(runner.calls[0]).toEqual(['kickstart', 'gui/777/com.sapilume.core']);

    const absent = new MacosCoreService({ definitionPath: join(root, 'absent.plist'), serviceId: 'com.sapilume.core' }, runner);
    await expect(absent.activateExisting()).resolves.toBe(false);
  });

  it('wakes a managed service without killing the process and reserves forced restart for an explicit kickstart', async () => {
    const root = directory();
    const definitionPath = join(root, 'com.sapilume.core.plist');
    writeFileSync(definitionPath, 'Sapilume service definition\n');
    const runner = new FakeRunner();
    const service = new MacosCoreService({ definitionPath, serviceId: 'com.sapilume.core' }, runner, 777);

    await Promise.all([service.activateExisting(), service.activateExisting()]);
    await service.kickstart();

    expect(runner.calls).toEqual([
      ['kickstart', 'gui/777/com.sapilume.core'],
      ['kickstart', 'gui/777/com.sapilume.core'],
      ['kickstart', '-k', 'gui/777/com.sapilume.core'],
    ]);
  });

  it('renders one escaped canonical LaunchAgent at the current-user location', () => {
    const root = directory();
    const location = defaultMacosCoreServiceLocation(root);
    const service = new MacosCoreService(location, new FakeRunner(), 777);
    const rendered = service.renderDefinition({
      programArguments: ['/Applications/A&B/node', '<main>', 'say "hello"'],
      environment: { SAPILUME_TEST: 'a > b' },
      stdoutPath: join(root, 'out & log'),
      stderrPath: join(root, 'error > log'),
    });

    expect(location).toEqual({
      definitionPath: join(root, 'Library', 'LaunchAgents', 'com.sapilume.core.plist'),
      serviceId: 'com.sapilume.core',
    });
    expect(rendered).toContain('/Applications/A&amp;B/node');
    expect(rendered).toContain('&lt;main&gt;');
    expect(rendered).toContain('say &quot;hello&quot;');
    expect(rendered).toContain('a &gt; b');
    expect(service.uninstallRecoveryAction()).toContain('launchctl bootout gui/777/com.sapilume.core');
  });

  it('installs, observes, unloads and removes only its exact definition', async () => {
    const root = directory();
    const definitionPath = join(root, 'Library', 'LaunchAgents', 'com.sapilume.core.plist');
    const runner = new FakeRunner();
    runner.loaded = true;
    runner.printOutput = 'pid = 4321\n';
    const service = new MacosCoreService({ definitionPath, serviceId: 'com.sapilume.core' }, runner, 777);
    const owned = descriptor(root);

    await service.install(owned);
    expect(readFileSync(definitionPath, 'utf8')).toBe(service.renderDefinition(owned));
    expect(runner.calls.map((args) => args[0])).toEqual(['print', 'bootout', 'bootstrap']);
    runner.printOutput = 'pid = 4321\n';
    await expect(service.loadedPid()).resolves.toBe(4321);
    await expect(service.ownsRuntime({ pid: 4321 })).resolves.toBe(true);
    await expect(service.ownsRuntime({ pid: 9 })).resolves.toBe(false);

    await service.unload(owned);
    expect(runner.loaded).toBe(false);
    await service.uninstall(owned);
    expect(service.readInstalledDefinition()).toBeNull();
    expect(() => service.removeDefinition(owned)).not.toThrow();
  });

  it('distinguishes an unloaded service, pid-less output and unexpected launchctl failures', async () => {
    const root = directory();
    const service = new MacosCoreService(
      { definitionPath: join(root, 'Library', 'LaunchAgents', 'com.sapilume.core.plist'), serviceId: 'com.sapilume.core' },
      new FakeRunner(),
    );
    const runner = new FakeRunner();
    const observed = new MacosCoreService({ definitionPath: join(root, 'Library', 'LaunchAgents', 'observed.plist'), serviceId: 'com.sapilume.core' }, runner);

    await expect(service.isLoaded()).resolves.toBe(false);
    await expect(service.loadedPid()).resolves.toBeNull();
    runner.loaded = true;
    runner.printOutput = 'state = running\n';
    await expect(observed.isLoaded()).resolves.toBe(true);
    await expect(observed.loadedPid()).resolves.toBeNull();
    runner.printFailure = new LaunchctlFailed(['print'], 'permission denied');
    await expect(observed.isLoaded()).rejects.toBe(runner.printFailure);
    await expect(observed.loadedPid()).rejects.toBe(runner.printFailure);
    runner.printFailure = new Error('runner failed');
    await expect(observed.isLoaded()).rejects.toBe(runner.printFailure);
  });

  it('bounds launchctl execution and retains its concrete failure detail', async () => {
    const runner = new ProcessLaunchctlRunner(1_234);
    childProcess.execFile.mockImplementationOnce((file, args, options, callback) => {
      expect({ file, args, options }).toEqual({ file: 'launchctl', args: ['print', 'gui/777/com.sapilume.core'], options: { timeout: 1_234 } });
      callback(null, 'state = running\n', '');
    });
    await expect(runner.run(['print', 'gui/777/com.sapilume.core'])).resolves.toBe('state = running\n');

    childProcess.execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(new Error('spawn failed'), '', 'permission denied\n'));
    await expect(runner.run(['bootstrap', 'gui/777', 'owned.plist'])).rejects.toMatchObject({
      name: 'LaunchctlFailed',
      code: 'LAUNCHCTL_FAILED',
      detail: 'permission denied',
    });

    childProcess.execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(new Error('spawn failed'), '', ''));
    await expect(runner.run(['kickstart', 'gui/777/com.sapilume.core'])).rejects.toMatchObject({ detail: 'spawn failed' });
  });

  it.each(['isLoaded', 'loadedPid'] as const)('does not turn interrupted print stderr into absence in %s', async (method) => {
    const service = new MacosCoreService({ definitionPath: join(directory(), 'service.plist'), serviceId: 'synthetic' }, new ProcessLaunchctlRunner(10));
    childProcess.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
      callback(Object.assign(new Error('terminated'), { signal: 'SIGTERM' }), '', 'Could not find service'),
    );
    await expect(service[method]()).rejects.toMatchObject({ interrupted: true, processSettlement: undefined });
  });

  it('does not bootstrap after an interrupted kickstart', async () => {
    const definitionPath = join(directory(), 'service.plist');
    writeFileSync(definitionPath, 'synthetic');
    const service = new MacosCoreService({ definitionPath, serviceId: 'synthetic' }, new ProcessLaunchctlRunner(10));
    childProcess.execFile.mockImplementation((_file, args, _options, callback) => {
      if (args[0] === 'kickstart') callback(Object.assign(new Error('terminated'), { killed: true }), '', '');
      else callback(null, '', '');
    });
    const error = await service.activateExisting().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(LaunchctlFailed);
    expect(childProcess.execFile.mock.calls.map((call) => call[1][0])).toEqual(['kickstart']);
  });

  it.each([{ code: 5 }, { code: 'ENOENT' }])('keeps a completed failure separate from interrupted mutations: %j', async (status) => {
    const cause = Object.assign(new Error('reported failure'), status);
    childProcess.execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(cause, '', 'failure detail'));
    await expect(new ProcessLaunchctlRunner(10).run(['bootout', 'synthetic'])).rejects.toMatchObject({
      cause,
      interrupted: false,
      processSettlement: undefined,
    });
  });

  it('surfaces a non-regular installed definition instead of treating it as absent', () => {
    const root = directory();
    const definitionPath = join(root, 'definition-directory');
    mkdirSync(definitionPath);
    const service = new MacosCoreService({ definitionPath, serviceId: 'com.sapilume.core' }, new FakeRunner());

    expect(() => service.readInstalledDefinition()).toThrow();
  });
});

function requireDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}
