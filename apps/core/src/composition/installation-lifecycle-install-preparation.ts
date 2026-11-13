import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { secureNativeFiles, type NativeDirectoryIdentity } from '@sapilume/agent-connector-bridge/secure-native-files';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { installationBootstrapCredentialAccountV2 } from '@sapilume/contracts/credential-account';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { installContainerPath, installLogPath, type InstallLayout } from './install-layout.js';
import { stableCoreServiceDescriptor } from './install-layout.js';
import type { InstallationArtifactMaterializer } from './installation-artifact-materializer.js';
import type { CurrentInstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { createInitialInstallationPayload, decodeInstallOwnedActions } from './lifecycle-install-artifact.js';
import { discoverLifecycleOperationArtifact, readLifecycleActionPlan, readLifecycleOperationFacts } from './lifecycle-operation-artifact.js';
import { ownerOnlyDirectoryIdentity } from './fs-target-discipline.js';
import { scj1Bytes, sha256Bytes } from './lifecycle-artifact-entry.js';
import {
  INSTALL_CONTAINER_KEYS,
  INSTALL_LOG_STREAMS,
  type InstallContainerKey,
  type InstallLogStream,
  type InstallMaterializationParents,
  type InstallOwnedPreparation,
} from './installation-owned-preparation-contract.js';
import { rootIdentityV1, verifyRootIdentityV1, type RootIdentityV1 } from './root-identity-v1.js';

const invalid = (detail: string): Error => new Error(`INSTALLATION_LIFECYCLE_INSTALL_PREPARATION_INVALID: ${detail}`);
const scj1 = (value: unknown): Buffer => scj1Bytes(value, invalid);

export interface PreparedInstallTransition {
  readonly operationId: string;
  readonly descriptor: CoreServiceDescriptor;
  readonly definitionBytes: Buffer;
  readonly definitionDigest: string;
  readonly prepared: Awaited<ReturnType<InstallationArtifactMaterializer['prepare']>>;
  readonly installMode: 'FRESH' | 'RETAINED_REINSTALL' | 'FRESH_REINSTALL';
  readonly sourceStateRef: { readonly storeRevision: number; readonly stateSha256: string } | null;
  readonly sourceInstallationState: CurrentInstallationLifecyclePayload['launcherControl']['installationState'] | null;
  readonly credentialRefs: readonly { readonly service: string; readonly account: string }[];
  readonly ownedPreparation: InstallOwnedPreparation | undefined;
  readonly preparedParents: InstallMaterializationParents;
}

function compareCredentialRef(left: { service: string; account: string }, right: { service: string; account: string }): number {
  return Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)) || Buffer.compare(Buffer.from(left.account), Buffer.from(right.account));
}

/** Owns INSTALL PREPARING -> MATERIALIZED for fresh, retained and crash resume. */
export class InstallationLifecycleInstallPreparation {
  private readonly store: InstallationLifecycleStore;

  constructor(
    private readonly layout: InstallLayout,
    private readonly dependencies: {
      readonly launcher: CoreServiceController;
      readonly materializer: InstallationArtifactMaterializer;
      readonly controlCenterPort: number;
    },
  ) {
    this.store = new InstallationLifecycleStore(layout.lifecycleStorePath);
  }

  private preparationState() {
    const current = this.store.read();
    const operation = current?.coordinatorPayload.currentOperation;
    if (
      current === null ||
      operation?.kind !== 'INSTALL' ||
      !['PREPARING', 'MATERIALIZED'].includes(operation.phasePayload.phase) ||
      operation.phasePayload.operationArtifact !== null
    ) {
      throw invalid('owned preparation requires the original unbound INSTALL phase');
    }
    const ownership: InstallOwnedPreparation = operation.phasePayload.ownedPreparation ?? {
      schema: 'INSTALL_OWNED_PREPARATION_V1',
      containers: [],
      initialLogs: [],
    };
    return { current, operation, ownership };
  }

