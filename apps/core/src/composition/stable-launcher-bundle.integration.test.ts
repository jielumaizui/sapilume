import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';
import { rootIdentityV1 } from './fs-target-discipline.js';
import type { ActivePair, InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { installationLifecycleStoreCodec } from './installation-lifecycle-store.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { stableRuntimeContract, stableRuntimeExecutablePaths } from './stable-runtime-contract.js';

const host = {
  platform: process.platform === 'win32' ? ('win32' as const) : ('darwin' as const),
  arch:
    process.arch === 'x64'
      ? ('x64' as const)
      : process.arch === 'arm64'
        ? ('arm64' as const)
        : (() => {
            throw new Error('stable launcher test host architecture is unsupported');
          })(),
};
const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'fixture directory cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 5 : 0, retryDelay: 100 })),
  );
});

describe('bundled stable launcher', () => {
  const invalid = (detail: string): Error => new Error(detail);

  function writeCoreEntry(pair: ActivePair, marker: string, failure?: string): ActivePair {
    mkdirSync(join(pair.executableRoot, 'core'), { recursive: true, mode: 0o700 });
    mkdirSync(join(pair.executableRoot, 'control-center'), { recursive: true, mode: 0o700 });
    mkdirSync(join(pair.executableRoot, 'build', 'Release'), { recursive: true, mode: 0o700 });
    mkdirSync(pair.dataDir, { recursive: true, mode: 0o700 });
    const nativeAddon = join(pair.executableRoot, 'build', 'Release', 'secure_files.node');
    copyFileSync(resolve('../../packages/agent-connector-bridge/build/Release/secure_files.node'), nativeAddon);
    chmodSync(nativeAddon, 0o600);
    writeFileSync(
      join(pair.executableRoot, pair.entrypointRelative),
      `
      import { writeFileSync } from 'node:fs';
      export async function startStableCore(context, baton) {
        if (!baton.isHeld()) throw new Error('BATON_NOT_HELD');
        writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pairId: context.pair.pairId, attempt: context.launchAttemptToken }));
        ${failure === undefined ? '' : `throw new Error(${JSON.stringify(failure)});`}
      }
    `,
      { mode: 0o700 },
    );
    chmodSync(join(pair.executableRoot, pair.entrypointRelative), 0o700);
    writeFileSync(join(pair.executableRoot, 'control-center', 'index.html'), '<div id="root"></div>', { mode: 0o600 });
    const files = walkArtifactFilesV1({
      root: pair.executableRoot,
      invalid,
      executablePaths: developmentExecutablePaths(),
    });
    const contract = developmentExecutableContract({ platform: host.platform, arch: host.arch, files });
    return {
      ...pair,
      executableRootIdentity: rootIdentityV1(pair.executableRoot, invalid, host.platform),
      dataDirIdentity: rootIdentityV1(pair.dataDir, invalid, host.platform),
      entrypointDigest: files.find(({ path }) => path === pair.entrypointRelative)!.sha256,
      buildIdentity: contract.buildIdentity,
      executableInventoryDigest: contract.executableInventoryDigest,
    };
  }

  function prepareStableAssets(
    payload: InstallationLifecyclePayload,
    installationRoot: string,
  ): {
    payload: InstallationLifecyclePayload;
    launcher: string;
    runtimeNode: string;
  } {
    const launcher = join(installationRoot, 'control', 'launcher', 'sapilume-stable-launcher.cjs');
    mkdirSync(join(installationRoot, 'control', 'launcher'), { recursive: true, mode: 0o700 });
    copyFileSync(resolve('dist/stable-launcher.cjs'), launcher);
    chmodSync(launcher, 0o600);
    const runtimeRoot = join(installationRoot, 'control', 'runtime', `node-${process.versions.node}-${host.platform}-${host.arch}`);
    const runtimeNode = join(runtimeRoot, host.platform === 'win32' ? 'node.exe' : 'bin/node');
    mkdirSync(host.platform === 'win32' ? runtimeRoot : join(runtimeRoot, 'bin'), { recursive: true, mode: 0o700 });
    copyFileSync(process.execPath, runtimeNode);
    chmodSync(runtimeNode, 0o700);
    writeFileSync(join(runtimeRoot, 'LICENSE'), 'Node.js test runtime license fixture', { mode: 0o600 });
    const files = walkArtifactFilesV1({
      root: runtimeRoot,
      invalid,
      executablePaths: stableRuntimeExecutablePaths(host.platform),
    });
    const contract = stableRuntimeContract({ nodeVersion: process.versions.node, platform: host.platform, arch: host.arch, files });
    const stableRuntime = {
      root: runtimeRoot,
      entrypointRelative: contract.entrypointRelative,
      inventoryDigest: contract.inventoryDigest,
      nodeVersion: process.versions.node,
      platform: host.platform,
      arch: host.arch,
    } as const;
    const stableLauncher = {
      path: launcher,
      digest: createHash('sha256').update(readFileSync(launcher)).digest('hex'),
      contractVersion: 1 as const,
    };
    return {
      payload: { ...payload, launcherControl: { ...payload.launcherControl, stableRuntime, stableLauncher } },
      launcher,
      runtimeNode,
    };
  }

  it('dry-reads the lifecycle store from an empty cwd and module search path', () => {
    const installationRoot = realpathSync.native(createInstallationFixtureRoot(join(tmpdir(), 'sapilume-stable-launcher-'), roots));
    const emptyCwd = mkdtempSync(join(tmpdir(), 'sapilume-stable-launcher-cwd-'));
    roots.push(emptyCwd);
    mkdirSync(join(installationRoot, 'control'), { recursive: true });
    writeFileSync(
      join(installationRoot, 'control', 'installation-lifecycle.json'),
      installationLifecycleStoreCodec.encode(lifecyclePayloadFixture(installationRoot, 'ACTIVE', host)),
      { mode: 0o600 },
    );
    const launcher = resolve('dist/stable-launcher.cjs');
    expect(statSync(launcher).size).toBeLessThanOrEqual(192 * 1024);
    expect(readFileSync(launcher, 'utf8')).not.toContain('node_modules');

    const result = spawnSync(process.execPath, [launcher, '--dry-read', '--installation-root', installationRoot], {
      cwd: emptyCwd,
      env: { PATH: '', NODE_PATH: '', HOME: emptyCwd },
      encoding: 'utf8',
      ...(process.platform === 'win32' ? { timeout: 5_000 } : {}),
    });
    expect({ status: result.status, stderr: result.stderr, stdout: result.stdout }).toEqual({
      status: 0,
      stderr: '',
      stdout: '{"action":"START_ACTIVE"}\n',
    });
  });

  it('holds the lifecycle baton while importing the active Core and releases it on exit', () => {
    const installationRoot = realpathSync.native(createInstallationFixtureRoot(join(tmpdir(), 'sapilume-stable-launcher-run-'), roots));
    let payload = lifecyclePayloadFixture(installationRoot, 'ACTIVE', host);
    if (payload.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture is not active');
    const marker = join(installationRoot, 'started.json');
    const activePair = writeCoreEntry(payload.launcherControl.installationState.activePair, marker);
    payload = {
      ...payload,
      launcherControl: {
        ...payload.launcherControl,
        installationState: { mode: 'ACTIVE', activePair, retainedDataGeneration: null },
      },
    };
    const stableAssets = prepareStableAssets(payload, installationRoot);
    payload = stableAssets.payload;
    const { launcher, runtimeNode } = stableAssets;
    mkdirSync(join(installationRoot, 'control'), { recursive: true });
    writeFileSync(join(installationRoot, 'control', 'installation-lifecycle.json'), installationLifecycleStoreCodec.encode(payload), { mode: 0o600 });

    const result = spawnSync(runtimeNode, [launcher, '--installation-root', installationRoot], {
      cwd: installationRoot,
      env: { PATH: '', NODE_PATH: '', HOME: installationRoot },
      encoding: 'utf8',
      ...(process.platform === 'win32' ? { timeout: 5_000 } : {}),
    });
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ pairId: activePair.pairId, attempt: null });
    expect(existsSync(join(installationRoot, 'control', 'installation-lifecycle.lock'))).toBe(false);
  });

  it('releases the lifecycle baton when the actual imported Core fails', () => {
    const installationRoot = realpathSync.native(createInstallationFixtureRoot(join(tmpdir(), 'sapilume-stable-launcher-failure-'), roots));
    let payload = lifecyclePayloadFixture(installationRoot, 'ACTIVE', host);
    if (payload.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture is not active');
    const marker = join(installationRoot, 'started.json');
    const pair = writeCoreEntry(payload.launcherControl.installationState.activePair, marker, 'STABLE_CORE_FIXTURE_FAILURE');
    payload = {
      ...payload,
      launcherControl: { ...payload.launcherControl, installationState: { mode: 'ACTIVE', activePair: pair, retainedDataGeneration: null } },
    };
    const stable = prepareStableAssets(payload, installationRoot);
    mkdirSync(join(installationRoot, 'control'), { recursive: true });
    writeFileSync(join(installationRoot, 'control', 'installation-lifecycle.json'), installationLifecycleStoreCodec.encode(stable.payload), { mode: 0o600 });
    const result = spawnSync(stable.runtimeNode, [stable.launcher, '--installation-root', installationRoot], {
      cwd: installationRoot,
      env: { PATH: '', NODE_PATH: '', HOME: installationRoot },
      encoding: 'utf8',
      timeout: 5_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('STABLE_CORE_FIXTURE_FAILURE\n');
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ pairId: pair.pairId, attempt: null });
    expect(existsSync(join(installationRoot, 'control', 'installation-lifecycle.lock'))).toBe(false);
    const baton = acquireInstallationLifecycleLock(join(installationRoot, 'control'), 'INSTALLER', nativeLockDurability);
    try {
      expect(baton.isHeld()).toBe(true);
    } finally {
      baton.release();
    }
  });

  it('persists target intent once, then rolls back to the previous pair after an unacknowledged exit', () => {
    const installationRoot = realpathSync.native(createInstallationFixtureRoot(join(tmpdir(), 'sapilume-stable-launcher-rollback-'), roots));
    let payload = lifecyclePayloadFixture(installationRoot, 'ACTIVE', host);
    if (payload.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture is not active');
    let previousPair = payload.launcherControl.installationState.activePair;
    const executableGenerationId = randomUUID();
    const dataGenerationId = randomUUID();
    let targetPair: ActivePair = {
      ...previousPair,
      pairId: randomUUID(),
      executableGenerationId,
      dataGenerationId,
      executableRoot: join(installationRoot, 'generations', 'executable', executableGenerationId),
      dataDir: join(installationRoot, 'generations', 'data', dataGenerationId),
      activePairBindingId: 'target-binding',
    };
    const targetMarker = join(installationRoot, 'target-started.json');
    const previousMarker = join(installationRoot, 'previous-started.json');
    targetPair = writeCoreEntry(targetPair, targetMarker);
    previousPair = writeCoreEntry(previousPair, previousMarker);
    payload = {
      ...payload,
      launcherControl: {
        ...payload.launcherControl,
        installationState: { mode: 'ACTIVE', activePair: previousPair, retainedDataGeneration: null },
      },
    };
    const stableAssets = prepareStableAssets(payload, installationRoot);
    payload = stableAssets.payload;
    const { launcher, runtimeNode } = stableAssets;
    const operationId = randomUUID();
    const targetPairSha256 = createHash('sha256')
      .update(Buffer.from(canonicalJsonScj1(targetPair), 'utf8'))
      .digest('hex');
    const operationRoot = join(installationRoot, 'control', 'operations', operationId);
    const rootIdentity = previousPair.executableRootIdentity;
    const prepared = {
      ...payload,
      launcherControl: {
        ...payload.launcherControl,
        applicationBarrier: { ...payload.launcherControl.applicationBarrier, mode: 'CLOSED' as const },
        operationControl: { operationId, kindToken: 'INSTALL', status: 'RUNNING' as const, updatedAtMs: 1 },
        launcherView: {
          targetPair,
          previousPair,
          activationPhase: 'PREPARED' as const,
          operationId,
          baseActivePairRevision: 0,
          launchAttempt: null,
        },
      },
      coordinatorPayload: {
        ...payload.coordinatorPayload,
        currentOperation: {
          operationId,
          kind: 'INSTALL' as const,
          phasePayload: {
            schema: 'INSTALL_PHASE_V1' as const,
            phase: 'QUARANTINE_READY' as const,
            installMode: 'FRESH' as const,
            baseStoreRevision: 0,
            operationArtifact: {
              root: operationRoot,
              rootIdentity,
              manifestPath: join(operationRoot, 'manifest.scj1'),
              manifestBytes: 1,
              manifestSha256: 'f'.repeat(64),
            },
            sourceStateRef: null,
            targetPairRef: { pairId: targetPair.pairId, pairSha256: targetPairSha256 },
            serviceDefinitionDigest: '1'.repeat(64),
            activationReceipt: null,
            plannedIdentities: {
              pairId: targetPair.pairId,
              executableGenerationId: targetPair.executableGenerationId,
              dataGenerationId: targetPair.dataGenerationId,
              activePairBindingId: targetPair.activePairBindingId,
            },
          },
        },
      },
    };
    mkdirSync(join(installationRoot, 'control'), { recursive: true });
    const storePath = join(installationRoot, 'control', 'installation-lifecycle.json');
    writeFileSync(storePath, installationLifecycleStoreCodec.encode(prepared), { mode: 0o600 });
    const environment = { PATH: '', NODE_PATH: '', HOME: installationRoot };

    const targetRun = spawnSync(runtimeNode, [launcher, '--installation-root', installationRoot], {
      cwd: installationRoot,
      env: environment,
      encoding: 'utf8',
      ...(process.platform === 'win32' ? { timeout: 5_000 } : {}),
    });
    expect({ status: targetRun.status, stderr: targetRun.stderr }).toEqual({ status: 0, stderr: '' });
    const targetReceipt = JSON.parse(readFileSync(targetMarker, 'utf8')) as { pairId: string; attempt: string | null };
    expect(targetReceipt).toEqual({ pairId: targetPair.pairId, attempt: expect.stringMatching(/^[0-9a-f-]{36}$/u) });

    const rollbackRun = spawnSync(runtimeNode, [launcher, '--installation-root', installationRoot], {
      cwd: installationRoot,
      env: environment,
      encoding: 'utf8',
      ...(process.platform === 'win32' ? { timeout: 5_000 } : {}),
    });
    expect({ status: rollbackRun.status, stderr: rollbackRun.stderr }).toEqual({ status: 0, stderr: '' });
    const previousReceipt = JSON.parse(readFileSync(previousMarker, 'utf8')) as {
      pairId: string;
      attempt: string | null;
    };
    expect(previousReceipt).toEqual({
      pairId: previousPair.pairId,
      attempt: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    });
    const final = installationLifecycleStoreCodec.decode(readFileSync(storePath, 'utf8'));
    expect(final.launcherControl).toMatchObject({
      storeRevision: 6,
      activePairRevision: 2,
      installationState: { mode: 'ACTIVE', activePair: { pairId: previousPair.pairId } },
      launcherView: { activationPhase: 'ROLLING_BACK', launchAttempt: { phase: 'ROLLBACK_PREVIOUS' } },
    });
  });
});
