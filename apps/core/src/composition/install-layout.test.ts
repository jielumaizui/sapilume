import { existsSync, readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { corePackageDir } from './paths.js';
import { tmpdir } from 'node:os';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { installationLifecycleStoreCodec } from './installation-lifecycle-store.js';
import { join, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { managedAgentPaths, resolveInstallLayout, resolveWindowsInstallLayout, stableCoreServiceDescriptor } from './install-layout.js';

const versionFile = join(corePackageDir, 'dist', 'stable-runtime', 'node-version');
const freshNodeVersion = existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() : process.versions.node;

describe('installation lifecycle layout', () => {
  if (process.platform === 'win32') {
    it('keeps managed Agent paths outside executable and data generations', () => {
      const layout = resolveWindowsInstallLayout(
        { USERPROFILE: String.raw`D:\isolated\home`, LOCALAPPDATA: String.raw`D:\isolated\local` },
        String.raw`D:\isolated\sapilume`,
      );
      const paths = managedAgentPaths(layout);
      expect(paths.nodePath).toBe(layout.stableRuntimeEntrypointPath);
      expect(paths.dataDir).toBe(join(layout.controlRoot, 'runtime'));
      expect(paths.openCodeInstallationIdPath).toBe(join(layout.openCodeConfigDir, 'plugins', '.sapilume-installation-id'));
      expect(paths.hermesInstallationIdPath).toBe(join(layout.hermesHome, 'plugins', 'sapilume', '.sapilume-installation-id'));
      expect(paths.clineInstallationIdPath).toBe(join(layout.clineHome, 'plugins', '.sapilume-installation-id'));
      for (const path of Object.values(paths.assets)) {
        expect(path.startsWith(layout.externalAssetsRoot + sep)).toBe(true);
        expect(path).not.toContain(`${sep}generations${sep}`);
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
      stableRuntimeEntrypointPath: expect.stringContaining(`${sep}${join('control', 'runtime')}${sep}node-${freshNodeVersion}-darwin-`),
      stableLauncherPath: join(controlRoot, 'launcher', 'sapilume-stable-launcher.cjs'),
      runtimeDescriptorPath: join(controlRoot, 'runtime', 'control-center.runtime.json'),
      managedBackupRoot: join(managedOutputRoot, 'backups'),
      managedExportRoot: join(managedOutputRoot, 'exports'),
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
    expect(layout.stableRuntimeEntrypointPath).toContain(`node-${freshNodeVersion}-win32-x64`);
    expect(layout.managedExportRoot).toBe(String.raw`C:\Users\test\AppData\Local\Sapilume\managed\exports`);
    expect(layout.clineHome).toBe(String.raw`C:\isolated\cline-profile`);
  });

  it('retains an existing runtime identity after the host Node changes and rejects corrupt store data', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sapilume-runtime-layout-')));
    try {
      const layout = process.platform === 'win32' ? resolveWindowsInstallLayout({ USERPROFILE: root }, root) : resolveInstallLayout({ HOME: root }, root);
      const host = { platform: process.platform === 'win32' ? ('win32' as const) : ('darwin' as const), arch: process.arch as 'arm64' | 'x64' };
      const payload = lifecyclePayloadFixture(root, 'ACTIVE', host);
      const runtimeRoot = join(layout.controlRoot, 'runtime', `node-24.19.0-${host.platform}-${host.arch}`);
      const stored = {
        ...payload,
        launcherControl: { ...payload.launcherControl, stableRuntime: { ...payload.launcherControl.stableRuntime, root: runtimeRoot } },
      };
      mkdirSync(layout.controlRoot);
      writeFileSync(layout.lifecycleStorePath, installationLifecycleStoreCodec.encode(stored));
      const reopen = () =>
        process.platform === 'win32' ? resolveWindowsInstallLayout({ USERPROFILE: root }, root) : resolveInstallLayout({ HOME: root }, root);
      expect(reopen().stableRuntimeRoot).toBe(runtimeRoot);
      writeFileSync(layout.lifecycleStorePath, 'corrupt');
      expect(reopen).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('renders one stable service target outside the generation roots', () => {
    const layout = resolveInstallLayout({ HOME: '/tmp/home' }, '/tmp/sapilume-installation');
    const service = stableCoreServiceDescriptor(layout);
    expect(service.programArguments).toEqual([layout.stableRuntimeEntrypointPath, layout.stableLauncherPath, '--installation-root', layout.installationRoot]);
    expect(JSON.stringify(service)).not.toContain('/generations/');
  });

  it.each(['DEVELOPMENT_LOCAL', 'TEST_SIGNED_ISOLATED'] as const)('resolves retained %s and still rejects runtime identity drift', (provenance) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sapilume-retained-layout-')));
    try {
      const reopen = () =>
        process.platform === 'win32' ? resolveWindowsInstallLayout({ USERPROFILE: root }, root) : resolveInstallLayout({ HOME: root }, root);
      const layout = reopen();
      const platform = process.platform === 'win32' ? ('win32' as const) : ('darwin' as const);
      const arch = process.arch === 'x64' ? ('x64' as const) : ('arm64' as const);
      const payload = lifecyclePayloadFixture(root, 'RETAINED', { platform, arch });
      const state = payload.launcherControl.installationState;
      if (state.mode !== 'UNINSTALLED_DATA_RETAINED') throw new Error('fixture is not retained');
      const runtime = { ...payload.launcherControl.stableRuntime, root: join(layout.controlRoot, 'runtime', `node-24.19.0-${platform}-${arch}`) };
      const stored = {
        ...payload,
        launcherControl: {
          ...payload.launcherControl,
          stableRuntime: runtime,
          installationState: { ...state, retainedDataGeneration: { ...state.retainedDataGeneration, provenance } },
        },
      };
      mkdirSync(layout.controlRoot);
      const exact = installationLifecycleStoreCodec.encode(stored);
      writeFileSync(layout.lifecycleStorePath, exact);
      expect(reopen().stableRuntimeRoot).toBe(runtime.root);
      expect(readFileSync(layout.lifecycleStorePath, 'utf8')).toBe(exact);
      for (const changed of [
        { ...runtime, platform: platform === 'darwin' ? ('win32' as const) : ('darwin' as const) },
        { ...runtime, arch: arch === 'arm64' ? ('x64' as const) : ('arm64' as const) },
        { ...runtime, root: join(root, 'foreign-runtime') },
      ]) {
        writeFileSync(
          layout.lifecycleStorePath,
          installationLifecycleStoreCodec.encode({ ...stored, launcherControl: { ...stored.launcherControl, stableRuntime: changed } }),
        );
        expect(reopen).toThrow(/runtime (platform|root)/u);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
