import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { isolatedPackageUpgradeToken, runIsolatedPackageUpgrade } from '../test-support/isolated-package-upgrade-harness.js';
import { createPackageUpgradeScenario } from '../test-support/package-upgrade-scenario.js';
import { writeSapkgTestPackage } from '../test-support/sapkg-test-package.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { developmentExecutableContract } from './development-executable-contract.js';
import { PackageUpgradeFactsSchema, PackageUpgradeFactsV3Schema, PackageUpgradeFactsV4Schema } from './installation-lifecycle-contract.js';
import { attestStableCoreActivation } from './lifecycle-activation.js';
import { readLifecycleOperationEntry, readLifecycleOperationFacts } from './lifecycle-operation-artifact.js';
import { readStableLauncherStoreFile, writeStableLauncherStoreFile } from './stable-launcher-files.js';
import { applyStableLauncherTransition } from './stable-launcher-store.js';

const roots: string[] = [];
const scenarios: Array<ReturnType<typeof createPackageUpgradeScenario>> = [];
const additionalDatabases: Array<ReturnType<typeof openDatabase>> = [];
afterEach(() => {
  productionResourceCleanupPolicy.run('package upgrade fixture cleanup failed', [
    ...additionalDatabases.splice(0).map((database) => () => {
      if (database.isOpen) database.close();
    }),
    ...scenarios.splice(0).flatMap((scenario) => [
      () => {
        if (scenario.liveDatabase.isOpen) scenario.liveDatabase.close();
      },
      () => {
        if (scenario.baton.isHeld()) scenario.baton.release();
      },
    ]),
    ...roots.splice(0).map((root) => () => rmSync(root, { recursive: true, force: true })),
  ]);
});
class OwnedService implements CoreServiceController {
  readonly serviceKind = process.platform === 'win32' ? ('windows-task' as const) : ('macos-launch-agent' as const);
  readonly serviceId = 'com.sapilume.package-upgrade-test';
  readonly definitionPath: string;
  constructor(
    private readonly definition: string,
    root: string,
  ) {
    this.definitionPath = join(root, 'control', 'package-service');
  }
  renderDefinition(): string {
    return this.definition;
  }
  readInstalledDefinition(): string {
    return this.definition;
  }
  install(): Promise<void> {
    return Promise.resolve();
  }
  kickstart(): Promise<void> {
    return Promise.resolve();
  }
  unload(): Promise<void> {
    return Promise.resolve();
  }
  removeDefinition(): void {}
  uninstall(): Promise<void> {
    return Promise.resolve();
  }
  isLoaded(): Promise<boolean> {
    return Promise.resolve(true);
  }
  loadedPid(): Promise<number> {
    return Promise.resolve(process.pid);
  }
  ownsRuntime(): Promise<boolean> {
    return Promise.resolve(true);
  }
  uninstallRecoveryAction(): string {
    return 'test';
  }
}

