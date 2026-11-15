import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { isolatedPackageUpgradeToken, runIsolatedPackageUpgrade } from '../test-support/isolated-package-upgrade-harness.js';
import { createPackageUpgradeScenario } from '../test-support/package-upgrade-scenario.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';
import { readStableLauncherStoreFile, writeStableLauncherStoreFile } from './stable-launcher-files.js';
import { applyStableLauncherTransition } from './stable-launcher-store.js';
import { stableRuntimeContract, stableRuntimeEntrypoint, stableRuntimeExecutablePaths } from './stable-runtime-contract.js';

const ROLLBACK_TEST_TIMEOUT_MS = 30_000;
const roots: string[] = [];
const pendingCleanup = new Set<() => void>();
afterEach(() => {
  if (process.platform === 'win32') {
    const cleanups = [...pendingCleanup].reverse();
    pendingCleanup.clear();
    runAllCleanups('rollback bootstrap fixture cleanup failed', [
      ...cleanups,
      ...roots
        .splice(0)
        .reverse()
        .map((root) => () => rmSync(root, { recursive: true, force: true })),
    ]);
    return;
  }
  pendingCleanup.clear();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});
const invalid = (detail: string): Error => new Error(detail);

describe('repaired E build rollback bootstrap', () => {
  it('runs a real previous-build process against an opaque v3 store and acknowledges only the stable projection', async () => {
    expect.assertions(8);
    if ((process.platform !== 'darwin' && process.platform !== 'win32') || (process.arch !== 'arm64' && process.arch !== 'x64')) {
      throw new Error('platform is outside the previous-build rollback contract');
    }
    const platform = process.platform;
    const arch = process.arch;
    const repoRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
    const created = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-real-e-v3-rollback-'), roots);
    const marker = join(created, 'e-bootstrap-receipt.json');
    const bootstrapModule = join(repoRoot, 'apps', 'core', 'src', 'composition', 'stable-core-bootstrap.ts');
    const scenario = createPackageUpgradeScenario(created, {
      writePreviousEntrypoint: (output, installationRoot) => {
        const source = `
          import { writeFileSync } from 'node:fs';
          import { join } from 'node:path';
          import { acknowledgeStableRollbackBootstrap } from ${JSON.stringify(bootstrapModule)};
          class Service {
            serviceKind = ${JSON.stringify(process.platform === 'win32' ? 'windows-task' : 'macos-launch-agent')};
            serviceId = 'com.sapilume.package-upgrade-test';
            definitionPath = ${JSON.stringify(join(installationRoot, 'control', 'package-service'))};
            renderDefinition() { return 'stable-package-service'; }
            readInstalledDefinition() { return 'stable-package-service'; }
            install() { return Promise.resolve(); } kickstart() { return Promise.resolve(); }
            unload() { return Promise.resolve(); } removeDefinition() {}
            uninstall() { return Promise.resolve(); } isLoaded() { return Promise.resolve(true); }
            loadedPid() { return Promise.resolve(process.pid); } ownsRuntime() { return Promise.resolve(true); }
            uninstallRecoveryAction() { return 'test'; }
          }
          export async function startStableCore(context, baton) {
            await acknowledgeStableRollbackBootstrap({
              storePath: join(baton.dataDir, 'installation-lifecycle.json'), baton, pair: context.pair,
              launchAttemptToken: context.launchAttemptToken,
              uiRoot: join(context.pair.executableRoot, context.pair.uiRootRelative), nowMs: 77,
              service: new Service(), serviceDescriptor: { programArguments: [], environment: {}, stdoutPath: '', stderrPath: '' },
            });
            writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pairId: context.pair.pairId, storeVersionIgnored: true }));
          }
        `;
        buildSync({
          stdin: { contents: source, resolveDir: repoRoot, sourcefile: 'e-stable-bootstrap.ts', loader: 'ts' },
          outfile: output,
          bundle: true,
          platform: 'node',
          format: 'esm',
          target: 'node24',
          packages: 'bundle',
          sourcemap: false,
          minify: true,
          legalComments: 'none',
          logLevel: 'silent',
        });
        chmodSync(output, 0o700);
        const addon = join(dirname(dirname(output)), 'build', 'Release', 'secure_files.node');
        mkdirSync(dirname(addon), { recursive: true, mode: 0o700 });
        copyFileSync(join(repoRoot, 'packages', 'agent-connector-bridge', 'build', 'Release', 'secure_files.node'), addon);
        chmodSync(addon, 0o600);
      },
    });
    const closeDatabase = () => scenario.liveDatabase.close();
    pendingCleanup.add(() => scenario.baton.release());
    pendingCleanup.add(closeDatabase);
    const launcher = join(scenario.installationRoot, 'control', 'launcher', 'sapilume-stable-launcher.cjs');
    mkdirSync(dirname(launcher), { recursive: true, mode: 0o700 });
    copyFileSync(join(repoRoot, 'apps', 'core', 'dist', 'stable-launcher.cjs'), launcher);
    chmodSync(launcher, 0o600);
    const runtimeRoot = join(scenario.installationRoot, 'control', 'runtime', `node-24.19.0-${platform}-${arch}`);
    const runtimeEntrypoint = stableRuntimeEntrypoint(platform);
    const runtimeNode = join(runtimeRoot, ...runtimeEntrypoint.split('/'));
    mkdirSync(dirname(runtimeNode), { recursive: true, mode: 0o700 });
    copyFileSync(
      join(repoRoot, '.sapilume-toolchains', `node-v24.19.0-pnpm-10.30.3-${platform}-${arch}`, 'runtime', ...runtimeEntrypoint.split('/')),
      runtimeNode,
    );
    chmodSync(runtimeNode, 0o700);
    writeFileSync(join(runtimeRoot, 'LICENSE'), 'Node.js test runtime license fixture', { mode: 0o600 });
    const runtimeContract = stableRuntimeContract({
      nodeVersion: '24.19.0',
      platform,
      arch,
      files: walkArtifactFilesV1({ root: runtimeRoot, invalid, executablePaths: stableRuntimeExecutablePaths(platform) }),
    });
    scenario.store.compareAndSwap(0, scenario.baton, (current) => ({
      ...current,
      launcherControl: {
        ...current.launcherControl,
        storeRevision: 1,
        stableRuntime: {
          root: runtimeRoot,
          entrypointRelative: runtimeContract.entrypointRelative,
          inventoryDigest: runtimeContract.inventoryDigest,
          nodeVersion: '24.19.0',
          platform,
          arch,
        },
        stableLauncher: {
          path: launcher,
          digest: createHash('sha256').update(readFileSync(launcher)).digest('hex'),
          contractVersion: 1,
        },
      },
    }));
    await runIsolatedPackageUpgrade({
      ...scenario.input,
      isolationRoot: scenario.installationRoot,
      isolationToken: isolatedPackageUpgradeToken(scenario.installationRoot),
    });
    closeDatabase();
    pendingCleanup.delete(closeDatabase);
    let stable = readStableLauncherStoreFile(scenario.store.path);
    for (const transition of ['ADVANCE_PREPARED', 'ACTIVATE_TARGET', 'WRITE_TARGET_INTENT', 'HANDLE_TARGET_HARD_CRASH', 'SWITCH_TO_PREVIOUS'] as const) {
      stable = writeStableLauncherStoreFile(
        scenario.store.path,
        stable.launcherControl.storeRevision,
        applyStableLauncherTransition({
          control: stable.launcherControl,
          transition,
          nowMs: 50,
          ...(transition === 'WRITE_TARGET_INTENT' ? { attemptId: '00000000-0000-4000-8000-000000000011' } : {}),
        }),
        scenario.baton,
      );
    }
    const opaqueBefore = stable.coordinatorPayloadScj1;
    const previousFiles = walkArtifactFilesV1({
      root: scenario.previousPair.executableRoot,
      invalid,
      executablePaths: developmentExecutablePaths(),
    });
    const previousContract = developmentExecutableContract({ platform, arch, files: previousFiles });
    expect(previousContract.executableInventoryDigest).toBe(scenario.previousPair.executableInventoryDigest);
    expect(previousContract.buildIdentity).toBe(scenario.previousPair.buildIdentity);
    expect(previousFiles.find(({ path }) => path === scenario.previousPair.entrypointRelative)?.sha256).toBe(scenario.previousPair.entrypointDigest);
    scenario.baton.release();
    const result = spawnSync(runtimeNode, [launcher, '--installation-root', scenario.installationRoot], {
      cwd: scenario.installationRoot,
      env: { PATH: '', NODE_PATH: '', HOME: scenario.installationRoot },
      encoding: 'utf8',
      ...(process.platform === 'win32' ? { timeout: ROLLBACK_TEST_TIMEOUT_MS } : {}),
    });
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({
      pairId: scenario.previousPair.pairId,
      storeVersionIgnored: true,
    });
    const after = readStableLauncherStoreFile(scenario.store.path);
    expect(after.storeVersion).toBe(3);
    expect(after.coordinatorPayloadScj1).toBe(opaqueBefore);
    expect(after.launcherControl).toMatchObject({ launcherView: null, operationControl: { status: 'ROLLED_BACK' } });
  }, 30_000);
});
