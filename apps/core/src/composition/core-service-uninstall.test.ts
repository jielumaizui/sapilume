import { describe, expect, it, vi } from 'vitest';
import type { CoreLaunchDescriptor, CoreLauncher } from '../platform/platform-adapter.js';
import { stopOwnedCoreService } from './core-service-uninstall.js';

const descriptor: CoreLaunchDescriptor = {
  programArguments: ['C:\\Program Files\\nodejs\\node.exe', 'C:\\Program Files\\Sapilume\\core\\main.js'],
  environment: {},
  stdoutPath: 'C:\\Sapilume\\core.stdout.log',
  stderrPath: 'C:\\Sapilume\\core.stderr.log',
};

function launcher(installed: string | null, ownsRuntime = true): CoreLauncher {
  return {
    serviceKind: 'windows-task',
    definitionPath: '\\Sapilume.Core',
    serviceId: 'Sapilume.Core',
    renderDefinition: () => 'expected-definition',
    readInstalledDefinition: () => installed,
    install: vi.fn(),
    kickstart: vi.fn(),
    unload: vi.fn(),
    removeDefinition: vi.fn(),
    uninstall: vi.fn(),
    isLoaded: vi.fn().mockResolvedValue(false),
    loadedPid: vi.fn().mockResolvedValue(null),
    ownsRuntime: vi.fn().mockResolvedValue(ownsRuntime),
    uninstallRecoveryAction: () => 'repair the exact Windows task',
  };
}

describe('stopOwnedCoreService', () => {
  it('fails closed when a healthy Core exists without the exact installed service', async () => {
    const coreLauncher = launcher(null);
    const supervision = {
      liveRuntime: vi.fn().mockResolvedValue({ pid: 4242 }),
      waitUntilDown: vi.fn(),
    };

    const failure = await stopOwnedCoreService(coreLauncher, supervision, descriptor, 'service-remove');

    expect(failure).toMatchObject({
      step: 'service-remove',
      message: expect.stringContaining('not attributable'),
    });
    expect(coreLauncher.unload).not.toHaveBeenCalled();
    expect(supervision.waitUntilDown).not.toHaveBeenCalled();
  });

  it('waits for the exact attributed healthy Core pid after unloading', async () => {
    const coreLauncher = launcher('expected-definition');
    const supervision = {
      liveRuntime: vi.fn().mockResolvedValue({ pid: 4242 }),
      waitUntilDown: vi.fn().mockResolvedValue(undefined),
    };

    await expect(stopOwnedCoreService(coreLauncher, supervision, descriptor, 'service-remove'))
      .resolves.toBeNull();

    expect(coreLauncher.ownsRuntime).toHaveBeenCalledWith({ pid: 4242 });
    expect(coreLauncher.unload).toHaveBeenCalledWith(descriptor);
    expect(supervision.waitUntilDown).toHaveBeenCalledWith(4242);
  });
});