describe('trusted package upgrade coordinator', () => {
  it('migrates the sole store to v3, authenticates SAPKG01, verifies SAPBK02 and hands PREPARED to the stable launcher', async () => {
    if ((process.platform !== 'darwin' && process.platform !== 'win32') || (process.arch !== 'arm64' && process.arch !== 'x64')) {
      throw new Error('test platform is outside the F contract');
    }
    const created = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-package-upgrade-'), roots);
    const scenario = createPackageUpgradeScenario(created);
    scenarios.push(scenario);
    const { installationRoot, store, baton, liveDatabase: database, previousPair: previous } = scenario;
    const controlRoot = join(installationRoot, 'control');
    const files = scenario.packageFiles;
    const descriptors = files.map(({ path, content, modeClass }) => ({
      path,
      bytes: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
      modeClass,
    }));
    const executableContract = developmentExecutableContract({
      platform: process.platform,
      arch: process.arch,
      files: descriptors,
    });
    const { packageRoot, builtPackage: built, input: upgradeInput } = scenario;
    const backupRoot = upgradeInput.backupRoot;
    const legacyStore = readFileSync(store.path);
    writeSapkgTestPackage({
      root: packageRoot,
      files,
      privateKey: built.privateKey,
      manifest: { ...built.manifest, connectorVersion: 15 },
    });
    await expect(
      runIsolatedPackageUpgrade({
        ...upgradeInput,
        isolationRoot: installationRoot,
        isolationToken: isolatedPackageUpgradeToken(installationRoot),
      }),
    ).rejects.toThrow('manifest contract failed');
    expect(readFileSync(store.path).equals(legacyStore)).toBe(true);
    expect(store.read()).toMatchObject({
      storeVersion: 2,
      launcherControl: {
        installationState: { mode: 'ACTIVE', activePair: previous },
        applicationBarrier: { mode: 'OPEN' },
        operationControl: null,
        launcherView: null,
      },
      coordinatorPayload: { currentOperation: null },
    });
    expect(readdirSync(join(installationRoot, 'generations', 'executable'))).toEqual([previous.executableGenerationId]);
    expect(readdirSync(join(installationRoot, 'generations', 'data'))).toEqual([previous.dataGenerationId]);
    writeSapkgTestPackage({ root: packageRoot, files, privateKey: built.privateKey, manifest: built.manifest });
    if (process.platform !== 'win32') {
      await expect(
        runIsolatedPackageUpgrade({
          ...upgradeInput,
          stableRuntimeNodePath: '/usr/bin/false',
          isolationRoot: installationRoot,
          isolationToken: isolatedPackageUpgradeToken(installationRoot),
        }),
      ).rejects.toThrow('candidate process failed');
      const rolledBack = store.readV3()!;
      expect(rolledBack.launcherControl).toMatchObject({
        applicationBarrier: { mode: 'OPEN', reason: 'PACKAGE_UPGRADE_ABORTED' },
        installationState: { mode: 'ACTIVE', activePair: { pairId: previous.pairId } },
        operationControl: null,
        launcherView: null,
      });
      expect(rolledBack.coordinatorPayload.currentOperation).toBeNull();
      expect(rolledBack.coordinatorPayload.terminalReceipts.at(-1)).toMatchObject({
        kind: 'PACKAGE_UPGRADE',
        outcome: 'FAILED',
        summaryCode: 'PACKAGE_UPGRADE_PRE_ACTIVATION_FAILED',
      });
      expect(readdirSync(join(installationRoot, 'generations', 'executable'))).toEqual([previous.executableGenerationId]);
      expect(readdirSync(join(installationRoot, 'generations', 'data'))).toEqual([previous.dataGenerationId]);
      expect(readdirSync(backupRoot)).toEqual([]);
      expect(readdirSync(join(controlRoot, 'operations'))).toEqual([]);
    }
    const prepared = await runIsolatedPackageUpgrade({
      ...upgradeInput,
      isolationRoot: installationRoot,
      isolationToken: isolatedPackageUpgradeToken(installationRoot),
    });
    database.close();

    const current = store.readV3();
    expect(current).not.toBeNull();
    expect(current).toMatchObject({
      storeVersion: 3,
      launcherControl: {
        applicationBarrier: { mode: 'CLOSED' },
        installationState: { mode: 'ACTIVE', activePair: { pairId: previous.pairId } },
        launcherView: {
          activationPhase: 'PREPARED',
          targetPair: { pairId: prepared.targetPair.pairId },
          previousPair: { pairId: previous.pairId },
        },
      },
      coordinatorPayload: {
        activePackageIdentity: null,
        packageHighwaters: [],
        trustHighwater: null,
        currentOperation: {
          operationId: prepared.operationId,
          kind: 'PACKAGE_UPGRADE',
          phasePayload: {
            phase: 'ACTIVATING',
            backupReceipt: { schema: 'SAPBK02_ROLLBACK_RECEIPT_V1' },
            candidateReceipts: {
              migrate: { phase: 'MIGRATE' },
              attest: { phase: 'ATTEST' },
            },
          },
        },
      },
    });
    expect(prepared.targetPair).toMatchObject({
      provenance: 'TEST_SIGNED_ISOLATED',
      buildIdentity: executableContract.buildIdentity,
      executableInventoryDigest: executableContract.executableInventoryDigest,
    });
    if (process.platform === 'win32') {
      const operation = current?.coordinatorPayload.currentOperation;
      if (operation?.kind !== 'PACKAGE_UPGRADE' || operation.phasePayload.operationArtifact === null) throw new Error('package artifact is absent');
      const artifact = {
        descriptor: operation.phasePayload.operationArtifact,
        operationId: operation.operationId,
        kind: operation.kind,
        operationsRoot: current!.coordinatorPayload.roots.operationsRoot,
      };
      const facts = PackageUpgradeFactsV4Schema.parse(readLifecycleOperationFacts(artifact));
      const targetInventory = readLifecycleOperationEntry({
        ...artifact,
        entryRef: facts.targetExecutableInventoryRef,
        contentSchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
      });
      expect(Buffer.from(targetInventory)).toEqual(Buffer.from(executableContract.inventoryBytes));
      expect(facts.targetExecutableInventoryRef.sha256).toBe(prepared.targetPair.executableInventoryDigest);
      expect(facts.previousExecutableInventoryRef.sha256).toBe(previous.executableInventoryDigest);
      expect(facts.migrationSourceArtifact).toBeNull();
      expect(PackageUpgradeFactsV3Schema.safeParse(facts).success).toBe(false);
      for (const changed of [
        { ...facts, targetExecutableInventoryRef: undefined },
        { ...facts, migrationSourceArtifact: undefined },
        { ...facts, schema: 'PACKAGE_UPGRADE_FACTS_V3' },
        { ...facts, extra: true },
        { ...facts, targetExecutableInventoryRef: { ...facts.targetExecutableInventoryRef, sha256: '0'.repeat(64) } },
        { ...facts, targetExecutableInventoryRef: { ...facts.targetExecutableInventoryRef, path: 'executable-inventory.scj1' } },
        { ...facts, targetExecutableInventoryRef: { ...facts.targetExecutableInventoryRef, contentSchema: 'SAPILUME_RUNTIME_INVENTORY_V1' } },
      ])
        expect(PackageUpgradeFactsSchema.safeParse(changed).success).toBe(false);
      const { targetExecutableInventoryRef: _target, migrationSourceArtifact: _source, ...legacy } = facts;
      expect(PackageUpgradeFactsV3Schema.safeParse({ ...legacy, schema: 'PACKAGE_UPGRADE_FACTS_V3' }).success).toBe(true);
    }
    let stable = readStableLauncherStoreFile(store.path);
    for (const transition of ['ADVANCE_PREPARED', 'ACTIVATE_TARGET'] as const) {
      stable = writeStableLauncherStoreFile(
        store.path,
        stable.launcherControl.storeRevision,
        applyStableLauncherTransition({
          control: stable.launcherControl,
          transition,
          nowMs: Date.now(),
        }),
        baton,
      );
    }
    const attemptId = randomUUID();
    stable = writeStableLauncherStoreFile(
      store.path,
      stable.launcherControl.storeRevision,
      applyStableLauncherTransition({
        control: stable.launcherControl,
        transition: 'WRITE_TARGET_INTENT',
        nowMs: Date.now(),
        attemptId,
      }),
      baton,
    );
    const service = new OwnedService('stable-package-service', installationRoot);
    const serviceDescriptor: CoreServiceDescriptor = {
      programArguments: [],
      environment: {},
      stdoutPath: '',
      stderrPath: '',
    };
    await attestStableCoreActivation({
      storePath: store.path,
      generationsRoot: join(installationRoot, 'generations'),
      backupRoot,
      baton,
      pair: prepared.targetPair,
      launchAttemptToken: attemptId,
      uiRoot: join(prepared.targetPair.executableRoot, prepared.targetPair.uiRootRelative),
      nowMs: Date.now(),
      service,
      serviceDescriptor,
    });
    const active = store.readV3()!;
    expect(active.launcherControl).toMatchObject({
      applicationBarrier: { mode: 'OPEN', reason: 'PACKAGE_ACTIVE' },
      installationState: { mode: 'ACTIVE', activePair: { pairId: prepared.targetPair.pairId } },
      launcherView: null,
      operationControl: null,
    });
    expect(active.coordinatorPayload).toMatchObject({
      activePackageIdentity: { packageDigest: prepared.packageIdentity.packageDigest },
      packageHighwaters: [{ buildSequence: 1 }],
      trustHighwater: { policyEpoch: 1 },
      currentOperation: null,
    });
    expect(active.coordinatorPayload.terminalReceipts.at(-1)).toMatchObject({
      kind: 'PACKAGE_UPGRADE',
      outcome: 'COMPLETED',
      summaryCode: 'PACKAGE_ACTIVE',
    });
    expect(() => lstatSync(previous.executableRoot)).toThrow();
    expect(() => lstatSync(previous.dataDir)).toThrow();

    const activeDatabase = openDatabase(join(prepared.targetPair.dataDir, 'sapilume.db'), 5_000);
    additionalDatabases.push(activeDatabase);
    const built2 = writeSapkgTestPackage({
      root: packageRoot,
      files,
      privateKey: built.privateKey,
      manifest: {
        platform: process.platform,
        arch: process.arch,
        buildIdentity: executableContract.buildIdentity,
        uiRootRelative: 'control-center',
        databaseSchema: built.manifest.databaseSchema,
        migrationPlan: built.manifest.migrationPlan,
        buildSequence: 2,
        policyEpoch: 1,
        packageId: 'package-2',
      },
    });
    const preparedRollback = await runIsolatedPackageUpgrade({
      ...upgradeInput,
      packagePath: built2.packagePath,
      exactPolicyBytes: built2.exactPolicyBytes,
      liveDatabase: activeDatabase,
      isolationRoot: installationRoot,
      isolationToken: isolatedPackageUpgradeToken(installationRoot),
    });
    activeDatabase.close();
    let rollbackStable = readStableLauncherStoreFile(store.path);
    for (const transition of ['ADVANCE_PREPARED', 'ACTIVATE_TARGET'] as const) {
      rollbackStable = writeStableLauncherStoreFile(
        store.path,
        rollbackStable.launcherControl.storeRevision,
        applyStableLauncherTransition({
          control: rollbackStable.launcherControl,
          transition,
          nowMs: Date.now(),
        }),
        baton,
      );
    }
    rollbackStable = writeStableLauncherStoreFile(
      store.path,
      rollbackStable.launcherControl.storeRevision,
      applyStableLauncherTransition({
        control: rollbackStable.launcherControl,
        transition: 'WRITE_TARGET_INTENT',
        nowMs: Date.now(),
        attemptId: randomUUID(),
      }),
      baton,
    );
    for (const transition of ['HANDLE_TARGET_HARD_CRASH', 'SWITCH_TO_PREVIOUS'] as const) {
      rollbackStable = writeStableLauncherStoreFile(
        store.path,
        rollbackStable.launcherControl.storeRevision,
        applyStableLauncherTransition({
          control: rollbackStable.launcherControl,
          transition,
          nowMs: Date.now(),
        }),
        baton,
      );
    }
    const previousAttemptId = randomUUID();
    rollbackStable = writeStableLauncherStoreFile(
      store.path,
      rollbackStable.launcherControl.storeRevision,
      applyStableLauncherTransition({
        control: rollbackStable.launcherControl,
        transition: 'WRITE_PREVIOUS_INTENT',
        nowMs: Date.now(),
        attemptId: previousAttemptId,
      }),
      baton,
    );
    await attestStableCoreActivation({
      storePath: store.path,
      generationsRoot: join(installationRoot, 'generations'),
      backupRoot,
      baton,
      pair: prepared.targetPair,
      launchAttemptToken: previousAttemptId,
      uiRoot: join(prepared.targetPair.executableRoot, prepared.targetPair.uiRootRelative),
      nowMs: Date.now(),
      service,
      serviceDescriptor,
    });
    const rolledBackTarget = store.readV3()!;
    expect(rolledBackTarget.launcherControl).toMatchObject({
      applicationBarrier: { mode: 'OPEN', reason: 'PACKAGE_UPGRADE_ROLLED_BACK' },
      installationState: { mode: 'ACTIVE', activePair: { pairId: prepared.targetPair.pairId } },
      launcherView: null,
      operationControl: null,
    });
    expect(rolledBackTarget.coordinatorPayload.activePackageIdentity?.buildSequence).toBe(1);
    expect(rolledBackTarget.coordinatorPayload.packageHighwaters).toMatchObject([{ buildSequence: 1 }]);
    expect(rolledBackTarget.coordinatorPayload.terminalReceipts.at(-1)).toMatchObject({
      kind: 'PACKAGE_UPGRADE',
      outcome: 'ROLLED_BACK',
      summaryCode: 'PACKAGE_UPGRADE_TARGET_CRASH_ROLLBACK',
    });
    expect(() => lstatSync(preparedRollback.targetPair.executableRoot)).toThrow();
    expect(() => lstatSync(preparedRollback.targetPair.dataDir)).toThrow();
    const rejectedDowngrade = writeSapkgTestPackage({
      root: packageRoot,
      files,
      privateKey: built.privateKey,
      manifest: {
        platform: process.platform,
        arch: process.arch,
        buildIdentity: executableContract.buildIdentity,
        uiRootRelative: 'control-center',
        buildSequence: 0,
        policyEpoch: 1,
        packageId: 'package-0',
      },
    });
    const revisionBeforeDowngrade = store.readV3()!.launcherControl.storeRevision;
    await expect(
      runIsolatedPackageUpgrade({
        ...upgradeInput,
        packagePath: rejectedDowngrade.packagePath,
        exactPolicyBytes: rejectedDowngrade.exactPolicyBytes,
        isolationRoot: installationRoot,
        isolationToken: isolatedPackageUpgradeToken(installationRoot),
      }),
    ).rejects.toThrow('below channel highwater');
    expect(store.readV3()).toMatchObject({
      launcherControl: {
        storeRevision: revisionBeforeDowngrade,
        installationState: { mode: 'ACTIVE', activePair: { pairId: prepared.targetPair.pairId } },
      },
      coordinatorPayload: { currentOperation: null, packageHighwaters: [{ buildSequence: 1 }] },
    });
    baton.release();
  }, 30_000);
});