  private changePreparation(baton: InstallationLifecycleLockBaton, change: (ownership: InstallOwnedPreparation) => InstallOwnedPreparation): void {
    const { current, operation, ownership } = this.preparationState();
    const next = change(ownership);
    this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => ({
      ...value,
      launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
      coordinatorPayload: {
        ...value.coordinatorPayload,
        currentOperation: { ...operation, phasePayload: { ...operation.phasePayload, ownedPreparation: next } },
      },
    }));
  }

  private existingContainer(path: string): NativeDirectoryIdentity | null {
    try {
      return secureNativeFiles.describeDirectory(path, true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  private prepareContainer(key: InstallContainerKey, baton: InstallationLifecycleLockBaton): RootIdentityV1 {
    const path = installContainerPath(this.layout, key);
    const parentPath = dirname(path);
    const parent = secureNativeFiles.describeDirectory(parentPath, key !== 'GENERATIONS');
    let intent = this.preparationState().ownership.containers.find((entry) => entry.key === key);
    if (intent === undefined) {
      const existing = this.existingContainer(path);
      if (existing !== null) {
        const identity = rootIdentityV1(path, invalid);
        if (existing.dev !== BigInt(identity.deviceIdDecimal) || existing.ino !== BigInt(identity.inodeDecimal)) throw invalid('existing container changed');
        return identity;
      }
      const parentIdentity = rootIdentityV1(parentPath, invalid);
      this.changePreparation(baton, (ownership) => ({
        ...ownership,
        containers: [...ownership.containers, { key, parentIdentity, createdIdentity: null }],
      }));
      intent = this.preparationState().ownership.containers.find((entry) => entry.key === key)!;
    }
    const verifiedParent = verifyRootIdentityV1(parentPath, intent.parentIdentity, invalid);
    if (parent.dev !== BigInt(verifiedParent.deviceIdDecimal) || parent.ino !== BigInt(verifiedParent.inodeDecimal)) throw invalid('container parent changed');
    if (intent.createdIdentity !== null) {
      this.existingContainer(path);
      return verifyRootIdentityV1(path, intent.createdIdentity, invalid);
    }
    const unacknowledged = this.existingContainer(path);
    if (unacknowledged !== null) {
      if (secureNativeFiles.ownerOnlyDirectoryEntries(path, 1).length !== 0) throw invalid(`unacknowledged ${key} container is not empty`);
      secureNativeFiles.removeOwnerOnlyDirectory(path, unacknowledged.dev, unacknowledged.ino, parent.dev, parent.ino);
    }
    const created = secureNativeFiles.createOwnerOnlyDirectory(parentPath, parent.dev, parent.ino, basename(path), key !== 'GENERATIONS');
    secureNativeFiles.syncDirectory(created.path);
    const observed = secureNativeFiles.describeDirectory(path, true);
    if (observed.dev !== created.dev || observed.ino !== created.ino) throw invalid(`${key} container changed before its identity was persisted`);
    const createdIdentity = rootIdentityV1(path, invalid);
    if (created.dev !== BigInt(createdIdentity.deviceIdDecimal) || created.ino !== BigInt(createdIdentity.inodeDecimal)) {
      throw invalid(`${key} created identity changed before persistence`);
    }
    this.changePreparation(baton, (ownership) => ({
      ...ownership,
      containers: ownership.containers.map((entry) => (entry.key === key ? { ...entry, createdIdentity } : entry)),
    }));
    return createdIdentity;
  }

  private prepareInitialLog(stream: InstallLogStream, baton: InstallationLifecycleLockBaton): void {
    const path = installLogPath(this.layout, stream);
    const logsPath = installContainerPath(this.layout, 'LOGS_PARENT');
    const parent = secureNativeFiles.describeDirectory(logsPath, true);
    let intent = this.preparationState().ownership.initialLogs.find((entry) => entry.stream === stream);
    let existing: ReturnType<typeof secureNativeFiles.describeOwnerOnlyRegularFile> | null = null;
    try {
      existing = secureNativeFiles.describeOwnerOnlyRegularFile(path, true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (intent === undefined) {
      if (existing !== null) return;
      const logsRootIdentity = rootIdentityV1(logsPath, invalid);
      this.changePreparation(baton, (ownership) => ({
        ...ownership,
        initialLogs: [...ownership.initialLogs, { stream, logsRootIdentity, createdIdentity: null }],
      }));
      intent = this.preparationState().ownership.initialLogs.find((entry) => entry.stream === stream)!;
    }
    const verifiedParent = verifyRootIdentityV1(logsPath, intent.logsRootIdentity, invalid);
    if (parent.dev !== BigInt(verifiedParent.deviceIdDecimal) || parent.ino !== BigInt(verifiedParent.inodeDecimal)) throw invalid('log parent changed');
    if (intent.createdIdentity !== null) {
      if (existing === null || existing.ino.toString() !== intent.createdIdentity.inodeDecimal) throw invalid(`initial ${stream} log identity changed`);
      return;
    }
    // An unacknowledged file is not the empty-directory exception, even at zero bytes.
    if (existing !== null) throw invalid(`initial ${stream} log exists without a persisted creation identity`);
    const descriptor = secureNativeFiles.createOwnerOnlyRegularFile(parent.path, parent.dev, parent.ino, basename(path));
    try {
      const opened = fstatSync(descriptor, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.size !== 0n) throw invalid(`initial ${stream} descriptor is not one empty regular file`);
      fsyncSync(descriptor);
      secureNativeFiles.syncDirectory(parent.path);
      const verified = secureNativeFiles.describeOwnerOnlyRegularFile(path, true);
      const stillOpen = fstatSync(descriptor, { bigint: true });
      if (
        verified.dev !== opened.dev ||
        verified.ino !== opened.ino ||
        stillOpen.dev !== opened.dev ||
        stillOpen.ino !== opened.ino ||
        stillOpen.nlink !== 1n
      ) {
        throw invalid(`initial ${stream} log changed before its identity was persisted`);
      }
      const createdIdentity = { platform: 'darwin' as const, deviceIdDecimal: verified.dev.toString(), inodeDecimal: verified.ino.toString() };
      this.changePreparation(baton, (ownership) => ({
        ...ownership,
        initialLogs: ownership.initialLogs.map((entry) => (entry.stream === stream ? { ...entry, createdIdentity } : entry)),
      }));
    } catch (error) {
      cleanupAndRethrow(error, 'initial INSTALL log preparation and descriptor close failed', [() => closeSync(descriptor)]);
    }
    closeSync(descriptor);
  }

  private prepareOwnedPaths(baton: InstallationLifecycleLockBaton): InstallMaterializationParents {
    const { current, operation } = this.preparationState();
    // The historical publish-before-Store window already froze the complete cleanup denominator.
    if (operation.phasePayload.phase === 'MATERIALIZED' && operation.phasePayload.ownedPreparation === undefined) {
      const context = {
        operationId: operation.operationId,
        kind: 'INSTALL' as const,
        operationsRoot: current.coordinatorPayload.roots.operationsRoot,
        platform: current.launcherControl.stableRuntime.platform,
      };
      const descriptor = discoverLifecycleOperationArtifact(context);
      if (descriptor !== null) {
        const facts = readLifecycleOperationFacts({ ...context, descriptor });
        const actions = readLifecycleActionPlan({ ...context, descriptor, planRef: facts['cleanupPlanRef'] });
        const owned = decodeInstallOwnedActions(actions, this.layout, context.platform);
        if (owned.containers.length !== 0 || owned.initialLogs.length !== 0) throw invalid('published ownership has no preparation source');
        const existing = (path: string): RootIdentityV1 => {
          const identity = rootIdentityV1(path, invalid);
          ownerOnlyDirectoryIdentity(path, invalid, identity);
          return identity;
        };
        return {
          control: existing(this.layout.controlRoot),
          executable: existing(installContainerPath(this.layout, 'EXECUTABLE_PARENT')),
          data: existing(installContainerPath(this.layout, 'DATA_PARENT')),
          runtime: existing(installContainerPath(this.layout, 'RUNTIME_PARENT')),
          launcher: existing(installContainerPath(this.layout, 'LAUNCHER_PARENT')),
          operations: existing(installContainerPath(this.layout, 'OPERATIONS_PARENT')),
        };
      }
    }
    if (operation.phasePayload.ownedPreparation === undefined) this.changePreparation(baton, (ownership) => ownership);
    const platform = current.launcherControl.stableRuntime.platform;
    const parents = new Map<InstallContainerKey, RootIdentityV1>();
    for (const key of INSTALL_CONTAINER_KEYS) {
      if (key === 'LOGS_PARENT' && platform !== 'darwin') continue;
      parents.set(key, this.prepareContainer(key, baton));
    }
    if (platform === 'darwin') for (const stream of INSTALL_LOG_STREAMS) this.prepareInitialLog(stream, baton);
    return {
      control: rootIdentityV1(this.layout.controlRoot, invalid),
      executable: parents.get('EXECUTABLE_PARENT')!,
      data: parents.get('DATA_PARENT')!,
      runtime: parents.get('RUNTIME_PARENT')!,
      launcher: parents.get('LAUNCHER_PARENT')!,
      operations: parents.get('OPERATIONS_PARENT')!,
    };
  }

  beginFresh(baton: InstallationLifecycleLockBaton): Promise<PreparedInstallTransition> {
    if (this.store.read() !== null) throw invalid('fresh install requires an absent lifecycle store');
    if (this.dependencies.launcher.readInstalledDefinition() !== null) throw invalid('fresh install found an existing Core service');
    const identities = {
      installationId: randomUUID(),
      operationId: randomUUID(),
      pairId: randomUUID(),
      executableGenerationId: randomUUID(),
      dataGenerationId: randomUUID(),
      activePairBindingId: randomUUID().replaceAll('-', ''),
    };
    const descriptor = stableCoreServiceDescriptor(this.layout);
    const definitionBytes = Buffer.from(this.dependencies.launcher.renderDefinition(descriptor), 'utf8');
    this.store.create(
      createInitialInstallationPayload({
        layout: this.layout,
        controlCenterPort: this.dependencies.controlCenterPort,
        installationId: identities.installationId,
        operationId: identities.operationId,
        planned: this.dependencies.materializer.planStable(),
        plannedIdentities: {
          pairId: identities.pairId,
          executableGenerationId: identities.executableGenerationId,
          dataGenerationId: identities.dataGenerationId,
          activePairBindingId: identities.activePairBindingId,
        },
        definitionDigest: sha256Bytes(definitionBytes),
        nowMs: Date.now(),
      }),
      baton,
    );
    return this.resume(baton);
  }

  beginRetained(baton: InstallationLifecycleLockBaton, initial: CurrentInstallationLifecyclePayload): Promise<PreparedInstallTransition> {
    if (initial.launcherControl.installationState.mode !== 'UNINSTALLED_DATA_RETAINED') {
      throw invalid('retained reinstall requires retained data');
    }
    const retained = initial.launcherControl.installationState.retainedDataGeneration;
    const identities = {
      pairId: randomUUID(),
      executableGenerationId: randomUUID(),
      dataGenerationId: retained.dataGenerationId,
      activePairBindingId: retained.activePairBindingId,
    };
    const operationId = randomUUID();
    const sourceStateRef = {
      storeRevision: initial.launcherControl.storeRevision,
      stateSha256: sha256Bytes(scj1(initial.launcherControl.installationState)),
    };
    this.store.compareAndSwap(initial.launcherControl.storeRevision, baton, (current) => ({
      ...current,
      launcherControl: {
        ...current.launcherControl,
        storeRevision: current.launcherControl.storeRevision + 1,
        operationControl: { operationId, kindToken: 'INSTALL', status: 'RUNNING', updatedAtMs: Date.now() },
      },
      coordinatorPayload: {
        ...current.coordinatorPayload,
        currentOperation: {
          operationId,
          kind: 'INSTALL',
          phasePayload: {
            schema: 'INSTALL_PHASE_V1',
            phase: 'PREPARING',
            installMode: 'RETAINED_REINSTALL',
            baseStoreRevision: initial.launcherControl.storeRevision,
            operationArtifact: null,
            sourceStateRef,
            targetPairRef: null,
            serviceDefinitionDigest: null,
            activationReceipt: null,
            plannedIdentities: identities,
          },
        },
      },
    }));
    return this.resume(baton);
  }

  beginFreshReinstall(baton: InstallationLifecycleLockBaton, initial: CurrentInstallationLifecyclePayload): Promise<PreparedInstallTransition> {
    if (initial.launcherControl.installationState.mode !== 'UNINSTALLED_DATA_DELETED') {
      throw invalid('fresh reinstall requires deleted data state');
    }
    const operationId = randomUUID();
    const identities = {
      pairId: randomUUID(),
      executableGenerationId: randomUUID(),
      dataGenerationId: randomUUID(),
      activePairBindingId: randomUUID().replaceAll('-', ''),
    };
    const sourceStateRef = {
      storeRevision: initial.launcherControl.storeRevision,
      stateSha256: sha256Bytes(scj1(initial.launcherControl.installationState)),
    };
    this.store.compareAndSwap(initial.launcherControl.storeRevision, baton, (current) => ({
      ...current,
      launcherControl: {
        ...current.launcherControl,
        storeRevision: current.launcherControl.storeRevision + 1,
        operationControl: { operationId, kindToken: 'INSTALL', status: 'RUNNING', updatedAtMs: Date.now() },
      },
      coordinatorPayload: {
        ...current.coordinatorPayload,
        currentOperation: {
          operationId,
          kind: 'INSTALL',
          phasePayload: {
            schema: 'INSTALL_PHASE_V1',
            phase: 'PREPARING',
            installMode: 'FRESH_REINSTALL',
            baseStoreRevision: initial.launcherControl.storeRevision,
            operationArtifact: null,
            sourceStateRef,
            targetPairRef: null,
            serviceDefinitionDigest: null,
            activationReceipt: null,
            plannedIdentities: identities,
          },
        },
      },
    }));
    return this.resume(baton);
  }

  async resume(baton: InstallationLifecycleLockBaton): Promise<PreparedInstallTransition> {
    const preparedParents = this.prepareOwnedPaths(baton);
    let current = this.store.read();
    let operation = current?.coordinatorPayload.currentOperation;
    if (
      current === null ||
      operation?.kind !== 'INSTALL' ||
      !['PREPARING', 'MATERIALIZED'].includes(operation.phasePayload.phase) ||
      operation.phasePayload.operationArtifact !== null
    )
      throw invalid('recoverable materialization is absent');
    const installOperation = operation;
    const identities = installOperation.phasePayload.plannedIdentities;
    const sourceState = installOperation.phasePayload.installMode === 'FRESH' ? null : current.launcherControl.installationState;
    const freshInput = {
      installationId: current.launcherControl.installationId,
      controlCenterPort: current.launcherControl.controlCenterPort,
      ...identities,
      preparedParents,
    };
    const prepared = await (installOperation.phasePayload.installMode === 'FRESH'
      ? this.dependencies.materializer.prepare(freshInput)
      : installOperation.phasePayload.installMode === 'FRESH_REINSTALL'
        ? (() => {
            if (sourceState?.mode !== 'UNINSTALLED_DATA_DELETED') throw invalid('fresh reinstall source state changed');
            const prepare = this.dependencies.materializer.prepareFreshReinstall;
            if (prepare === undefined) throw invalid('fresh reinstall materializer is absent');
            return prepare.call(this.dependencies.materializer, {
              ...freshInput,
              existingStableLauncher: current.launcherControl.stableLauncher,
            });
          })()
        : (() => {
            if (sourceState?.mode !== 'UNINSTALLED_DATA_RETAINED') throw invalid('retained source state changed');
            return this.dependencies.materializer.prepareRetained({
              pairId: identities.pairId,
              executableGenerationId: identities.executableGenerationId,
              existingStableLauncher: current.launcherControl.stableLauncher,
              preparedParents,
              retained: sourceState.retainedDataGeneration,
            });
          })());
    if (
      canonicalJsonScj1(identities, invalid) !==
      canonicalJsonScj1(
        {
          pairId: prepared.pair.pairId,
          executableGenerationId: prepared.pair.executableGenerationId,
          dataGenerationId: prepared.pair.dataGenerationId,
          activePairBindingId: prepared.pair.activePairBindingId,
        },
        invalid,
      )
    )
      throw invalid('materialization differs from its durable identities');
    const descriptor = stableCoreServiceDescriptor(this.layout);
    const definitionBytes = Buffer.from(this.dependencies.launcher.renderDefinition(descriptor), 'utf8');
    const definitionDigest = sha256Bytes(definitionBytes);
    if (installOperation.phasePayload.phase === 'PREPARING') {
      current = this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => ({
        ...value,
        launcherControl: {
          ...value.launcherControl,
          storeRevision: value.launcherControl.storeRevision + 1,
          stableRuntime: prepared.stableRuntime,
          stableLauncher: prepared.stableLauncher,
          installationState:
            installOperation.phasePayload.installMode === 'FRESH'
              ? { mode: 'ACTIVE', activePair: prepared.pair, retainedDataGeneration: null }
              : value.launcherControl.installationState,
        },
        coordinatorPayload: {
          ...value.coordinatorPayload,
          currentOperation: {
            ...installOperation,
            phasePayload: {
              ...installOperation.phasePayload,
              phase: 'MATERIALIZED',
              targetPairRef: { pairId: prepared.pair.pairId, pairSha256: sha256Bytes(scj1(prepared.pair)) },
              serviceDefinitionDigest: definitionDigest,
            },
          },
        },
      }));
      operation = current.coordinatorPayload.currentOperation;
    }
    if (operation?.kind !== 'INSTALL' || operation.phasePayload.serviceDefinitionDigest !== definitionDigest) {
      throw invalid('materialized service definition changed');
    }
    const account = installationBootstrapCredentialAccountV2(current.launcherControl.installationId);
    const credentialRefs = [
      { service: CONTROL_CENTER_BOOTSTRAP_SERVICE, account },
      { service: CONNECTOR_BOOTSTRAP_SERVICE, account },
    ].sort(compareCredentialRef);
    return {
      operationId: operation.operationId,
      descriptor,
      definitionBytes,
      definitionDigest,
      prepared,
      installMode: operation.phasePayload.installMode,
      sourceStateRef: operation.phasePayload.sourceStateRef,
      sourceInstallationState: sourceState,
      credentialRefs,
      ownedPreparation: operation.phasePayload.ownedPreparation,
      preparedParents,
    };
  }
}
