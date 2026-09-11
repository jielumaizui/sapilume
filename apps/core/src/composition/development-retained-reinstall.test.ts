import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { materializeDevelopmentInstallArtifacts } from './development-install-artifacts.js';
import { resolveInstallLayout } from './install-layout.js';
import { corePackageDir, repoRootDir } from './paths.js';

const roots: string[] = [];

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

function runtimeSource(): string {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-retained-runtime-'));
  roots.push(root);
  const isWindows = process.platform === 'win32';
  const bin = join(root, 'bin');
  if (!isWindows) mkdirSync(bin, { recursive: true, mode: 0o700 });
  const node = isWindows ? join(root, 'node.exe') : join(bin, 'node');
  copyFileSync(
    join(repoRootDir, '.sapilume-toolchains', `node-v24.19.0-pnpm-10.30.3-${process.platform}-${process.arch}`, 'runtime', isWindows ? 'node.exe' : 'bin/node'),
    node,
  );
  writeFileSync(join(root, 'LICENSE'), 'synthetic runtime license fixture', { mode: 0o600 });
  chmodSync(node, 0o700);
  return root;
}

describe('development retained reinstall artifacts', () => {
  it('replaces the lifecycle-owned stable launcher when the candidate bytes changed', { timeout: 20_000 }, () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-retained-launcher-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const launcherSource = join(root, 'launcher-source.cjs');
    const oldLauncher = "module.exports = { version: 'old-and-long' };\n";
    const nextLauncher = 'module.exports = {};\n';
    writeFileSync(launcherSource, oldLauncher, { mode: 0o600 });
    const shared = {
      layout,
      executableSourceRoot: join(corePackageDir, 'dist', 'development-executable'),
      runtimeSourceRoot: runtimeSource(),
      stableLauncherSourcePath: launcherSource,
      nodeVersion: '24.19.0',
      platform: (process.platform === 'win32' ? 'win32' : 'darwin') as 'darwin' | 'win32',
      arch: (process.arch === 'x64' ? 'x64' : 'arm64') as 'x64' | 'arm64',
    };
    const first = materializeDevelopmentInstallArtifacts({ ...shared, executableGenerationId: 'first-generation' });
    expect(readFileSync(layout.stableLauncherPath, 'utf8')).toBe(oldLauncher);

    writeFileSync(launcherSource, nextLauncher, { mode: 0o600 });
    materializeDevelopmentInstallArtifacts({
      ...shared,
      executableGenerationId: 'second-generation',
      existingStableLauncher: first.stableLauncher,
    });

    expect(readFileSync(layout.stableLauncherPath, 'utf8')).toBe(nextLauncher);
  });

  it('preserves and rejects a stable launcher that no longer matches the lifecycle owner', { timeout: 20_000 }, () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-retained-launcher-drift-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const launcherSource = join(root, 'launcher-source.cjs');
    const oldLauncher = "module.exports = { version: 'owned' };\n";
    const nextLauncher = "module.exports = { version: 'next' };\n";
    const foreignLauncher = "module.exports = { version: 'foreign' };\n";
    writeFileSync(launcherSource, oldLauncher, { mode: 0o600 });
    const shared = {
      layout,
      executableSourceRoot: join(corePackageDir, 'dist', 'development-executable'),
      runtimeSourceRoot: runtimeSource(),
      stableLauncherSourcePath: launcherSource,
      nodeVersion: '24.19.0',
      platform: (process.platform === 'win32' ? 'win32' : 'darwin') as 'darwin' | 'win32',
      arch: (process.arch === 'x64' ? 'x64' : 'arm64') as 'x64' | 'arm64',
    };
    const first = materializeDevelopmentInstallArtifacts({ ...shared, executableGenerationId: 'first-generation' });
    writeFileSync(layout.stableLauncherPath, foreignLauncher, { mode: 0o600 });
    writeFileSync(launcherSource, nextLauncher, { mode: 0o600 });

    expect(() =>
      materializeDevelopmentInstallArtifacts({
        ...shared,
        executableGenerationId: 'second-generation',
        existingStableLauncher: first.stableLauncher,
      }),
    ).toThrow('existing stable launcher differs from lifecycle owner');
    expect(readFileSync(layout.stableLauncherPath, 'utf8')).toBe(foreignLauncher);
  });
});
