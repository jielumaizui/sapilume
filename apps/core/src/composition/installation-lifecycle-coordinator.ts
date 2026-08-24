import { randomBytes } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import type { InstallationCredentialStore } from '../platform/platform-adapter.js';
import { openDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { RetainedUninstallRepository } from '../adapters/sqlite/retained-uninstall-repository.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import type { InstallLayout } from './install-layout.js';
import { stableCoreServiceDescriptor } from './install-layout.js';
import { ActivePairSchema, type CurrentInstallationLifecyclePayload, type InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { readLifecycleActionPlan, readLifecycleOperationFacts } from './lifecycle-operation-artifact.js';
import { attestExternalAssets } from './external-asset-inventory.js';
import type { LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import type { LifecycleExternalEffectContext } from './lifecycle-external-effects.js';
import { finalizeInstallActivation, waitForLifecycleActivation } from './lifecycle-activation.js';
import { publishInstallOperationArtifact } from './lifecycle-install-artifact.js';
import { scj1Bytes, sha256Bytes } from './lifecycle-artifact-entry.js';
import { InstallationLifecycleRepairEngine } from './installation-lifecycle-repair.js';
import { InstallationLifecycleBaselineEngine } from './installation-lifecycle-baseline.js';
import type { InstallationArtifactMaterializer } from './installation-artifact-materializer.js';
import { InstallationLifecycleInstallRollback } from './installation-lifecycle-install-rollback.js';
import { InstallationLifecycleInstallPreparation } from './installation-lifecycle-install-preparation.js';
import { InstallationLifecycleRetainedUninstall } from './installation-lifecycle-retained-uninstall.js';
import { InstallationLifecycleDeleteData, type LifecycleDeleteDataPlan } from './installation-lifecycle-delete-data.js';

export type { InstallationArtifactMaterializer } from './installation-artifact-materializer.js';

const invalid = (detail: string): Error => new Error(`INSTALLATION_LIFECYCLE_COORDINATOR_INVALID: ${detail}`);
const digest = sha256Bytes;
const scj1 = (value: unknown): Buffer => scj1Bytes(value, invalid);

function assertFreshInstallationRoot(path: string): void {
  try {
    const metadata = lstatSync(path);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw invalid('fresh installation root is not a direct directory');
    if (readdirSync(path).length !== 0) throw invalid('fresh installation root is not empty');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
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

  private effectContext(payload: CurrentInstallationLifecyclePayload): LifecycleExternalEffectContext {
    const operation = payload.coordinatorPayload.currentOperation;
    if (operation?.kind !== 'INSTALL') throw invalid('external effect mutation requires an INSTALL operation');
    const pair = payload.launcherControl.installationState.activePair;
    if (pair === null) throw invalid('external effect mutation requires an active target pair');
    return { installationId: payload.launcherControl.installationId };
  }

  async install(controlCenterPort = this.dependencies.controlCenterPort): Promise<void> {
    assertFreshInstallationRoot(this.layout.installationRoot);
    secureNativeFiles.ensureOwnerOnlyDirectory(this.layout.controlRoot);
    const baton = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
    let transition: ReturnType<InstallationLifecycleInstallPreparation['beginFresh']>;
    try {
      transition = new InstallationLifecycleInstallPreparation(this.layout, {
        launcher: this.dependencies.launcher,
        materializer: this.dependencies.materializer,
        controlCenterPort,
      }).beginFresh(baton);
      await this.prepareInstallActivation({
        baton,
        ...transition,
        removeDataOnRollback: true,
      });
    } finally {
      if (baton.isHeld()) baton.release();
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
        const transition = new InstallationLifecycleInstallPreparation(this.layout, {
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
        if (operation.phasePayload.targetPairRef?.pairId !== pair.pairId || operation.phasePayload.targetPairRef.pairSha256 !== digest(scj1(pair))) {
          throw invalid('recoverable install target pair differs from its phase ref');
        }
        const actions = readLifecycleActionPlan({
          descriptor: operation.phasePayload.operationArtifact,
          operationId,
          kind: 'INSTALL',
          operationsRoot: current.coordinatorPayload.roots.operationsRoot,
          planRef: facts['cleanupPlanRef'],
        });
        const plannedEffects = actions
          .filter(({ ownerKind }) => ownerKind === 'EXTERNAL_EFFECT')
          .map(({ after }) => {
            if (after === null) throw invalid('recoverable external effect has no after state');
            return parseCanonicalJsonScj1(
              Buffer.from(after).toString('utf8'),
              invalid,
            ) as InstallationLifecyclePayload['coordinatorPayload']['externalEffects'][number];
          });
        const assetsAction = actions.find(({ ownerKind }) => ownerKind === 'EXTERNAL_ASSET');
        if (assetsAction?.after === null || assetsAction === undefined) throw invalid('recoverable install has no external asset state');
        const externalAssets = parseCanonicalJsonScj1(Buffer.from(assetsAction.after).toString('utf8'), invalid) as NonNullable<
          InstallationLifecyclePayload['coordinatorPayload']['externalAssets']
        >;
        attestExternalAssets(externalAssets, this.layout);
        const context = this.effectContext(current);
        const plannedNow = await this.dependencies.externalEffects.plan(context);
        if (canonicalJsonScj1(plannedNow, invalid) !== canonicalJsonScj1(plannedEffects, invalid)) {
          throw invalid('native effect plan changed after the install artifact was frozen');
        }
        await this.dependencies.externalEffects.apply(plannedEffects, context);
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
    } finally {
      if (baton.isHeld()) baton.release();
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
    let transition: ReturnType<InstallationLifecycleInstallPreparation['beginRetained']>;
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
      transition = new InstallationLifecycleInstallPreparation(this.layout, {
        launcher: this.dependencies.launcher,
        materializer: this.dependencies.materializer,
        controlCenterPort: this.dependencies.controlCenterPort,
      }).beginRetained(baton, initial);
      await this.prepareInstallActivation({
        baton,
        ...transition,
        removeDataOnRollback: false,
      });
    } finally {
      if (baton.isHeld()) baton.release();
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
    let transition: ReturnType<InstallationLifecycleInstallPreparation['beginFreshReinstall']>;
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
      transition = new InstallationLifecycleInstallPreparation(this.layout, {
        launcher: this.dependencies.launcher,
        materializer: this.dependencies.materializer,
        controlCenterPort: this.dependencies.controlCenterPort,
      }).beginFreshReinstall(baton, initial);
      await this.prepareInstallActivation({ baton, ...transition, removeDataOnRollback: true });
    } finally {
      if (baton.isHeld()) baton.release();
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
    readonly prepared: ReturnType<InstallationArtifactMaterializer['prepare']>;
    readonly definitionBytes: Buffer;
    readonly definitionDigest: string;
    readonly credentialRefs: readonly { service: string; account: string }[];
    readonly removeDataOnRollback: boolean;
  }): Promise<void> {
    const context = { installationId: this.store.read()!.launcherControl.installationId };
    const plannedEffects = await this.dependencies.externalEffects.plan(context);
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
      plannedEffects,
      removeDataOnRollback: input.removeDataOnRollback,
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
      return {
        ...current,
        launcherControl: { ...current.launcherControl, storeRevision: current.launcherControl.storeRevision + 1 },
        coordinatorPayload: {
          ...current.coordinatorPayload,
          currentOperation: {
            ...operation,
            phasePayload: { ...operation.phasePayload, phase: 'QUARANTINE_READY', operationArtifact: artifact },
          },
        },
      };
    });
    await this.dependencies.externalEffects.apply(plannedEffects, context);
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
