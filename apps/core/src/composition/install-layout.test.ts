import { randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  managedAgentPaths,
  resolveActiveInstallLayout,
  resolveInstallLayout,
  resolveWindowsInstallLayout,
  stableCoreServiceDescriptor,
} from './install-layout.js';

describe('installation lifecycle layout', () => {
  if (process.platform === 'win32') {
    it('keeps managed Agent paths stable across executable and data generation changes', () => {
      const layout = resolveWindowsInstallLayout(
        { USERPROFILE: String.raw`D:\isolated\home`, LOCALAPPDATA: String.raw`D:\isolated\local` },
        String.raw`D:\isolated\sapilume`,
      );
      const first = resolveActiveInstallLayout(layout, randomUUID(), randomUUID(), 'win32');
      const second = resolveActiveInstallLayout(layout, randomUUID(), randomUUID(), 'win32');
      expect(first.activeExecutableRoot).not.toBe(second.activeExecutableRoot);
      expect(first.activeDataDir).not.toBe(second.activeDataDir);
      const paths = managedAgentPaths(first);
      expect(managedAgentPaths(second)).toEqual(paths);
      expect(paths.nodePath).toBe(layout.stableRuntimeEntrypointPath);
      expect(paths.dataDir).toBe(join(layout.controlRoot, 'runtime'));
      expect(paths.openCodeInstallationIdPath).toBe(join(layout.openCodeConfigDir, 'plugins', '.sapilume-installation-id'));
      expect(paths.hermesInstallationIdPath).toBe(join(layout.hermesHome, 'plugins', 'sapilume', '.sapilume-installation-id'));
      expect(paths.clineInstallationIdPath).toBe(join(layout.clineHome, 'plugins', '.sapilume-installation-id'));
      for (const path of Object.values(paths.assets)) {
        expect(path.startsWith(layout.externalAssetsRoot + sep)).toBe(true);
        expect(path).not.toContain(first.activeExecutableRoot);
        expect(path).not.toContain(first.activeDataDir);
      }
    });
  }

  it('keeps control, managed and generation roots as disjoint installation children', () => {
    const installationRoot = resolve('/tmp/sapilume-installation');
    const layout = resolveInstallLayout({ HOME: '/tmp/home' }, installationRoot);
    const controlRoot = join(installationRoot, 'control');
    const generationsRoot = join(installationRoot, 'generations');
    const managedOutputRoot = join(installationRoot, 'managed');

    expect(layout).toMatchObject({
      installationRoot,
      controlRoot,
      generationsRoot,
      managedOutputRoot,
      lifecycleStorePath: join(controlRoot, 'installation-lifecycle.json'),
      lifecycleLockPath: join(controlRoot, 'installation-lifecycle.lock'),
      stableRuntimeEntrypointPath: expect.stringContaining(`${sep}${join('control', 'runtime')}${sep}node-24.19.0-darwin-`),
      stableLauncherPath: join(controlRoot, 'launcher', 'sapilume-stable-launcher.cjs'),
      runtimeDescriptorPath: join(controlRoot, 'runtime', 'control-center.runtime.json'),
      managedBackupRoot: join(managedOutputRoot, 'backups'),
      managedExportRoot: join(managedOutputRoot, 'exports'),
    });
    const executableGenerationId = randomUUID();
    const dataGenerationId = randomUUID();
    expect(resolveActiveInstallLayout(layout, executableGenerationId, dataGenerationId, 'darwin')).toMatchObject({
      activeExecutableRoot: join(generationsRoot, 'executable', executableGenerationId),
      activeDataDir: join(generationsRoot, 'data', dataGenerationId),
    });
  });

  it('uses native Windows topology without borrowing POSIX separators', () => {
    const installationRoot = String.raw`C:\Users\test\AppData\Local\Sapilume`;
    const layout = resolveWindowsInstallLayout(
      {
        USERPROFILE: String.raw`C:\Users\test`,
        LOCALAPPDATA: String.raw`C:\Users\test\AppData\Local`,
        CLINE_HOME: String.raw`C:\isolated\cline-profile`,
      },
      installationRoot,
    );

    expect(layout.lifecycleStorePath).toBe(String.raw`C:\Users\test\AppData\Local\Sapilume\control\installation-lifecycle.json`);
    expect(layout.stableRuntimeEntrypointPath).toMatch(/\\control\\runtime\\node-24\.19\.0-win32-(?:x64|arm64)\\node\.exe$/u);
    expect(layout.managedExportRoot).toBe(String.raw`C:\Users\test\AppData\Local\Sapilume\managed\exports`);
    expect(layout.clineHome).toBe(String.raw`C:\isolated\cline-profile`);
  });

  it('renders one service target whose bytes do not depend on an active pair', () => {
    const layout = resolveInstallLayout({ HOME: '/tmp/home' }, '/tmp/sapilume-installation');
    const before = stableCoreServiceDescriptor(layout);
    resolveActiveInstallLayout(layout, randomUUID(), randomUUID(), 'darwin');
    const after = stableCoreServiceDescriptor(layout);
    expect(after).toEqual(before);
    expect(before.programArguments).toEqual([layout.stableRuntimeEntrypointPath, layout.stableLauncherPath, '--installation-root', layout.installationRoot]);
    expect(JSON.stringify(before)).not.toContain('/generations/');
  });
});
