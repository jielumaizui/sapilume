import { finishArtifactMaterializationScope } from './artifact-materialization-retirement.js';
import { randomBytes } from 'node:crypto';
import { lstatSync, opendirSync } from 'node:fs';
import { join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { type NativeDirectoryIdentity, secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { RetainedUninstallRepository } from '../adapters/sqlite/retained-uninstall-repository.js';
import type { InstallationCredentialStore } from '../platform/platform-adapter.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { openDatabase } from './database-platform-policy.js';
import { attestExternalAssets } from './external-asset-inventory.js';
import type { InstallLayout } from './install-layout.js';
import { stableCoreServiceDescriptor } from './install-layout.js';
import type { InstallationArtifactMaterializer } from './installation-artifact-materializer.js';
import { InstallationLifecycleBaselineEngine } from './installation-lifecycle-baseline.js';
import {
  type ActivePair,
  ActivePairSchema,
  type CurrentInstallationLifecyclePayload,
  type InstallationLifecyclePayload,
} from './installation-lifecycle-contract.js';
import { InstallationLifecycleDeleteData, type LifecycleDeleteDataPlan } from './installation-lifecycle-delete-data.js';
import { InstallationLifecycleInstallPreparation } from './installation-lifecycle-install-preparation.js';
import { InstallationLifecycleInstallRollback } from './installation-lifecycle-install-rollback.js';
import { acquireInstallationLifecycleLock, acquireInstallationRootArbitration } from './installation-lifecycle-lock.js';
import { InstallationLifecycleRepairEngine } from './installation-lifecycle-repair.js';
import { InstallationLifecycleRetainedUninstall } from './installation-lifecycle-retained-uninstall.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import type { InstallMaterializationParents, InstallOwnedPreparation } from './installation-owned-preparation-contract.js';
import { finalizeInstallActivation, waitForLifecycleActivation } from './lifecycle-activation.js';
import { scj1Bytes, sha256Bytes } from './lifecycle-artifact-entry.js';
import type { LifecycleExternalEffectContext, LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import { decodeInstallExternalEffectApplyPlan, publishInstallOperationArtifact } from './lifecycle-install-artifact.js';
import { readLifecycleActionPlan, readLifecycleOperationFacts } from './lifecycle-operation-artifact.js';
import { nativeLockDurability } from './native-lock-durability.js';

export type { InstallationArtifactMaterializer } from './installation-artifact-materializer.js';

const invalid = (detail: string): Error => new Error(`INSTALLATION_LIFECYCLE_COORDINATOR_INVALID: ${detail}`);
const digest = sha256Bytes;
const scj1 = (value: unknown): Buffer => scj1Bytes(value, invalid);

function assertFreshInstallationRoot(path: string): void {
  try {
    const metadata = lstatSync(path);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw invalid('fresh installation root is not a direct directory');
    const directory = opendirSync(path, { bufferSize: 2 });
    try {
      const first = directory.readSync();
      if (first !== null && (first.name !== 'control' || !first.isDirectory() || directory.readSync() !== null)) {
        throw invalid('fresh installation root is not empty or contains foreign entries');
      }
    } finally {
      directory.closeSync();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

function assertDirectoryIdentity(expected: NativeDirectoryIdentity, ownerOnly: boolean): void {
  const current = secureNativeFiles.describeDirectory(expected.path, ownerOnly);
  if (current.dev !== expected.dev || current.ino !== expected.ino) throw invalid('fresh installation root or control identity changed');
}

/** E's full-store owner. The stable launcher remains a narrow opaque-payload consumer. */
export class InstallationLifecycleCoordinator {
  private readonly store: InstallationLifecycleStore;

  constructor(
    private readonly layout: InstallLayout,
    private readonly dependencies: {
      readonly launcher: CoreServiceController;
      readonly credentials: InstallationCredentialStore;
      readonly materializer: InstallationArtifactMaterializer;
      readonly externalEffects: LifecycleExternalEffectRegistry;
      readonly legacyExternalEffects?: LifecycleExternalEffectRegistry | undefined;
      readonly migrationsDir?: string | undefined;
      readonly controlCenterPort: number;
      readonly terminalTimeoutMs?: number | undefined;
      readonly terminalPollIntervalMs?: number | undefined;
      readonly verifyHealthy?: (() => Promise<void>) | undefined;
    },
  ) {
    this.store = new InstallationLifecycleStore(layout.lifecycleStorePath);
  }

  async adoptLegacy(): Promise<void> {
    const { launcher, credentials, materializer, externalEffects, legacyExternalEffects, migrationsDir, terminalTimeoutMs, terminalPollIntervalMs } =
      this.dependencies;
    if (legacyExternalEffects === undefined || migrationsDir === undefined) throw invalid('baseline adoption dependencies are absent');
    await new InstallationLifecycleBaselineEngine(this.layout, {
      launcher,
      credentials,
      materializer,
      legacyExternalEffects,
      migrationsDir,
      managedExternalEffects: externalEffects,
      timeoutMs: terminalTimeoutMs,
      pollMs: terminalPollIntervalMs,
    }).execute();
  }

  async repair(): Promise<void> {
    await new InstallationLifecycleRepairEngine(this.layout, {
      launcher: this.dependencies.launcher,
      credentials: this.dependencies.credentials,
      externalEffects: this.dependencies.externalEffects,
      verifyHealthy:
        this.dependencies.verifyHealthy ??
        (async () => {
          if (!(await this.dependencies.launcher.isLoaded())) throw invalid('Core service is not loaded after repair');
        }),
      stopTimeoutMs: this.dependencies.terminalTimeoutMs,
      pollIntervalMs: this.dependencies.terminalPollIntervalMs,
    }).execute();
  }

  async rollbackInterruptedInstall(): Promise<void> {
    await new InstallationLifecycleInstallRollback(this.layout, {
      launcher: this.dependencies.launcher,
      credentials: this.dependencies.credentials,
      externalEffects: this.dependencies.externalEffects,
    }).execute();
  }

  private effectContext(payload: CurrentInstallationLifecyclePayload, targetPair: ActivePair): LifecycleExternalEffectContext {
    const operation = payload.coordinatorPayload.currentOperation;
    if (operation?.kind !== 'INSTALL') throw invalid('external effect mutation requires an INSTALL operation');
    if (operation.phasePayload.targetPairRef?.pairId !== targetPair.pairId || operation.phasePayload.targetPairRef.pairSha256 !== digest(scj1(targetPair))) {
      throw invalid('external effect mutation requires the frozen operation target pair');
    }
    return { installationId: payload.launcherControl.installationId };
  }

  private acquireFreshLock() {
    const gate = acquireInstallationRootArbitration(this.layout.installationRoot, 'INSTALLER', nativeLockDurability);
    let baton: ReturnType<typeof acquireInstallationLifecycleLock> | null = null;
    try {
      assertFreshInstallationRoot(this.layout.installationRoot);
      secureNativeFiles.ensureDirectory(this.layout.installationRoot);
      const rootIdentity = secureNativeFiles.describeDirectory(this.layout.installationRoot, false);
      assertFreshInstallationRoot(rootIdentity.path);
      let controlIdentity: NativeDirectoryIdentity;
      try {
        // Existing administrative control is validated, never resealed or replaced.
        controlIdentity = secureNativeFiles.describeDirectory(this.layout.controlRoot, true);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        controlIdentity = secureNativeFiles.createOwnerOnlyDirectory(rootIdentity.path, rootIdentity.dev, rootIdentity.ino, 'control', false);
      }
      baton = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability, gate);
      gate.release();
      return { rootIdentity, controlIdentity, baton };
    } catch (error) {
      cleanupAndRethrow(error, 'fresh installation acquisition and lock cleanup failed', [() => baton?.release(), () => gate.release()]);
    }
  }

  async install(controlCenterPort = this.dependencies.controlCenterPort): Promise<void> {
    const { rootIdentity, controlIdentity, baton } = this.acquireFreshLock();
    let transition: Awaited<ReturnType<InstallationLifecycleInstallPreparation['beginFresh']>>;
    let failure: { readonly error: unknown } | null = null;
    try {
      assertDirectoryIdentity(rootIdentity, false);
      assertDirectoryIdentity(controlIdentity, true);
      assertFreshInstallationRoot(rootIdentity.path);
      baton.assertOnlyAdministrativeEntries();
      transition = await new InstallationLifecycleInstallPreparation(this.layout, {
        launcher: this.dependencies.launcher,
        materializer: this.dependencies.materializer,
        controlCenterPort,
      }).beginFresh(baton);
      await this.prepareInstallActivation({
        baton,
        ...transition,
        removeDataOnRollback: true,
      });
    } catch (error) {
      failure = { error };
    } finally {
      finishArtifactMaterializationScope(failure, () => baton.release());
    }
    await this.dependencies.launcher.install(transition!.descriptor);
    await waitForLifecycleActivation({
      storePath: this.layout.lifecycleStorePath,
      operationId: transition!.operationId,
      timeoutMs: this.dependencies.terminalTimeoutMs ?? 30_000,
      pollIntervalMs: this.dependencies.terminalPollIntervalMs ?? 50,
    });
  }

  /** Resumes only the exact INSTALL baton already frozen in store+artifact. */
  async resumeInterruptedInstall(): Promise<void> {
    const baton = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
    let operationId: string;
    let descriptor: CoreServiceDescriptor;
    let alreadyCompleted = false;
    let failure: { readonly error: unknown } | null = null;
    try {
      let current = this.store.read();
      let operation = current?.coordinatorPayload.currentOperation;
      if (
        current === null ||
        operation?.kind !== 'INSTALL' ||
        current.launcherControl.operationControl?.operationId !== operation.operationId ||
        current.launcherControl.operationControl.status !== 'RUNNING'
      ) {
        throw invalid('no recoverable install operation exists');
      }
      operationId = operation.operationId;
      descriptor = stableCoreServiceDescriptor(this.layout);
      if (operation.phasePayload.phase === 'PREPARING' || operation.phasePayload.phase === 'MATERIALIZED') {
        const transition = await new InstallationLifecycleInstallPreparation(this.layout, {
          launcher: this.dependencies.launcher,
          materializer: this.dependencies.materializer,
          controlCenterPort: this.dependencies.controlCenterPort,
        }).resume(baton);
        await this.prepareInstallActivation({
          baton,
          ...transition,
          removeDataOnRollback: transition.installMode !== 'RETAINED_REINSTALL',
        });
        current = this.store.read();
        operation = current?.coordinatorPayload.currentOperation;
        if (current === null || operation?.kind !== 'INSTALL') throw invalid('resumed install disappeared');
      }
      if (operation.phasePayload.phase === 'FINALIZING') {
        finalizeInstallActivation({ storePath: this.layout.lifecycleStorePath, baton, operationId, nowMs: Date.now() });
        alreadyCompleted = true;
      } else if (operation.phasePayload.phase === 'QUARANTINE_READY') {
        if (operation.phasePayload.operationArtifact === null) throw invalid('recoverable install artifact is absent');
        const facts = readLifecycleOperationFacts({
          descriptor: operation.phasePayload.operationArtifact,
          operationId,
          kind: 'INSTALL',
          operationsRoot: current.coordinatorPayload.roots.operationsRoot,
        });
        const pair = ActivePairSchema.parse(facts['targetPair']);
        const actions = readLifecycleActionPlan({
          descriptor: operation.phasePayload.operationArtifact,
          operationId,
          kind: 'INSTALL',
          operationsRoot: current.coordinatorPayload.roots.operationsRoot,
          planRef: facts['cleanupPlanRef'],
        });
        const effectApplyPlan = decodeInstallExternalEffectApplyPlan(actions);
        const plannedEffects = effectApplyPlan.map(({ effect }) => effect);
        const assetsAction = actions.find(({ ownerKind }) => ownerKind === 'EXTERNAL_ASSET');
        if (assetsAction?.after === null || assetsAction === undefined) throw invalid('recoverable install has no external asset state');
        const externalAssets = parseCanonicalJsonScj1(Buffer.from(assetsAction.after).toString('utf8'), invalid) as NonNullable<
          InstallationLifecyclePayload['coordinatorPayload']['externalAssets']
        >;
        attestExternalAssets(externalAssets, this.layout);
        const context = this.effectContext(current, pair);
        const plannedNow = await this.dependencies.externalEffects.plan(context);
        if (canonicalJsonScj1(plannedNow, invalid) !== canonicalJsonScj1(plannedEffects, invalid)) {
          throw invalid('native effect plan changed after the install artifact was frozen');
        }
        await this.dependencies.externalEffects.applyPreparedPlan(effectApplyPlan, context, 'RESUME');
        const credentialRefs = facts['createdCredentialRefs'] as Array<{ service: string; account: string }>;
        for (const { service, account } of credentialRefs) {
          const existing = await this.dependencies.credentials.inspect(service, account);
          if (existing.presence === 'ABSENT') await this.dependencies.credentials.create(service, account, randomBytes(32).toString('base64url'));
          if ((await this.dependencies.credentials.inspect(service, account)).presence !== 'PRESENT') {
            throw invalid('recoverable credential is absent after create');
          }
        }
        const expectedDefinition = this.dependencies.launcher.renderDefinition(descriptor);
        const definitionDigest = digest(Buffer.from(expectedDefinition, 'utf8'));
        if (operation.phasePayload.serviceDefinitionDigest !== definitionDigest) {
          throw invalid('native service definition changed after the install artifact was frozen');
        }
        current = this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => ({
          ...value,
          launcherControl: {
            ...value.launcherControl,
            storeRevision: value.launcherControl.storeRevision + 1,
            activePairRevision: value.launcherControl.activePairRevision + 1,
            installationState: { mode: 'ACTIVE', activePair: pair, retainedDataGeneration: null },
            launcherView: {
              targetPair: pair,
              previousPair: null,
              activationPhase: 'RESTART_VERIFYING',
              operationId,
              baseActivePairRevision: value.launcherControl.activePairRevision,
              launchAttempt: null,
            },
          },
          coordinatorPayload: {
            ...value.coordinatorPayload,
            serviceRef: {
              serviceKind: this.dependencies.launcher.serviceKind,
              serviceId: this.dependencies.launcher.serviceId,
              definitionPath: this.dependencies.launcher.definitionPath,
              definitionDigest,
            },
            credentialRefs,
            externalAssets,
            externalEffects: plannedEffects,
            currentOperation: {
              ...operation,
              phasePayload: { ...operation.phasePayload, phase: 'RESTART_VERIFYING' },
            },
          },
        }));
      } else if (operation.phasePayload.phase !== 'RESTART_VERIFYING') {
        throw invalid(`install phase ${operation.phasePayload.phase} cannot be resumed`);
      }
    } catch (error) {
      failure = { error };
    } finally {
      finishArtifactMaterializationScope(failure, () => baton.release());
    }
    if (alreadyCompleted) return;
    const expected = this.dependencies.launcher.renderDefinition(descriptor!);
    const installed = this.dependencies.launcher.readInstalledDefinition();
    if (installed === null) await this.dependencies.launcher.install(descriptor!);
    else if (installed !== expected) throw invalid('foreign Core service definition blocks install recovery');
    else if (await this.dependencies.launcher.isLoaded()) await this.dependencies.launcher.kickstart();
    else await this.dependencies.launcher.install(descriptor!);
    await waitForLifecycleActivation({
      storePath: this.layout.lifecycleStorePath,
      operationId: operationId!,
      timeoutMs: this.dependencies.terminalTimeoutMs ?? 30_000,
      pollIntervalMs: this.dependencies.terminalPollIntervalMs ?? 50,
    });
  }

  async uninstallRetainingData(): Promise<void> {
    await new InstallationLifecycleRetainedUninstall(this.layout, {
      launcher: this.dependencies.launcher,
      credentials: this.dependencies.credentials,
      externalEffects: this.dependencies.externalEffects,
      timeoutMs: this.dependencies.terminalTimeoutMs,
      pollMs: this.dependencies.terminalPollIntervalMs,
    }).execute();
  }

  planDeleteData(): LifecycleDeleteDataPlan {
    return new InstallationLifecycleDeleteData(this.layout, this.dependencies.launcher).plan();
  }

  deleteData(authorizationDigest: string): void {
    new InstallationLifecycleDeleteData(this.layout, this.dependencies.launcher).execute(authorizationDigest);
  }

  async reinstallRetained(): Promise<void> {
    if (this.dependencies.launcher.readInstalledDefinition() !== null) {
      throw invalid('retained reinstall requires an absent Core service');
    }
    const baton = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
    let transition: Awaited<ReturnType<InstallationLifecycleInstallPreparation['beginRetained']>>;
    let failure: { readonly error: unknown } | null = null;
    try {
      const initial = this.store.read();
      if (
        initial === null ||
        initial.launcherControl.installationState.mode !== 'UNINSTALLED_DATA_RETAINED' ||
        initial.launcherControl.launcherView !== null ||
        initial.launcherControl.operationControl !== null ||
        initial.coordinatorPayload.currentOperation !== null ||
        initial.coordinatorPayload.serviceRef !== null ||
        initial.coordinatorPayload.credentialRefs.length !== 0 ||
        initial.coordinatorPayload.externalAssets !== null ||
        initial.coordinatorPayload.externalEffects.length !== 0
      ) {
        throw invalid('retained reinstall requires one clean retained state');
      }
      const retained = initial.launcherControl.installationState.retainedDataGeneration;
      const database = openDatabase(join(retained.dataDir, 'sapilume.db'), 5_000);
      try {
        new SqliteInstallationRepository(database).assertActivePairBinding({
          installationId: initial.launcherControl.installationId,
          controlCenterPort: initial.launcherControl.controlCenterPort,
          dataGenerationId: retained.dataGenerationId,
          activePairBindingId: retained.activePairBindingId,
        });
        new RetainedUninstallRepository(database).assertPrepared();
      } finally {
        database.close();
      }
      transition = await new InstallationLifecycleInstallPreparation(this.layout, {
        launcher: this.dependencies.launcher,
        materializer: this.dependencies.materializer,
        controlCenterPort: this.dependencies.controlCenterPort,
      }).beginRetained(baton, initial);
      await this.prepareInstallActivation({
        baton,
        ...transition,
        removeDataOnRollback: false,
      });
    } catch (error) {
      failure = { error };
    } finally {
      finishArtifactMaterializationScope(failure, () => baton.release());
    }
    await this.dependencies.launcher.install(transition!.descriptor);
    await waitForLifecycleActivation({
      storePath: this.layout.lifecycleStorePath,
      operationId: transition!.operationId,
      timeoutMs: this.dependencies.terminalTimeoutMs ?? 30_000,
      pollIntervalMs: this.dependencies.terminalPollIntervalMs ?? 50,
    });
  }

  async reinstallFresh(): Promise<void> {
    if (this.dependencies.launcher.readInstalledDefinition() !== null) {
      throw invalid('fresh reinstall requires an absent Core service');
    }
    const baton = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
    let transition: Awaited<ReturnType<InstallationLifecycleInstallPreparation['beginFreshReinstall']>>;
    let failure: { readonly error: unknown } | null = null;
    try {
      const initial = this.store.read();
      if (
        initial === null ||
        initial.launcherControl.installationState.mode !== 'UNINSTALLED_DATA_DELETED' ||
        initial.launcherControl.launcherView !== null ||
        initial.launcherControl.operationControl !== null ||
        initial.coordinatorPayload.currentOperation !== null ||
        initial.coordinatorPayload.serviceRef !== null ||
        initial.coordinatorPayload.credentialRefs.length !== 0 ||
        initial.coordinatorPayload.externalAssets !== null ||
        initial.coordinatorPayload.externalEffects.length !== 0
      ) {
        throw invalid('fresh reinstall requires one clean deleted-data state');
      }
      transition = await new InstallationLifecycleInstallPreparation(this.layout, {
        launcher: this.dependencies.launcher,
        materializer: this.dependencies.materializer,
        controlCenterPort: this.dependencies.controlCenterPort,
      }).beginFreshReinstall(baton, initial);
      await this.prepareInstallActivation({ baton, ...transition, removeDataOnRollback: true });
    } catch (error) {
      failure = { error };
    } finally {
      finishArtifactMaterializationScope(failure, () => baton.release());
    }
    await this.dependencies.launcher.install(transition!.descriptor);
    await waitForLifecycleActivation({
      storePath: this.layout.lifecycleStorePath,
      operationId: transition!.operationId,
      timeoutMs: this.dependencies.terminalTimeoutMs ?? 30_000,
      pollIntervalMs: this.dependencies.terminalPollIntervalMs ?? 50,
    });
  }

  private async prepareInstallActivation(input: {
    readonly baton: ReturnType<typeof acquireInstallationLifecycleLock>;
    readonly operationId: string;
    readonly installMode: 'FRESH' | 'RETAINED_REINSTALL' | 'FRESH_REINSTALL';
    readonly sourceStateRef: { readonly storeRevision: number; readonly stateSha256: string } | null;
    readonly sourceInstallationState: InstallationLifecyclePayload['launcherControl']['installationState'] | null;
    readonly prepared: Awaited<ReturnType<InstallationArtifactMaterializer['prepare']>>;
    readonly definitionBytes: Buffer;
    readonly definitionDigest: string;
    readonly credentialRefs: readonly { service: string; account: string }[];
    readonly removeDataOnRollback: boolean;
    readonly ownedPreparation: InstallOwnedPreparation | undefined;
    readonly preparedParents: InstallMaterializationParents;
  }): Promise<void> {
    const context = { installationId: this.store.read()!.launcherControl.installationId };
    const plannedEffects = await this.dependencies.externalEffects.plan(context);
    const effectApplyPlan = await this.dependencies.externalEffects.prepareApply(plannedEffects, context);
    for (const { service, account } of input.credentialRefs) {
      if ((await this.dependencies.credentials.inspect(service, account)).presence !== 'ABSENT') {
        throw invalid('install credential account already exists');
      }
    }
    const artifact = publishInstallOperationArtifact({
      layout: this.layout,
      operationId: input.operationId,
      installMode: input.installMode,
      sourceStateRef: input.sourceStateRef,
      sourceInstallationState: input.sourceInstallationState,
      prepared: input.prepared,
      definitionBytes: input.definitionBytes,
      serviceId: this.dependencies.launcher.serviceId,
      credentialRefs: input.credentialRefs,
      effectApplyPlan,
      removeDataOnRollback: input.removeDataOnRollback,
      ownedPreparation: input.ownedPreparation,
      preparedParents: input.preparedParents,
    });
    const materialized = this.store.read();
    if (materialized === null) throw invalid('materialized install store disappeared');
    const artifactBound = this.store.compareAndSwap(materialized.launcherControl.storeRevision, input.baton, (current) => {
      const operation = current.coordinatorPayload.currentOperation;
      if (
        operation?.kind !== 'INSTALL' ||
        operation.operationId !== input.operationId ||
        operation.phasePayload.phase !== 'MATERIALIZED' ||
        operation.phasePayload.operationArtifact !== null
      ) {
        throw invalid('install operation changed before artifact binding');
      }
      if (
        (operation.phasePayload.ownedPreparation === undefined) !== (input.ownedPreparation === undefined) ||
        (input.ownedPreparation !== undefined &&
          canonicalJsonScj1(operation.phasePayload.ownedPreparation, invalid) !== canonicalJsonScj1(input.ownedPreparation, invalid))
      ) {
        throw invalid('install ownership changed before artifact binding');
      }
      const { ownedPreparation: _ownedPreparation, ...boundPhase } = operation.phasePayload;
      return {
        ...current,
        launcherControl: { ...current.launcherControl, storeRevision: current.launcherControl.storeRevision + 1 },
        coordinatorPayload: {
          ...current.coordinatorPayload,
          currentOperation: {
            ...operation,
            phasePayload: { ...boundPhase, phase: 'QUARANTINE_READY', operationArtifact: artifact },
          },
        },
      };
    });
    await this.dependencies.externalEffects.applyPreparedPlan(effectApplyPlan, context);
    for (const { service, account } of input.credentialRefs) {
      await this.dependencies.credentials.create(service, account, randomBytes(32).toString('base64url'));
      const created = await this.dependencies.credentials.inspect(service, account);
      if (created.presence !== 'PRESENT' || created.accessPolicy !== 'CURRENT') throw invalid('created credential policy did not verify');
    }
    const existingStoreInstall = input.installMode !== 'FRESH';
    const quarantined = existingStoreInstall
      ? artifactBound
      : this.store.compareAndSwap(artifactBound.launcherControl.storeRevision, input.baton, (current) => {
          const operation = current.coordinatorPayload.currentOperation;
          if (operation?.kind !== 'INSTALL' || operation.operationId !== input.operationId || operation.phasePayload.phase !== 'QUARANTINE_READY')
            throw invalid('install operation changed before quarantine');
          return {
            ...current,
            launcherControl: { ...current.launcherControl, storeRevision: current.launcherControl.storeRevision + 1 },
            coordinatorPayload: {
              ...current.coordinatorPayload,
              serviceRef: {
                serviceKind: this.dependencies.launcher.serviceKind,
                serviceId: this.dependencies.launcher.serviceId,
                definitionPath: this.dependencies.launcher.definitionPath,
                definitionDigest: input.definitionDigest,
              },
              credentialRefs: [...input.credentialRefs],
              currentOperation: {
                ...operation,
                phasePayload: operation.phasePayload,
              },
              externalEffects: [...plannedEffects],
            },
          };
        });
    this.store.compareAndSwap(quarantined.launcherControl.storeRevision, input.baton, (current) => {
      const operation = current.coordinatorPayload.currentOperation;
      if (operation?.kind !== 'INSTALL' || operation.operationId !== input.operationId || operation.phasePayload.phase !== 'QUARANTINE_READY')
        throw invalid('install operation changed before activation');
      return {
        ...current,
        launcherControl: {
          ...current.launcherControl,
          storeRevision: current.launcherControl.storeRevision + 1,
          activePairRevision: current.launcherControl.activePairRevision + 1,
          installationState: { mode: 'ACTIVE', activePair: input.prepared.pair, retainedDataGeneration: null },
          launcherView: {
            targetPair: input.prepared.pair,
            previousPair: null,
            activationPhase: 'RESTART_VERIFYING',
            operationId: input.operationId,
            baseActivePairRevision: current.launcherControl.activePairRevision,
            launchAttempt: null,
          },
          operationControl: {
            operationId: input.operationId,
            kindToken: 'INSTALL',
            status: 'RUNNING',
            updatedAtMs: Date.now(),
          },
        },
        coordinatorPayload: {
          ...current.coordinatorPayload,
          serviceRef: {
            serviceKind: this.dependencies.launcher.serviceKind,
            serviceId: this.dependencies.launcher.serviceId,
            definitionPath: this.dependencies.launcher.definitionPath,
            definitionDigest: input.definitionDigest,
          },
          credentialRefs: [...input.credentialRefs],
          externalAssets: input.prepared.externalAssets,
          externalEffects: [...plannedEffects],
          currentOperation: { ...operation, phasePayload: { ...operation.phasePayload, phase: 'RESTART_VERIFYING' } },
        },
      };
    });
  }
}
