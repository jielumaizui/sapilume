import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LaunchctlFailed,
  MacosCoreService,
  type CoreServiceDescriptor,
  type LaunchctlRunner,
} from './macos-core-service.js';

const directories: string[] = [];

afterEach(() => {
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

  run(args: string[]): Promise<string> {
    this.calls.push(args);
    if (args[0] === 'print') return Promise.reject(new LaunchctlFailed(args, 'Could not find service'));
    if (args[0] === 'kickstart' && this.failKickstart) {
      return Promise.reject(new LaunchctlFailed(args, 'not found'));
    }
    return Promise.resolve('');
  }
}

describe('MacosCoreService ownership boundary', () => {
  it('refuses a symlinked service entry without modifying its target', async () => {
    const root = directory();
    const target = join(root, 'user-owned.plist');
    const definitionPath = join(root, 'Library', 'LaunchAgents', 'com.sapilume.core.plist');
    writeFileSync(target, 'user-owned\n');
    requireDirectory(join(root, 'Library', 'LaunchAgents'));
    symlinkSync(target, definitionPath);
    const service = new MacosCoreService(
      { definitionPath, serviceId: 'com.sapilume.core' },
      new FakeRunner(),
    );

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
    const service = new MacosCoreService(
      { definitionPath, serviceId: 'com.sapilume.core' },
      new FakeRunner(),
    );

    expect(() => service.removeDefinition(descriptor(root))).toThrow(/CONNECTOR_PATH_CONTENT_MISMATCH/u);
    expect(readFileSync(definitionPath, 'utf8')).toBe('user-owned\n');
  });

  it('does not unload a same-label definition that differs from this installation', async () => {
    const root = directory();
    const definitionPath = join(root, 'Library', 'LaunchAgents', 'com.sapilume.core.plist');
    requireDirectory(join(root, 'Library', 'LaunchAgents'));
    writeFileSync(definitionPath, 'user-owned\n');
    const runner = new FakeRunner();
    const service = new MacosCoreService(
      { definitionPath, serviceId: 'com.sapilume.core' },
      runner,
    );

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
    const service = new MacosCoreService({ definitionPath, serviceId: 'com.sapilume.core' }, runner);

    await expect(service.activateExisting()).resolves.toBe(true);
    expect(runner.calls.map((args) => args[0])).toEqual(['kickstart', 'bootstrap']);

    const absent = new MacosCoreService(
      { definitionPath: join(root, 'absent.plist'), serviceId: 'com.sapilume.core' },
      runner,
    );
    await expect(absent.activateExisting()).resolves.toBe(false);
  });
});

function requireDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}
