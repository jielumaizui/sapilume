import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { CompletingLifecycleService, drainLifecycleServiceAttestations, TestLifecycleEffectOwner } from '../test-support/lifecycle-native-fixtures.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { DevelopmentFreshInstallMaterializer } from './development-fresh-install-materializer.js';
import { materializeExternalAssets, removeExternalAssets } from './external-asset-inventory.js';
import { resolveInstallLayout } from './install-layout.js';
import { InstallationLifecycleCoordinator } from './installation-lifecycle-coordinator.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleRepairEngine } from './installation-lifecycle-repair.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import type { LifecycleExternalEffect } from './lifecycle-external-effects.js';
import { LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { corePackageDir, defaultMigrationsDir, repoRootDir } from './paths.js';
import { ProductionInstallationLifecycle } from './production-installation-lifecycle.js';

const roots: string[] = [];
// These are filesystem integration proofs: each test publishes and attests the
// complete executable generation, Node runtime, data generation and launcher.
// Lifecycle performance remains owned by the separate frozen performance gate.
const FILESYSTEM_INTEGRATION_TIMEOUT_MS = 15_000;

afterEach(async () => {
  const failures: unknown[] = [];
  try {
    await drainLifecycleServiceAttestations();
  } catch (error) {
    failures.push(error);
  }
  try {
    productionResourceCleanupPolicy.run(
      'fixture directory cleanup failed',
      roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
    );
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'lifecycle attestation and directory cleanup failed');
});

function testRuntimeRoot(): string {
  const runtime = mkdtempSync(join(tmpdir(), 'sapilume-lifecycle-test-runtime-'));
  roots.push(runtime);
  const isWindows = process.platform === 'win32';
  const bin = join(runtime, 'bin');
  if (!isWindows) mkdirSync(bin, { recursive: true, mode: 0o700 });
  const node = isWindows ? join(runtime, 'node.exe') : join(bin, 'node');
  copyFileSync(
    join(repoRootDir, '.sapilume-toolchains', `node-v24.19.0-pnpm-10.30.3-${process.platform}-${process.arch}`, 'runtime', isWindows ? 'node.exe' : 'bin/node'),
    node,
  );
  const license = join(runtime, 'LICENSE');
  writeFileSync(license, 'synthetic runtime license fixture', { mode: 0o600 });
  if (!isWindows) chmodSync(bin, 0o700);
  chmodSync(node, 0o700);
  chmodSync(license, 0o600);
  return runtime;
}

class ArmedRepairEffectOwner extends TestLifecycleEffectOwner {
  private failNextApply = false;
  arm(): void {
    this.failNextApply = true;
  }
  override apply(expected: LifecycleExternalEffect): Promise<void> {
    if (this.failNextApply) {
      this.failNextApply = false;
      return Promise.reject(new Error('simulated repair effect crash'));
    }
    return super.apply(expected);
  }
}

class ArmedRepairService extends CompletingLifecycleService {
  private failNextInstall = false;
  arm(): void {
    this.failNextInstall = true;
  }
  override async install(descriptor: CoreServiceDescriptor): Promise<void> {
    await super.install(descriptor);
    if (this.failNextInstall) {
      this.failNextInstall = false;
      throw new Error('simulated repair service crash');
    }
  }
}

class DriftableCredentialStore extends InMemorySecureCredentialStore {
  readonly accessRepairs: string[] = [];
  private readonly drifted = new Set<string>();

  markAccessDrift(service: string, account: string): void {
    this.drifted.add(`${service}\u0000${account}`);
  }

  override async inspect(service: string, account: string) {
    const observed = await super.inspect(service, account);
    return observed.presence === 'PRESENT' && this.drifted.has(`${service}\u0000${account}`)
      ? ({ presence: 'PRESENT', accessPolicy: 'DRIFTED' } as const)
      : observed;
  }

  override async repairAccess(service: string, account: string): Promise<void> {
    const key = `${service}\u0000${account}`;
    if (!this.drifted.delete(key)) throw new Error('credential access was not drifted');
    this.accessRepairs.push(key);
  }
}

function productionRepairSurface(store: InstallationLifecycleStore, coordinator: InstallationLifecycleCoordinator): ProductionInstallationLifecycle {
  const lifecycle = Object.create(ProductionInstallationLifecycle.prototype) as ProductionInstallationLifecycle;
  Reflect.set(lifecycle, 'store', store);
  Reflect.set(lifecycle, 'coordinator', () => coordinator);
  return lifecycle;
}

describe('installation lifecycle repair', () => {
  it('freezes one repair artifact, restores missing effects/credentials, narrows drifted access, and preserves the exact pair', {
    timeout: FILESYSTEM_INTEGRATION_TIMEOUT_MS,
  }, async () => {
    const root = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-lifecycle-repair-'), roots);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
    const credentials = new DriftableCredentialStore();
    const effectOwner = new TestLifecycleEffectOwner();
    const externalEffects = new LifecycleExternalEffectRegistry([effectOwner]);
    const materializer = new DevelopmentFreshInstallMaterializer(layout, {
      executableRoot: join(corePackageDir, 'dist', 'development-executable'),
      runtimeRoot: testRuntimeRoot(),
      stableLauncherPath: join(corePackageDir, 'dist', 'stable-launcher.cjs'),
      nodeVersion: '24.19.0',
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      arch: process.arch === 'x64' ? 'x64' : 'arm64',
      migrationsDir: defaultMigrationsDir,
    });
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials,
      materializer,
      externalEffects,
      controlCenterPort: 43119,
      terminalTimeoutMs: 2_000,
      terminalPollIntervalMs: 1,
      verifyHealthy: async () => {
        expect(await service.isLoaded()).toBe(true);
      },
    });
    await coordinator.install();
    const before = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    if (before.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('test install did not activate');
    const pairId = before.launcherControl.installationState.activePair.pairId; // A lone device-id drift is a macOS-only scenario: Darwin can reassign
    // st_dev across reboots while the inode persists, which is why the root
    // identity owner tolerates it there. On Windows the persisted identity
    // deliberately keeps the full device+inode comparison, so this drift has
    // no faithful construction and repair must instead fail closed on it.
    const driftedDevice =
      process.platform === 'win32' ? null : before.launcherControl.installationState.activePair.executableRootIdentity.deviceIdDecimal === '1' ? '2' : '1';
    const store = new InstallationLifecycleStore(layout.lifecycleStorePath);
    const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      store.compareAndSwap(before.launcherControl.storeRevision, baton, (value) => {
        if (value.launcherControl.installationState.mode !== 'ACTIVE' || value.coordinatorPayload.externalAssets === null) {
          throw new Error('test installation is not active');
        }
        return {
          ...value,
          launcherControl: {
            ...value.launcherControl,
            storeRevision: value.launcherControl.storeRevision + 1,
            installationState: {
              ...value.launcherControl.installationState,
              activePair: {
                ...value.launcherControl.installationState.activePair,
                executableRootIdentity: {
                  ...value.launcherControl.installationState.activePair.executableRootIdentity,
                  ...(driftedDevice === null ? {} : { deviceIdDecimal: driftedDevice }),
                },
                dataDirIdentity: {
                  ...value.launcherControl.installationState.activePair.dataDirIdentity,
                  ...(driftedDevice === null ? {} : { deviceIdDecimal: driftedDevice }),
                },
              },
            },
          },
          coordinatorPayload: {
            ...value.coordinatorPayload,
            externalAssets: {
              ...value.coordinatorPayload.externalAssets,
              rootIdentity: {
                ...value.coordinatorPayload.externalAssets.rootIdentity,
                ...(driftedDevice === null ? {} : { deviceIdDecimal: driftedDevice }),
              },
            },
          },
        };
      });
    } finally {
      baton.release();
    }
    const missingCredential = before.coordinatorPayload.credentialRefs[0]!;
    const driftedCredential = before.coordinatorPayload.credentialRefs[1]!;
    await credentials.delete(missingCredential.service, missingCredential.account);
    credentials.markAccessDrift(driftedCredential.service, driftedCredential.account);
    effectOwner.clear();

    await coordinator.repair();

    const after = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(after.coordinatorPayload.currentOperation).toBeNull();
    expect(after.launcherControl.applicationBarrier.mode).toBe('OPEN');
    expect(after.coordinatorPayload.terminalReceipts.at(-1)?.kind).toBe('REPAIR');
    expect(after.launcherControl.installationState.mode).toBe('ACTIVE');
    if (after.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('repair changed installation mode');
    expect(after.launcherControl.installationState.activePair.pairId).toBe(pairId);
    if (driftedDevice !== null) {
      expect(after.launcherControl.installationState.activePair.executableRootIdentity.deviceIdDecimal).not.toBe(driftedDevice);
      expect(after.launcherControl.installationState.activePair.dataDirIdentity.deviceIdDecimal).not.toBe(driftedDevice);
      expect(after.coordinatorPayload.externalAssets?.rootIdentity.deviceIdDecimal).not.toBe(driftedDevice);
    }
    expect(await credentials.read(missingCredential.service, missingCredential.account)).not.toBeNull();
    await expect(credentials.inspect(driftedCredential.service, driftedCredential.account)).resolves.toEqual({
      presence: 'PRESENT',
      accessPolicy: 'CURRENT',
    });
    expect(credentials.accessRepairs).toEqual([`${driftedCredential.service}\u0000${driftedCredential.account}`]);
    expect(
      await externalEffects.query(after.coordinatorPayload.externalEffects, {
        installationId: after.launcherControl.installationId,
      }),
    ).toBe(true);
  });

  it.skipIf(process.platform !== 'win32')(
    'fails closed on a persisted Windows root device identity drift',
    {
      timeout: FILESYSTEM_INTEGRATION_TIMEOUT_MS,
    },
    async () => {
      // The darwin sibling tolerates a lone st_dev drift (APFS reassigns it
      // across reboots); Windows keeps the full device+inode comparison, so the
      // same drift must refuse the repair instead of healing it.
      const root = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-lifecycle-repair-drift-'), roots);
      const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
      const service = new CompletingLifecycleService(root, layout.lifecycleStorePath);
      const credentials = new InMemorySecureCredentialStore();
      const materializer = new DevelopmentFreshInstallMaterializer(layout, {
        executableRoot: join(corePackageDir, 'dist', 'development-executable'),
        runtimeRoot: testRuntimeRoot(),
        stableLauncherPath: join(corePackageDir, 'dist', 'stable-launcher.cjs'),
        nodeVersion: '24.19.0',
        platform: 'win32',
        arch: 'x64',
        migrationsDir: defaultMigrationsDir,
      });
      const coordinator = new InstallationLifecycleCoordinator(layout, {
        launcher: service,
        credentials,
        materializer,
        externalEffects: new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]),
        controlCenterPort: 43119,
        terminalTimeoutMs: 2_000,
        terminalPollIntervalMs: 1,
        verifyHealthy: async () => {
          expect(await service.isLoaded()).toBe(true);
        },
      });
      await coordinator.install();
      const before = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
      if (before.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('test install did not activate');
      const store = new InstallationLifecycleStore(layout.lifecycleStorePath);
      const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'INSTALLER', nativeLockDurability);
      try {
        store.compareAndSwap(before.launcherControl.storeRevision, baton, (value) => {
          if (value.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('test installation is not active');
          const pair = value.launcherControl.installationState.activePair;
          const drifted = pair.executableRootIdentity.deviceIdDecimal === '1' ? '2' : '1';
          return {
            ...value,
            launcherControl: {
              ...value.launcherControl,
              storeRevision: value.launcherControl.storeRevision + 1,
              installationState: {
                ...value.launcherControl.installationState,
                activePair: {
                  ...pair,
                  executableRootIdentity: { ...pair.executableRootIdentity, deviceIdDecimal: drifted },
                },
              },
            },
          };
        });
      } finally {
        baton.release();
      }
      await expect(coordinator.repair()).rejects.toThrow(/root identity/u);
    },
  );

  it('resumes the same repair artifact after effect and service crash boundaries', { timeout: FILESYSTEM_INTEGRATION_TIMEOUT_MS }, async () => {
    const root = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-lifecycle-repair-crash-'), roots);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new ArmedRepairService(root, layout.lifecycleStorePath);
    const credentials = new InMemorySecureCredentialStore();
    const effectOwner = new ArmedRepairEffectOwner();
    const materializer = new DevelopmentFreshInstallMaterializer(layout, {
      executableRoot: join(corePackageDir, 'dist', 'development-executable'),
      runtimeRoot: testRuntimeRoot(),
      stableLauncherPath: join(corePackageDir, 'dist', 'stable-launcher.cjs'),
      nodeVersion: '24.19.0',
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      arch: process.arch === 'x64' ? 'x64' : 'arm64',
      migrationsDir: defaultMigrationsDir,
    });
    const coordinator = new InstallationLifecycleCoordinator(layout, {
      launcher: service,
      credentials,
      materializer,
      externalEffects: new LifecycleExternalEffectRegistry([effectOwner]),
      controlCenterPort: 43119,
      terminalTimeoutMs: 2_000,
      terminalPollIntervalMs: 1,
      verifyHealthy: async () => {
        expect(await service.isLoaded()).toBe(true);
      },
    });
    await coordinator.install();
    effectOwner.clear();
    effectOwner.arm();
    await expect(coordinator.repair()).rejects.toThrow('simulated repair effect crash');
    const effectCrash = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(effectCrash.coordinatorPayload.currentOperation?.kind).toBe('REPAIR');
    if (effectCrash.coordinatorPayload.currentOperation?.kind !== 'REPAIR') throw new Error('test repair operation absent');
    expect(effectCrash.coordinatorPayload.currentOperation.phasePayload.phase).toBe('APPLYING');
    await productionRepairSurface(new InstallationLifecycleStore(layout.lifecycleStorePath), coordinator).repair();

    service.arm();
    await expect(coordinator.repair()).rejects.toThrow('simulated repair service crash');
    const serviceCrash = new InstallationLifecycleStore(layout.lifecycleStorePath).read()!;
    expect(serviceCrash.coordinatorPayload.currentOperation?.kind).toBe('REPAIR');
    if (serviceCrash.coordinatorPayload.currentOperation?.kind !== 'REPAIR') throw new Error('test repair operation absent');
    expect(serviceCrash.coordinatorPayload.currentOperation.phasePayload.phase).toBe('APPLYING');
    if (serviceCrash.coordinatorPayload.currentOperation.phasePayload.operationArtifact === null) throw new Error('test repair artifact absent');
    const store = new InstallationLifecycleStore(layout.lifecycleStorePath);
    const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      store.compareAndSwap(serviceCrash.launcherControl.storeRevision, baton, (value) => {
        const operation = value.coordinatorPayload.currentOperation;
        if (operation?.kind !== 'REPAIR') throw new Error('test repair operation changed');
        return {
          ...value,
          launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
          coordinatorPayload: {
            ...value.coordinatorPayload,
            currentOperation: { ...operation, phasePayload: { ...operation.phasePayload, phase: 'FINALIZING' as const } },
          },
        };
      });
    } finally {
      baton.release();
    }
    rmSync(join(serviceCrash.coordinatorPayload.currentOperation.phasePayload.operationArtifact.root, 'action-plan.scj1'));
    await productionRepairSurface(new InstallationLifecycleStore(layout.lifecycleStorePath), coordinator).repair();
    expect(new InstallationLifecycleStore(layout.lifecycleStorePath).read()!.coordinatorPayload.currentOperation).toBeNull();
  });
  it('refreshes authenticated old assets, commits their receipt before service restart, and resumes the same repair', {
    timeout: FILESYSTEM_INTEGRATION_TIMEOUT_MS,
  }, async () => {
    const root = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-lifecycle-refresh-'), roots);
    const layout = resolveInstallLayout({ HOME: join(root, 'home') }, root);
    const service = new ArmedRepairService(root, layout.lifecycleStorePath);
    const credentials = new InMemorySecureCredentialStore();
    const externalEffects = new LifecycleExternalEffectRegistry([new TestLifecycleEffectOwner()]);
    const materializer = new DevelopmentFreshInstallMaterializer(layout, {
      executableRoot: join(corePackageDir, 'dist', 'development-executable'),
      runtimeRoot: testRuntimeRoot(),
      stableLauncherPath: join(corePackageDir, 'dist', 'stable-launcher.cjs'),
      nodeVersion: '24.19.0',
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      arch: process.arch === 'x64' ? 'x64' : 'arm64',
      migrationsDir: defaultMigrationsDir,
    });
    const verifyHealthy = async () => {
      expect(await service.isLoaded()).toBe(true);
    };
    const dependencies = { launcher: service, credentials, materializer, externalEffects, verifyHealthy, controlCenterPort: 43119 };
    await new InstallationLifecycleCoordinator(layout, dependencies).install();
    const store = new InstallationLifecycleStore(layout.lifecycleStorePath);
    const installed = store.read()!;
    if (installed.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('test pair absent');
    const pair = installed.launcherControl.installationState.activePair;
    // A package swap intentionally retains old external assets. Construct its exact persisted receipt.
    const oldSource = join(root, 'old-assets');
    mkdirSync(oldSource, { mode: 0o700 });
    writeFileSync(join(oldSource, 'bridge.js'), 'earlier authenticated bridge', { mode: 0o600 });
    removeExternalAssets(installed.coordinatorPayload.externalAssets!, layout);
    const oldAssets = await materializeExternalAssets({ layout, sourceRoot: oldSource, platform: pair.platform });
    const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      store.compareAndSwap(installed.launcherControl.storeRevision, baton, (value) => ({
        ...value,
        launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
        coordinatorPayload: { ...value.coordinatorPayload, externalAssets: oldAssets },
      }));
    } finally {
      baton.release();
    }
    const beforeRejectedRepair = store.read()!;
    expect(await service.isLoaded()).toBe(true);
    await expect(new InstallationLifecycleRepairEngine(layout, dependencies).execute()).rejects.toThrow(/requires the active executable/u);
    expect(await service.isLoaded()).toBe(true);
    expect(store.read()).toEqual(beforeRejectedRepair);
    expect(readFileSync(join(layout.externalAssetsRoot, 'bridge.js'), 'utf8')).toBe('earlier authenticated bridge');
    const engine = new InstallationLifecycleRepairEngine(layout, {
      ...dependencies,
      executingEntrypoint: join(pair.executableRoot, pair.entrypointRelative),
    });
    service.arm();
    await expect(engine.execute()).rejects.toThrow('simulated repair service crash');
    const interrupted = store.read()!;
    const operation = interrupted.coordinatorPayload.currentOperation;
    if (operation?.kind !== 'REPAIR') throw new Error('repair operation absent');
    expect(operation.phasePayload.phase).toBe('VERIFYING');
    expect(interrupted.coordinatorPayload.externalAssets?.inventoryDigest).toBe(installed.coordinatorPayload.externalAssets?.inventoryDigest);
    expect(interrupted.launcherControl.installationState).toEqual(installed.launcherControl.installationState);
    expect(existsSync(join(layout.controlRoot, `agent-assets-${operation.operationId}-previous`))).toBe(true);
    expect(await service.isLoaded()).toBe(true);
    await expect(new InstallationLifecycleRepairEngine(layout, dependencies).execute()).rejects.toThrow(/resume requires the active executable/u);
    expect(await service.isLoaded()).toBe(true);
    expect(store.read()).toEqual(interrupted);
    await engine.execute();
    const completed = store.read()!;
    expect(completed.coordinatorPayload.currentOperation).toBeNull();
    expect(completed.coordinatorPayload.terminalReceipts.at(-1)?.operationId).toBe(operation.operationId);
    expect(completed.coordinatorPayload.externalEffects).toEqual(installed.coordinatorPayload.externalEffects);
    expect(existsSync(join(layout.controlRoot, `agent-assets-${operation.operationId}-previous`))).toBe(false);
  });
});
