import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import {
  createUtf8RegularFileIfMissingOrExact,
  removeUtf8RegularFileIfExact,
  removeUtf8RegularFileIfMissingOrExact,
} from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { openDatabase } from '../adapters/sqlite/database.js';
import { SqlitePortableArchiveOperationRepository } from '../adapters/sqlite/portable-archive-operation-repository.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { inspectBackupArchive, readBackupKey } from './backup-archive.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import { removeExternalAssets } from './external-asset-inventory.js';
import { rootIdentityV1 } from './fs-target-discipline.js';
import type { InstallLayout } from './install-layout.js';
import { stableCoreServiceDescriptor } from './install-layout.js';
import type { InstallationArtifactMaterializer } from './installation-artifact-materializer.js';
import {
  derivedUuid,
  digest,
  invalid,
  legacyServiceDescriptor,
  pairDigest,
  recoverLegacyPreSwitchState,
  waitFor,
} from './installation-lifecycle-baseline-support.js';
import {
  ActivePairSchema,
  type CurrentInstallationLifecyclePayload,
  type InstallationLifecyclePayload,
  InstallationLifecyclePayloadSchema,
  parseCurrentInstallationLifecyclePayload,
} from './installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { acquireInstallerOperationLock } from './installer-operation-lock.js';
import { LEGACY_ADOPTION_FENCE_FILENAME } from './legacy-adoption-fence.js';
import { censusLegacyCredentials } from './legacy-credential-census.js';
import { bindLegacyDataGeneration, materializeLegacyDataGeneration } from './legacy-data-generation-materializer.js';
import { classifySettledLegacyInstallationRoot } from './legacy-database-transient-settlement.js';
import { snapshotLegacyExternalEffects } from './legacy-external-effect-snapshot.js';
import { applyLegacyPermissionRepairs, type LegacyInstallationSnapshot, verifyLegacySnapshotEntry } from './legacy-installation-snapshot.js';
import { materializeLegacyManagedOutputs } from './legacy-managed-output-materializer.js';
import { type LegacyAdoptionFence, publishBaselineOperationArtifact, readExternalAssetInventoryBytes } from './lifecycle-baseline-artifact.js';
import { readBaselineRetirementFacts } from './lifecycle-baseline-recovery.js';
import type { LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import { readLifecycleActionPlan, readLifecycleOperationFacts, removeLifecycleOperationArtifact } from './lifecycle-operation-artifact.js';
import {
  removeLifecycleDataGeneration,
  removeLifecycleExecutable,
  removeLifecycleManagedOutputs,
  removeLifecycleStableLauncher,
  removeLifecycleStableRuntime,
} from './lifecycle-owned-artifact-cleanup.js';
import { appendLifecycleTerminalReceipt } from './lifecycle-terminal-receipts.js';
import { nativeLockDurability } from './native-lock-durability.js';

/** External-only one-time legacy adopter; it is invoked solely by InstallationLifecycleCoordinator. */
export class InstallationLifecycleBaselineEngine {
  private readonly store: InstallationLifecycleStore;

  constructor(
    private readonly layout: InstallLayout,
    private readonly dependencies: {
      readonly launcher: CoreServiceController;
      readonly credentials: SecureCredentialStore;
      readonly materializer: InstallationArtifactMaterializer;
      readonly legacyExternalEffects: LifecycleExternalEffectRegistry;
      readonly managedExternalEffects: LifecycleExternalEffectRegistry;
      readonly migrationsDir: string;
      readonly timeoutMs?: number | undefined;
      readonly pollMs?: number | undefined;
    },
  ) {
    this.store = new InstallationLifecycleStore(layout.lifecycleStorePath);
  }

  async execute(): Promise<void> {
    if (this.dependencies.materializer.prepareBaseline === undefined || this.dependencies.materializer.prepareBaseline === undefined)
      throw invalid('production baseline materializer is absent');
    const existing = this.store.read();
    const existingOperation = existing?.coordinatorPayload.currentOperation;
    if (
      existing !== null &&
      (existingOperation?.kind !== 'BASELINE_ADOPT' ||
        ![
          'PREPARING',
          'STORE_PREPARED',
          'DB_BOUND',
          'SERVICE_SWITCH_INTENT',
          'SERVICE_SWITCHED',
          'RESTART_VERIFYING',
          'TARGET_ATTESTED',
          'LEGACY_RETIRING',
          'FINALIZING',
        ].includes(existingOperation.phasePayload.phase))
    ) {
      throw invalid('baseline adoption cannot resume from this store state');
    }
    const oldDescriptor = legacyServiceDescriptor(this.layout);
    const oldDefinition = this.dependencies.launcher.renderDefinition(oldDescriptor);
    const newDescriptor = stableCoreServiceDescriptor(this.layout);
    const newDefinition = this.dependencies.launcher.renderDefinition(newDescriptor);
    const oldDefinitionDigest = digest(Buffer.from(oldDefinition, 'utf8'));
    const newDefinitionDigest = digest(Buffer.from(newDefinition, 'utf8'));
    if (
      existing !== null &&
      existingOperation?.kind === 'BASELINE_ADOPT' &&
      existingOperation.phasePayload.phase === 'RESTART_VERIFYING' &&
      (existing.launcherControl.launcherView?.launchAttempt !== null ||
        existing.launcherControl.operationControl?.status === 'FAILED' ||
        existing.launcherControl.operationalHealth === 'REPAIR_REQUIRED')
    ) {
      await this.rollbackInterrupted(oldDescriptor, oldDefinition, newDescriptor, newDefinition);
      return;
    }
    if (existing !== null && existingOperation?.kind === 'BASELINE_ADOPT' && ['LEGACY_RETIRING', 'FINALIZING'].includes(existingOperation.phasePayload.phase)) {
      await this.resumeRetirement(existing, newDescriptor, newDefinition);
      return;
    }
    const installedDefinition = this.dependencies.launcher.readInstalledDefinition();
    const preSwitch = existingOperation == null || ['PREPARING', 'STORE_PREPARED', 'DB_BOUND'].includes(existingOperation.phasePayload.phase);
    if (preSwitch && installedDefinition !== oldDefinition) throw invalid('legacy Core service definition is absent or foreign');
    if (!preSwitch && installedDefinition !== oldDefinition && installedDefinition !== newDefinition) {
      throw invalid('neither exact legacy nor stable Core service definition is installed');
    }
    await this.dependencies.launcher.unload(installedDefinition === newDefinition ? newDescriptor : oldDescriptor);
    await waitFor({
      timeoutMs: this.dependencies.timeoutMs ?? 30_000,
      pollMs: this.dependencies.pollMs ?? 50,
      condition: async () => (await this.dependencies.launcher.loadedPid()) === null,
    });

    const legacyCoreLock = acquireCoreInstanceLock(this.layout.dataDir);
    const legacyInstallerLock = acquireInstallerOperationLock(this.layout.dataDir);
    let controlLock: ReturnType<typeof acquireInstallationLifecycleLock> | null = null;
    let failure: { readonly error: unknown } | null = null;
    let externalMutationStarted = false;
    let permissionSnapshot: LegacyInstallationSnapshot | null = null;
    let restoreLegacyDatabaseMode: (() => void) | null = null;
    try {
      const classified = classifySettledLegacyInstallationRoot(this.layout.dataDir, existing !== null);
      if (classified === null) throw invalid('legacy root is empty');
      const { snapshot, restoreDatabaseMode } = classified;
      restoreLegacyDatabaseMode = restoreDatabaseMode;
      applyLegacyPermissionRepairs(snapshot);
      permissionSnapshot = snapshot;
      const identityEntry = snapshot.entries.find(({ name }) => name === 'installation.identity.json');
      const inventoryEntry = snapshot.entries.find(({ name }) => name === 'external-change-inventory.json');
      if (identityEntry === undefined || inventoryEntry === undefined) throw invalid('legacy identity or external inventory is absent');
      verifyLegacySnapshotEntry(identityEntry);
      verifyLegacySnapshotEntry(inventoryEntry);
      const identityBytes = readFileSync(identityEntry.path);
      const inventoryBytes = readFileSync(inventoryEntry.path);
      const legacyDatabase = openDatabase(snapshot.database.path, 5_000);
      const hasBackups =
        snapshot.entries.some(({ name }) => name === 'backups') && readdirSync(join(snapshot.root, 'backups')).some((name) => name.endsWith('.sapbk'));
      let census: Awaited<ReturnType<typeof censusLegacyCredentials>>;
      try {
        new SqlitePortableArchiveOperationRepository(legacyDatabase).assertInstallationLifecycleHandoffReady();
        census = await censusLegacyCredentials({
          dataDir: snapshot.root,
          identityPath: identityEntry.path,
          database: legacyDatabase,
          credentials: this.dependencies.credentials,
          hasBackupArchives: hasBackups,
        });
      } finally {
        legacyDatabase.close();
      }

      controlLock = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
      const operationId = existingOperation?.operationId ?? randomUUID();
      const identities = {
        operationId,
        pairId: derivedUuid(operationId, 'pair'),
        executableGenerationId: derivedUuid(operationId, 'executable'),
        dataGenerationId: derivedUuid(operationId, 'data'),
        activePairBindingId: createHash('sha256').update(`sapilume-baseline/binding\0${operationId}`, 'utf8').digest('hex'),
      };
      const planned = this.dependencies.materializer.planStable();
      const nowMs = Date.now();
      const proposed = InstallationLifecyclePayloadSchema.parse({
        schema: 'INSTALLATION_LIFECYCLE_STORE',
        storeVersion: 2,
        launcherControl: {
          schema: 'STABLE_LAUNCHER_STORE_PROJECTION_V1',
          storeRevision: 0,
          installationId: census.installationId,
          operationalHealth: 'HEALTHY',
          applicationBarrier: { mode: 'CLOSED', revision: 1, reason: 'BASELINE_ADOPTION', sinceMs: nowMs },
          activePairRevision: 0,
          controlCenterPort: census.controlCenterPort,
          stableRuntime: planned.stableRuntime,
          stableLauncher: planned.stableLauncher,
          installationState: { mode: 'LIFECYCLE_PREPARING', activePair: null, retainedDataGeneration: null },
          launcherView: null,
          operationControl: { operationId, kindToken: 'BASELINE_ADOPT', status: 'RUNNING', updatedAtMs: nowMs },
        },
        coordinatorPayload: {
          schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V2',
          createdAtMs: nowMs,
          roots: {
            installationRoot: this.layout.installationRoot,
            controlRoot: this.layout.controlRoot,
            managedOutputRoot: this.layout.managedOutputRoot,
            generationsRoot: this.layout.generationsRoot,
            operationsRoot: join(this.layout.controlRoot, 'operations'),
          },
          serviceRef: {
            serviceKind: this.dependencies.launcher.serviceKind,
            serviceId: this.dependencies.launcher.serviceId,
            definitionPath: this.dependencies.launcher.definitionPath,
            definitionDigest: oldDefinitionDigest,
          },
          credentialRefs: census.refs,
          externalAssets: null,
          externalEffects: [],
          currentOperation: {
            operationId,
            kind: 'BASELINE_ADOPT',
            phasePayload: {
              schema: 'BASELINE_ADOPT_PHASE_V1',
              phase: 'PREPARING',
              baseStoreRevision: 0,
              operationArtifact: null,
              targetPairRef: null,
              activationReceipt: null,
            },
          },
          terminalReceipts: [],
        },
      });
      let current = existing ?? proposed;
      if (existing === null) this.store.create(proposed, controlLock);
      else if (
        existing.launcherControl.installationId !== census.installationId ||
        existing.launcherControl.controlCenterPort !== census.controlCenterPort ||
        canonicalJsonScj1(existing.launcherControl.stableRuntime, invalid) !== canonicalJsonScj1(planned.stableRuntime, invalid) ||
        canonicalJsonScj1(existing.launcherControl.stableLauncher, invalid) !== canonicalJsonScj1(planned.stableLauncher, invalid) ||
        canonicalJsonScj1(existing.coordinatorPayload.credentialRefs, invalid) !== canonicalJsonScj1(census.refs, invalid)
      ) {
        throw invalid('durable baseline preparation differs from the legacy preflight');
      }
      const data = await materializeLegacyDataGeneration({
        generationsRoot: this.layout.generationsRoot,
        legacyDatabase: snapshot.database,
        dataGenerationId: identities.dataGenerationId,
        activePairBindingId: identities.activePairBindingId,
        installationId: census.installationId,
        controlCenterPort: census.controlCenterPort,
        migrationsDir: this.dependencies.migrationsDir,
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
      });
      const prepared = this.dependencies.materializer.prepareBaseline({
        pairId: identities.pairId,
        executableGenerationId: identities.executableGenerationId,
        data: {
          ...data,
          dataGenerationId: identities.dataGenerationId,
          activePairBindingId: identities.activePairBindingId,
        },
      });
      const backupKey = hasBackups ? await readBackupKey(this.dependencies.credentials) : null;
      const managed = await materializeLegacyManagedOutputs({
        layout: this.layout,
        legacyRoot: snapshot.root,
        platform: prepared.pair.platform,
        verifyBackup: async (path, bytes, sha256) => {
          if (backupKey === null) throw invalid('backup verifier has no canonical key');
          const metadata = lstatSync(path);
          if (metadata.size !== bytes) throw invalid('backup size changed before authentication');
          await inspectBackupArchive({
            key: backupKey,
            archivePath: path,
            maxSchemaVersion: prepared.pair.schemaVersion,
          });
          if (digest(readFileSync(path)) !== sha256) throw invalid('backup digest changed during authentication');
        },
      });
      const context = { installationId: census.installationId, pair: prepared.pair };
      const oldEffects = await snapshotLegacyExternalEffects({
        inventoryPath: inventoryEntry.path,
        registry: this.dependencies.legacyExternalEffects,
        context,
        serviceEntry: {
          kind: this.dependencies.launcher.serviceKind === 'windows-task' ? 'core-windows-task' : 'core-launch-agent',
          objectRef: this.dependencies.launcher.definitionPath,
        },
        requireCurrentState:
          existingOperation === undefined || ['PREPARING', 'STORE_PREPARED', 'DB_BOUND'].includes(existingOperation?.phasePayload.phase ?? ''),
      });
      const newEffects = await this.dependencies.managedExternalEffects.plan(context);
      if (
        current.coordinatorPayload.currentOperation?.kind === 'BASELINE_ADOPT' &&
        current.coordinatorPayload.currentOperation.phasePayload.phase === 'PREPARING'
      ) {
        current = this.advance(current, controlLock, identities.operationId, 'STORE_PREPARED', (value, operation) => ({
          ...value,
          launcherControl: {
            ...value.launcherControl,
            activePairRevision: 1,
            stableRuntime: prepared.stableRuntime,
            stableLauncher: prepared.stableLauncher,
            installationState: { mode: 'ACTIVE', activePair: prepared.pair, retainedDataGeneration: null },
          },
          coordinatorPayload: {
            ...value.coordinatorPayload,
            credentialRefs: [...census.refs],
            externalAssets: prepared.externalAssets,
            externalEffects: [...oldEffects],
            currentOperation: {
              ...operation,
              phasePayload: {
                ...operation.phasePayload,
                phase: 'STORE_PREPARED',
                targetPairRef: { pairId: prepared.pair.pairId, pairSha256: pairDigest(prepared.pair) },
              },
            },
          },
        }));
      }
      if (
        current.coordinatorPayload.currentOperation?.kind === 'BASELINE_ADOPT' &&
        current.coordinatorPayload.currentOperation.phasePayload.phase === 'STORE_PREPARED'
      ) {
        bindLegacyDataGeneration({
          dataDir: prepared.pair.dataDir,
          installationId: census.installationId,
          controlCenterPort: census.controlCenterPort,
          dataGenerationId: prepared.pair.dataGenerationId,
          activePairBindingId: prepared.pair.activePairBindingId,
        });
        current = this.advance(current, controlLock, identities.operationId, 'DB_BOUND');
      }
      const adoptionDigest = pairDigest({
        snapshot: snapshot.rootIdentity,
        database: snapshot.database.sha256,
        refs: census.refs,
        targetPair: prepared.pair,
        oldDefinitionDigest,
        newDefinitionDigest,
      });
      const fence: LegacyAdoptionFence = {
        schema: 'LEGACY_ADOPTION_FENCE_V1',
        operationId: identities.operationId,
        adoptionDigest,
        controlRootIdentity: rootIdentityV1(this.layout.controlRoot, invalid, prepared.pair.platform),
        createdAtMs: current.coordinatorPayload.createdAtMs,
      };
      const artifact = publishBaselineOperationArtifact({
        layout: this.layout,
        operationId: identities.operationId,
        snapshot,
        legacyIdentityBytes: identityBytes,
        legacyInventoryBytes: inventoryBytes,
        oldServiceDefinition: Buffer.from(oldDefinition, 'utf8'),
        newServiceDefinition: Buffer.from(newDefinition, 'utf8'),
        oldCredentialRefs: census.refs,
        oldExternalEffects: oldEffects,
        newExternalEffects: newEffects,
        targetPair: prepared.pair,
        managedInventory: managed.inventory,
        externalAssetInventoryBytes: readExternalAssetInventoryBytes(this.layout),
        newExternalAssets: prepared.externalAssets,
        executableInventoryBytes: prepared.executableInventoryBytes,
        runtimeInventoryBytes: prepared.runtimeInventoryBytes,
        fence,
      });
      let phase =
        current.coordinatorPayload.currentOperation?.kind === 'BASELINE_ADOPT' ? current.coordinatorPayload.currentOperation.phasePayload.phase : null;
      if (phase === 'DB_BOUND') {
        current = this.advance(current, controlLock, identities.operationId, 'SERVICE_SWITCH_INTENT', (value, operation) => ({
          ...value,
          coordinatorPayload: {
            ...value.coordinatorPayload,
            currentOperation: {
              ...operation,
              phasePayload: {
                ...operation.phasePayload,
                operationArtifact: artifact,
                phase: 'SERVICE_SWITCH_INTENT',
              },
            },
          },
        }));
        phase = 'SERVICE_SWITCH_INTENT';
      } else if (
        current.coordinatorPayload.currentOperation?.kind !== 'BASELINE_ADOPT' ||
        canonicalJsonScj1(current.coordinatorPayload.currentOperation.phasePayload.operationArtifact, invalid) !== canonicalJsonScj1(artifact, invalid)
      ) {
        throw invalid('durable baseline artifact differs from the exact recovery denominator');
      }
      if (phase === 'SERVICE_SWITCH_INTENT') {
        externalMutationStarted = true;
        await this.dependencies.legacyExternalEffects.remove(oldEffects, context);
        if (await this.dependencies.legacyExternalEffects.querySubset(oldEffects, context)) {
          throw invalid('legacy external effects remained after managed rewrite');
        }
        await this.dependencies.managedExternalEffects.apply(newEffects, context);
        if (canonicalJsonScj1(current.coordinatorPayload.externalEffects, invalid) !== canonicalJsonScj1(newEffects, invalid)) {
          current = this.store.compareAndSwap(current.launcherControl.storeRevision, controlLock, (value) => ({
            ...value,
            launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
            coordinatorPayload: { ...value.coordinatorPayload, externalEffects: [...newEffects] },
          }));
        }
      } else if (
        (await this.dependencies.legacyExternalEffects.querySubset(oldEffects, context)) ||
        !(await this.dependencies.managedExternalEffects.query(newEffects, context))
      ) {
        throw invalid('external effects differ from the switched baseline state');
      }
      const fencePath = join(snapshot.root, LEGACY_ADOPTION_FENCE_FILENAME);
      const fenceBytes = canonicalJsonScj1(fence, invalid);
      createUtf8RegularFileIfMissingOrExact(fencePath, fenceBytes);
      secureNativeFiles.syncRegularFile(fencePath);
      secureNativeFiles.syncDirectory(snapshot.root);
      phase = current.coordinatorPayload.currentOperation?.kind === 'BASELINE_ADOPT' ? current.coordinatorPayload.currentOperation.phasePayload.phase : null;
      if (phase !== 'TARGET_ATTESTED') {
        if (phase === 'RESTART_VERIFYING' && current.launcherControl.launcherView?.launchAttempt !== null) {
          throw invalid('target launch attempt is unacknowledged and requires baseline rollback');
        }
        await this.dependencies.launcher.install(newDescriptor);
        if (this.dependencies.launcher.readInstalledDefinition() !== newDefinition) throw invalid('new stable service definition did not attest');
        if (phase === 'SERVICE_SWITCH_INTENT') {
          current = this.advance(current, controlLock, identities.operationId, 'SERVICE_SWITCHED', (value, operation) => ({
            ...value,
            launcherControl: {
              ...value.launcherControl,
              launcherView: {
                targetPair: prepared.pair,
                previousPair: null,
                activationPhase: 'RESTART_VERIFYING',
                operationId: identities.operationId,
                baseActivePairRevision: 0,
                launchAttempt: null,
              },
            },
            coordinatorPayload: {
              ...value.coordinatorPayload,
              serviceRef: {
                serviceKind: this.dependencies.launcher.serviceKind,
                serviceId: this.dependencies.launcher.serviceId,
                definitionPath: this.dependencies.launcher.definitionPath,
                definitionDigest: newDefinitionDigest,
              },
              currentOperation: {
                ...operation,
                phasePayload: { ...operation.phasePayload, phase: 'SERVICE_SWITCHED' },
              },
            },
          }));
          phase = 'SERVICE_SWITCHED';
        }
        if (phase === 'SERVICE_SWITCHED') current = this.advance(current, controlLock, identities.operationId, 'RESTART_VERIFYING');
        controlLock.release();
        controlLock = null;
        await waitFor({
          timeoutMs: this.dependencies.timeoutMs ?? 30_000,
          pollMs: this.dependencies.pollMs ?? 50,
          condition: async () => {
            const value = this.store.read();
            return (
              value?.coordinatorPayload.currentOperation?.kind === 'BASELINE_ADOPT' &&
              value.coordinatorPayload.currentOperation.phasePayload.phase === 'TARGET_ATTESTED'
            );
          },
        });
        await this.dependencies.launcher.unload(newDescriptor);
        await waitFor({
          timeoutMs: this.dependencies.timeoutMs ?? 30_000,
          pollMs: this.dependencies.pollMs ?? 50,
          condition: async () => (await this.dependencies.launcher.loadedPid()) === null,
        });
        controlLock = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
        current = this.store.read()!;
      }
      current = this.advance(current, controlLock, identities.operationId, 'LEGACY_RETIRING');
      verifyLegacySnapshotEntry(identityEntry);
      verifyLegacySnapshotEntry(inventoryEntry);
      removeUtf8RegularFileIfExact(identityEntry.path, identityBytes.toString('utf8'));
      removeUtf8RegularFileIfExact(inventoryEntry.path, inventoryBytes.toString('utf8'));
      if (existsSync(identityEntry.path) || existsSync(inventoryEntry.path)) throw invalid('legacy control owners remained');
      if (!(await this.dependencies.managedExternalEffects.query(newEffects, context))) throw invalid('managed effects drifted before retirement');
      legacyInstallerLock.release();
      legacyCoreLock.release();
      removeUtf8RegularFileIfExact(fencePath, fenceBytes);
      if (existsSync(fencePath)) throw invalid('legacy fence remained after lock retirement');
      current = this.advance(current, controlLock, identities.operationId, 'FINALIZING');
      this.finalizeSuccess(current, controlLock);
      controlLock.release();
      controlLock = null;
      await this.dependencies.launcher.kickstart();
    } catch (error) {
      failure = { error };
      throw error;
    } finally {
      if (controlLock?.isHeld()) controlLock.release();
      if (legacyInstallerLock.isHeld()) legacyInstallerLock.release();
      if (legacyCoreLock.isHeld()) legacyCoreLock.release();
      if (failure !== null && !externalMutationStarted) {
        await recoverLegacyPreSwitchState({
          primaryFailure: failure.error,
          permissionSnapshot,
          restoreLegacyDatabaseMode,
          launcher: this.dependencies.launcher,
          oldDescriptor,
          oldDefinition,
        });
      }
    }
  }

  private async resumeRetirement(initial: CurrentInstallationLifecyclePayload, descriptor: CoreServiceDescriptor, expectedDefinition: string): Promise<void> {
    if (this.dependencies.launcher.readInstalledDefinition() !== expectedDefinition) {
      throw invalid('stable service definition differs during baseline retirement');
    }
    await this.dependencies.launcher.unload(descriptor);
    await waitFor({
      timeoutMs: this.dependencies.timeoutMs ?? 30_000,
      pollMs: this.dependencies.pollMs ?? 50,
      condition: async () => (await this.dependencies.launcher.loadedPid()) === null,
    });
    let legacyCoreLock: ReturnType<typeof acquireCoreInstanceLock> | null = null;
    let legacyInstallerLock: ReturnType<typeof acquireInstallerOperationLock> | null = null;
    let controlLock: ReturnType<typeof acquireInstallationLifecycleLock> | null = null;
    try {
      let current = initial;
      const operation = current.coordinatorPayload.currentOperation;
      if (operation?.kind !== 'BASELINE_ADOPT') throw invalid('baseline retirement operation disappeared');
      if (operation.phasePayload.phase === 'LEGACY_RETIRING') {
        legacyCoreLock = acquireCoreInstanceLock(this.layout.dataDir);
        legacyInstallerLock = acquireInstallerOperationLock(this.layout.dataDir);
        controlLock = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
        current = this.store.read()!;
        const facts = readBaselineRetirementFacts(this.layout, current);
        if (current.launcherControl.installationState.mode !== 'ACTIVE') throw invalid('retirement target pair is absent');
        const context = {
          installationId: current.launcherControl.installationId,
          pair: current.launcherControl.installationState.activePair,
        };
        if (!(await this.dependencies.managedExternalEffects.query(current.coordinatorPayload.externalEffects, context))) {
          throw invalid('managed effects drifted during retirement recovery');
        }
        removeUtf8RegularFileIfMissingOrExact(facts.identityPath, facts.identityBytes.toString('utf8'));
        removeUtf8RegularFileIfMissingOrExact(facts.inventoryPath, facts.inventoryBytes.toString('utf8'));
        if (existsSync(facts.identityPath) || existsSync(facts.inventoryPath)) throw invalid('legacy control owners remained');
        legacyInstallerLock.release();
        legacyCoreLock.release();
        removeUtf8RegularFileIfMissingOrExact(facts.fencePath, facts.fenceBytes);
        if (existsSync(facts.fencePath)) throw invalid('legacy fence remained after retirement recovery');
        current = this.advance(current, controlLock, operation.operationId, 'FINALIZING');
      } else {
        controlLock = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
        current = this.store.read()!;
      }
      this.finalizeSuccess(current, controlLock);
      controlLock.release();
      controlLock = null;
      await this.dependencies.launcher.kickstart();
    } finally {
      if (controlLock?.isHeld()) controlLock.release();
      if (legacyInstallerLock?.isHeld()) legacyInstallerLock.release();
      if (legacyCoreLock?.isHeld()) legacyCoreLock.release();
    }
  }

  private async rollbackInterrupted(
    oldDescriptor: CoreServiceDescriptor,
    oldDefinition: string,
    newDescriptor: CoreServiceDescriptor,
    newDefinition: string,
  ): Promise<void> {
    const installed = this.dependencies.launcher.readInstalledDefinition();
    if (installed !== oldDefinition && installed !== newDefinition) throw invalid('baseline rollback found a foreign service definition');
    if (installed === newDefinition) {
      await this.dependencies.launcher.unload(newDescriptor);
      await waitFor({
        timeoutMs: this.dependencies.timeoutMs ?? 30_000,
        pollMs: this.dependencies.pollMs ?? 50,
        condition: async () => (await this.dependencies.launcher.loadedPid()) === null,
      });
    }
    const legacyCoreLock = acquireCoreInstanceLock(this.layout.dataDir);
    const legacyInstallerLock = acquireInstallerOperationLock(this.layout.dataDir);
    let controlLock: ReturnType<typeof acquireInstallationLifecycleLock> | null = null;
    let restartLegacy = false;
    try {
      controlLock = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
      let current = this.store.read();
      const operation = current?.coordinatorPayload.currentOperation;
      if (
        current === null ||
        operation?.kind !== 'BASELINE_ADOPT' ||
        operation.phasePayload.operationArtifact === null ||
        operation.phasePayload.phase !== 'RESTART_VERIFYING'
      )
        throw invalid('baseline rollback operation is absent');
      if (current.launcherControl.operationControl?.status !== 'ROLLED_BACK') {
        const facts = readLifecycleOperationFacts({
          descriptor: operation.phasePayload.operationArtifact,
          operationId: operation.operationId,
          kind: 'BASELINE_ADOPT',
          operationsRoot: current.coordinatorPayload.roots.operationsRoot,
        });
        const pair = ActivePairSchema.parse(facts['targetPair']);
        const actions = readLifecycleActionPlan({
          descriptor: operation.phasePayload.operationArtifact,
          operationId: operation.operationId,
          kind: 'BASELINE_ADOPT',
          operationsRoot: current.coordinatorPayload.roots.operationsRoot,
          planRef: facts['rollbackActionsRef'],
        });
        const context = { installationId: current.launcherControl.installationId, pair };
        const effects = (kind: 'REGISTER' | 'UNREGISTER') =>
          actions
            .filter(({ ownerKind, actionKind }) => ownerKind === 'EXTERNAL_EFFECT' && actionKind === kind)
            .map((action) => {
              const bytes = kind === 'REGISTER' ? action.after : action.before;
              if (bytes === null) throw invalid(`baseline ${kind} effect has no state`);
              return parseCanonicalJsonScj1(
                Buffer.from(bytes).toString('utf8'),
                invalid,
              ) as InstallationLifecyclePayload['coordinatorPayload']['externalEffects'][number];
            });
        const newEffects = effects('REGISTER');
        const oldEffects = effects('UNREGISTER');
        await this.dependencies.managedExternalEffects.remove(newEffects, context);
        await this.dependencies.legacyExternalEffects.applySubset(oldEffects, context);

        const identityActions = actions.filter(({ ownerKind }) => ownerKind === 'IDENTITY');
        const restoreIdentity = (path: string): void => {
          const matches = identityActions.filter(({ actionKind, objectRef }) => actionKind === 'DELETE' && objectRef === path);
          if (matches.length !== 1 || matches[0]!.before === null) throw invalid(`baseline rollback identity action for ${path} is absent`);
          createUtf8RegularFileIfMissingOrExact(path, Buffer.from(matches[0]!.before).toString('utf8'));
        };
        const legacyRoot = realpathSync.native(this.layout.dataDir);
        restoreIdentity(join(legacyRoot, 'installation.identity.json'));
        restoreIdentity(join(legacyRoot, 'external-change-inventory.json'));

        const assetActions = actions.filter(({ ownerKind }) => ownerKind === 'EXTERNAL_ASSET');
        if (assetActions.length !== 1 || assetActions[0]!.after === null) throw invalid('baseline external asset action is invalid');
        removeExternalAssets(
          parseCanonicalJsonScj1(Buffer.from(assetActions[0]!.after).toString('utf8'), invalid) as NonNullable<
            InstallationLifecyclePayload['coordinatorPayload']['externalAssets']
          >,
          this.layout,
        );
        const executable = actions.filter(({ ownerKind, objectRef }) => ownerKind === 'EXECUTABLE' && objectRef === pair.executableRoot);
        if (executable.length !== 1 || executable[0]!.after === null) throw invalid('baseline executable action is invalid');
        removeLifecycleExecutable(pair, executable[0]!.after, this.layout);
        const runtime = actions.filter(({ ownerKind, objectRef }) => ownerKind === 'EXECUTABLE' && objectRef === current!.launcherControl.stableRuntime.root);
        if (runtime.length !== 1 || runtime[0]!.after === null) throw invalid('baseline runtime action is invalid');
        removeLifecycleStableRuntime(current.launcherControl.stableRuntime, runtime[0]!.after);
        const launcher = actions.filter(({ ownerKind, objectRef }) => ownerKind === 'EXECUTABLE' && objectRef === current!.launcherControl.stableLauncher.path);
        if (launcher.length !== 1 || launcher[0]!.after === null) throw invalid('baseline launcher action is invalid');
        removeLifecycleStableLauncher(current.launcherControl.stableLauncher.path, launcher[0]!.after);
        const data = actions.filter(({ ownerKind, objectRef }) => ownerKind === 'DATA' && objectRef === pair.dataDir);
        if (data.length !== 1) throw invalid('baseline data action is invalid');
        removeLifecycleDataGeneration(pair, this.layout);
        const managed = actions.filter(({ ownerKind }) => ownerKind === 'MANAGED_OUTPUT');
        if (managed.length !== 1 || managed[0]!.after === null) throw invalid('baseline managed output action is invalid');
        removeLifecycleManagedOutputs(this.layout, managed[0]!.after);

        if (this.dependencies.launcher.readInstalledDefinition() !== oldDefinition) {
          await this.dependencies.launcher.install(oldDescriptor);
        }
        if (this.dependencies.launcher.readInstalledDefinition() !== oldDefinition) throw invalid('legacy service definition did not restore');
        const fence = identityActions.filter(({ actionKind }) => actionKind === 'CREATE');
        if (fence.length !== 1 || fence[0]!.after === null) throw invalid('baseline fence action is invalid');
        removeUtf8RegularFileIfMissingOrExact(fence[0]!.objectRef, Buffer.from(fence[0]!.after).toString('utf8'));
        current = this.store.compareAndSwap(current.launcherControl.storeRevision, controlLock, (value) => ({
          ...value,
          launcherControl: {
            ...value.launcherControl,
            storeRevision: value.launcherControl.storeRevision + 1,
            operationalHealth: 'HEALTHY',
            launcherView: null,
            operationControl: {
              operationId: operation.operationId,
              kindToken: 'BASELINE_ADOPT',
              status: 'ROLLED_BACK',
              updatedAtMs: Date.now(),
            },
          },
          coordinatorPayload: {
            ...value.coordinatorPayload,
            serviceRef: {
              ...value.coordinatorPayload.serviceRef!,
              definitionDigest: digest(Buffer.from(oldDefinition, 'utf8')),
            },
            externalAssets: null,
            externalEffects: oldEffects,
          },
        }));
      }
      removeLifecycleOperationArtifact({
        descriptor: operation.phasePayload.operationArtifact,
        operationId: operation.operationId,
        kind: 'BASELINE_ADOPT',
        operationsRoot: current.coordinatorPayload.roots.operationsRoot,
      });
      this.store.removeExact(current.launcherControl.storeRevision, controlLock);
      restartLegacy = true;
    } finally {
      if (controlLock?.isHeld()) controlLock.release();
      if (legacyInstallerLock.isHeld()) legacyInstallerLock.release();
      if (legacyCoreLock.isHeld()) legacyCoreLock.release();
    }
    if (restartLegacy) await this.dependencies.launcher.kickstart();
  }

  private finalizeSuccess(current: CurrentInstallationLifecyclePayload, controlLock: ReturnType<typeof acquireInstallationLifecycleLock>): void {
    const operation = current.coordinatorPayload.currentOperation;
    if (operation?.kind !== 'BASELINE_ADOPT' || operation.phasePayload.phase !== 'FINALIZING' || operation.phasePayload.operationArtifact === null)
      throw invalid('baseline finalization context is invalid');
    removeLifecycleOperationArtifact({
      descriptor: operation.phasePayload.operationArtifact,
      operationId: operation.operationId,
      kind: 'BASELINE_ADOPT',
      operationsRoot: join(this.layout.controlRoot, 'operations'),
    });
    this.store.compareAndSwap(current.launcherControl.storeRevision, controlLock, (value) => {
      const finalStoreRevision = value.launcherControl.storeRevision + 1;
      return {
        ...value,
        launcherControl: {
          ...value.launcherControl,
          storeRevision: finalStoreRevision,
          applicationBarrier: {
            mode: 'OPEN',
            revision: value.launcherControl.applicationBarrier.revision + 1,
            reason: 'BASELINE_ADOPTED',
            sinceMs: Date.now(),
          },
          operationControl: null,
          operationalHealth: 'HEALTHY',
          launcherView: null,
        },
        coordinatorPayload: {
          ...value.coordinatorPayload,
          currentOperation: null,
          terminalReceipts: appendLifecycleTerminalReceipt(value.coordinatorPayload.terminalReceipts, {
            schema: 'LIFECYCLE_TERMINAL_RECEIPT_V1',
            operationId: operation.operationId,
            kind: 'BASELINE_ADOPT',
            outcome: 'COMPLETED',
            completedAtMs: Date.now(),
            finalStoreRevision,
            summaryCode: 'BASELINE_ADOPTED',
          }),
        },
      };
    });
  }

  private advance(
    current: CurrentInstallationLifecyclePayload,
    baton: ReturnType<typeof acquireInstallationLifecycleLock>,
    operationId: string,
    phase: Extract<NonNullable<InstallationLifecyclePayload['coordinatorPayload']['currentOperation']>, { kind: 'BASELINE_ADOPT' }>['phasePayload']['phase'],
    patch?:
      | ((
          value: CurrentInstallationLifecyclePayload,
          operation: Extract<NonNullable<CurrentInstallationLifecyclePayload['coordinatorPayload']['currentOperation']>, { kind: 'BASELINE_ADOPT' }>,
        ) => unknown)
      | undefined,
  ): CurrentInstallationLifecyclePayload {
    return this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
      const operation = value.coordinatorPayload.currentOperation;
      if (operation?.kind !== 'BASELINE_ADOPT' || operation.operationId !== operationId) throw invalid('baseline operation changed');
      const base = parseCurrentInstallationLifecyclePayload(
        patch?.(value, operation) ?? {
          ...value,
          coordinatorPayload: {
            ...value.coordinatorPayload,
            currentOperation: {
              ...operation,
              phasePayload: { ...operation.phasePayload, phase },
            },
          },
        },
      );
      return {
        ...base,
        launcherControl: {
          ...base.launcherControl,
          storeRevision: value.launcherControl.storeRevision + 1,
          operationControl: { operationId, kindToken: 'BASELINE_ADOPT', status: 'RUNNING', updatedAtMs: Date.now() },
        },
      };
    });
  }
}
