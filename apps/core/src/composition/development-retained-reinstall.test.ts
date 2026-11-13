import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { materializeDataGeneration } from './data-generation-materializer.js';
import { DevelopmentFreshInstallMaterializer } from './development-fresh-install-materializer.js';
import { materializeDevelopmentInstallArtifacts } from './development-install-artifacts.js';
import { resolveInstallLayout } from './install-layout.js';
import { corePackageDir, defaultMigrationsDir, repoRootDir } from './paths.js';
import { rootIdentityV1 } from './root-identity-v1.js';
import * as runtimeMaterializer from './stable-runtime-materializer.js';

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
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
  it('rejects a retained runtime moved beneath a replacement parent during attestation', { timeout: 20_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-runtime-parent-drift-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const input = {
      layout,
      executableSourceRoot: join(corePackageDir, 'dist', 'development-executable'),
      runtimeSourceRoot: runtimeSource(),
      stableLauncherSourcePath: join(corePackageDir, 'dist', 'stable-launcher.cjs'),
      nodeVersion: '24.19.0',
      platform: process.platform === 'win32' ? ('win32' as const) : ('darwin' as const),
      arch: process.arch === 'x64' ? ('x64' as const) : ('arm64' as const),
    };
    const first = await materializeDevelopmentInstallArtifacts({ ...input, executableGenerationId: 'first' });
    const identity = rootIdentityV1(layout.stableRuntimeRoot, Error);
    const parent = join(layout.controlRoot, 'runtime');
    const previous = join(layout.controlRoot, 'runtime-displaced');
    const leaf = layout.stableRuntimeRoot.split(/[\/]/u).at(-1)!;
    vi.spyOn(runtimeMaterializer, 'attestStableRuntime').mockImplementationOnce(async () => {
      await Promise.resolve();
      renameSync(parent, previous);
      mkdirSync(parent, { mode: 0o700 });
      if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(parent, true);
      renameSync(join(previous, leaf), layout.stableRuntimeRoot);
      writeFileSync(join(parent, 'foreign'), 'retain', { mode: 0o600 });
    });
    await expect(
      materializeDevelopmentInstallArtifacts({ ...input, executableGenerationId: 'second', existingStableLauncher: first.stableLauncher }),
    ).rejects.toThrow('parent changed during attestation');
    expect(rootIdentityV1(layout.stableRuntimeRoot, Error)).toEqual(identity);
    expect(readFileSync(join(parent, 'foreign'), 'utf8')).toBe('retain');
  });

  it.each([false, true])('defers new data until runtime validation and preserves recovered data: %s', { timeout: 20_000 }, async (existingData) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-runtime-failure-resume-'));
    roots.push(root);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const source = {
      executableRoot: join(corePackageDir, 'dist', 'development-executable'),
      runtimeRoot: runtimeSource(),
      stableLauncherPath: join(corePackageDir, 'dist', 'stable-launcher.cjs'),
      nodeVersion: '24.19.0',
      platform: process.platform === 'win32' ? ('win32' as const) : ('darwin' as const),
      arch: process.arch === 'x64' ? ('x64' as const) : ('arm64' as const),
      migrationsDir: defaultMigrationsDir,
    };
    const parent = (path: string) => {
      secureNativeFiles.ensureOwnerOnlyDirectory(path);
      return rootIdentityV1(path, Error);
    };
    const input = {
      preparedParents: {
        control: parent(layout.controlRoot),
        executable: parent(join(layout.generationsRoot, 'executable')),
        data: parent(join(layout.generationsRoot, 'data')),
        runtime: parent(join(layout.controlRoot, 'runtime')),
        launcher: parent(join(layout.controlRoot, 'launcher')),
        operations: parent(join(layout.controlRoot, 'operations')),
      },
      installationId: randomUUID(),
      controlCenterPort: 43119,
      pairId: randomUUID(),
      executableGenerationId: randomUUID(),
      dataGenerationId: randomUUID(),
      activePairBindingId: randomUUID(),
    };
    const dataDir = join(layout.generationsRoot, 'data', input.dataGenerationId);
    if (existingData) {
      materializeDataGeneration({
        generationsRoot: layout.generationsRoot,
        expectedParent: input.preparedParents.data,
        dataGenerationId: input.dataGenerationId,
        activePairBindingId: input.activePairBindingId,
        installationId: input.installationId,
        controlCenterPort: input.controlCenterPort,
        migrationsDir: source.migrationsDir,
        platform: source.platform,
      });
    }
    const identity = existingData ? rootIdentityV1(dataDir, Error) : null;
    const database = existingData ? readFileSync(join(dataDir, 'sapilume.db')) : null;
    await expect(new DevelopmentFreshInstallMaterializer(layout, { ...source, nodeVersion: '24.18.0' }).prepare(input)).rejects.toThrow(
      'RUNTIME_NODE_VERSION_ATTESTATION_FAILED',
    );
    expect(existsSync(dataDir)).toBe(existingData);
    if (existingData) {
      expect(rootIdentityV1(dataDir, Error)).toEqual(identity);
      expect(readFileSync(join(dataDir, 'sapilume.db')).equals(database!)).toBe(true);
    }
    const prepared = await new DevelopmentFreshInstallMaterializer(layout, source).prepare(input);
    expect(prepared.pair).toMatchObject({
      pairId: input.pairId,
      dataGenerationId: input.dataGenerationId,
      activePairBindingId: input.activePairBindingId,
    });
    if (existingData) {
      expect(prepared.pair.dataDirIdentity).toEqual(identity);
      expect(readFileSync(join(dataDir, 'sapilume.db')).equals(database!)).toBe(true);
    }
    const finalDatabase = readFileSync(join(dataDir, 'sapilume.db'));
    const resumed = await new DevelopmentFreshInstallMaterializer(layout, source).prepare(input);
    expect(resumed.pair).toEqual(prepared.pair);
    expect(readFileSync(join(dataDir, 'sapilume.db')).equals(finalDatabase)).toBe(true);
  });

  it.each(['DEVELOPMENT_LOCAL', 'TEST_SIGNED_ISOLATED'] as const)(
    'materializes retained %s without rebuilding data identity',
    { timeout: 20_000 },
    async (provenance) => {
      const root = mkdtempSync(join(tmpdir(), 'sapilume-retained-materializer-'));
      roots.push(root);
      const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
      const materializer = new DevelopmentFreshInstallMaterializer(layout, {
        executableRoot: join(corePackageDir, 'dist', 'development-executable'),
        runtimeRoot: runtimeSource(),
        stableLauncherPath: join(corePackageDir, 'dist', 'stable-launcher.cjs'),
        nodeVersion: '24.19.0',
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
        arch: process.arch === 'x64' ? 'x64' : 'arm64',
        migrationsDir: defaultMigrationsDir,
      });
      const parent = (path: string) => {
        secureNativeFiles.ensureOwnerOnlyDirectory(path);
        return rootIdentityV1(path, Error);
      };
      const preparedParents = {
        control: parent(layout.controlRoot),
        executable: parent(join(layout.generationsRoot, 'executable')),
        data: parent(join(layout.generationsRoot, 'data')),
        runtime: parent(join(layout.controlRoot, 'runtime')),
        launcher: parent(join(layout.controlRoot, 'launcher')),
        operations: parent(join(layout.controlRoot, 'operations')),
      };
      const first = await materializer.prepare({
        preparedParents,
        installationId: randomUUID(),
        controlCenterPort: 43119,
        pairId: randomUUID(),
        executableGenerationId: randomUUID(),
        dataGenerationId: randomUUID(),
        activePairBindingId: randomUUID(),
      });
      const pair = first.pair;
      const retained = {
        dataGenerationId: pair.dataGenerationId,
        activePairBindingId: pair.activePairBindingId,
        dataDir: pair.dataDir,
        dataDirIdentity: pair.dataDirIdentity,
        lastBuildIdentity: pair.buildIdentity,
        provenance,
        platform: pair.platform,
        arch: pair.arch,
        schemaFamily: pair.schemaFamily,
        schemaVersion: pair.schemaVersion,
        restoreEpoch: pair.restoreEpoch,
      };
      const databaseBytes = readFileSync(join(pair.dataDir, 'sapilume.db'));
      const next = await materializer.prepareRetained({
        preparedParents,
        pairId: randomUUID(),
        executableGenerationId: randomUUID(),
        existingStableLauncher: first.stableLauncher,
        retained,
      });
      expect(next.pair).toMatchObject({
        provenance,
        dataGenerationId: pair.dataGenerationId,
        activePairBindingId: pair.activePairBindingId,
        dataDir: pair.dataDir,
        dataDirIdentity: pair.dataDirIdentity,
        restoreEpoch: pair.restoreEpoch,
      });
      expect(next.pair.executableGenerationId).not.toBe(pair.executableGenerationId);
      expect(readFileSync(join(pair.dataDir, 'sapilume.db')).equals(databaseBytes)).toBe(true);
      await expect(
        materializer.prepareRetained({
          preparedParents,
          pairId: randomUUID(),
          executableGenerationId: randomUUID(),
          existingStableLauncher: first.stableLauncher,
          retained: { ...retained, platform: retained.platform === 'darwin' ? 'win32' : 'darwin' },
        }),
      ).rejects.toThrow('RETAINED_INSTALL_PLATFORM_MISMATCH');
    },
  );

  it('replaces the lifecycle-owned stable launcher when the candidate bytes changed', { timeout: 20_000 }, async () => {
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
    const first = await materializeDevelopmentInstallArtifacts({ ...shared, executableGenerationId: 'first-generation' });
    expect(readFileSync(layout.stableLauncherPath, 'utf8')).toBe(oldLauncher);

    writeFileSync(launcherSource, nextLauncher, { mode: 0o600 });
    await materializeDevelopmentInstallArtifacts({
      ...shared,
      executableGenerationId: 'second-generation',
      existingStableLauncher: first.stableLauncher,
    });

    expect(readFileSync(layout.stableLauncherPath, 'utf8')).toBe(nextLauncher);
  });

  it('preserves and rejects a stable launcher that no longer matches the lifecycle owner', { timeout: 20_000 }, async () => {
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
    const first = await materializeDevelopmentInstallArtifacts({ ...shared, executableGenerationId: 'first-generation' });
    writeFileSync(layout.stableLauncherPath, foreignLauncher, { mode: 0o600 });
    writeFileSync(launcherSource, nextLauncher, { mode: 0o600 });

    await expect(
      materializeDevelopmentInstallArtifacts({
        ...shared,
        executableGenerationId: 'second-generation',
        existingStableLauncher: first.stableLauncher,
      }),
    ).rejects.toThrow('existing stable launcher differs from lifecycle owner');
    expect(readFileSync(layout.stableLauncherPath, 'utf8')).toBe(foreignLauncher);
  });
});
