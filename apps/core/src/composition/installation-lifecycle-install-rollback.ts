import { opendirSync } from 'node:fs';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { rootIdentityV1 } from './root-identity-v1.js';
import { type InstallContainerState } from './installation-owned-preparation-contract.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import type { CoreServiceController } from '@sapilume/agent-connector-bridge/core-service';
import type { InstallationCredentialStore } from '../platform/platform-adapter.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { removeExternalAssets } from './external-asset-inventory.js';
import type { InstallLayout } from './install-layout.js';
import { stableCoreServiceDescriptor } from './install-layout.js';
import {
  ActivePairSchema,
  type CurrentInstallationLifecyclePayload,
  type InstallationLifecyclePayload,
  InstallationStateSchema,
} from './installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { runArtifactDeletionWithProgress } from './lifecycle-artifact-deletion-progress.js';
import { sha256Bytes } from './lifecycle-artifact-entry.js';
import type { LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import { decodeInstallExternalEffectApplyPlan, decodeInstallOwnedActions } from './lifecycle-install-artifact.js';
import { readLifecycleActionPlan, readLifecycleOperationFacts, removeLifecycleOperationArtifact } from './lifecycle-operation-artifact.js';
import {
  inspectInstallOwnedContainers,
  removeInstallOwnedContainer,
  removeInstallInitialLog,
  removeLifecycleDataGeneration,
  removeLifecycleExecutable,
  removeLifecycleStableLauncher,
  removeLifecycleStableRuntime,
} from './lifecycle-owned-artifact-cleanup.js';
import { appendLifecycleTerminalReceipt } from './lifecycle-terminal-receipts.js';
import { nativeLockDurability } from './native-lock-durability.js';

const invalid = (detail: string): Error => new Error(`INSTALLATION_LIFECYCLE_INSTALL_ROLLBACK_INVALID: ${detail}`);

function same(left: unknown, right: unknown): boolean {
  return canonicalJsonScj1(left, invalid) === canonicalJsonScj1(right, invalid);
}

function sha256State(value: unknown): string {
  return sha256Bytes(Buffer.from(canonicalJsonScj1(value, invalid), 'utf8'));
}

/** Reverses only the exact INSTALL facts frozen before its first native mutation. */
export class InstallationLifecycleInstallRollback {
  private readonly store: InstallationLifecycleStore;

  constructor(
    private readonly layout: InstallLayout,
    private readonly dependencies: {
      readonly launcher: CoreServiceController;
      readonly credentials: InstallationCredentialStore;
      readonly externalEffects: LifecycleExternalEffectRegistry;
    },
  ) {
    this.store = new InstallationLifecycleStore(layout.lifecycleStorePath);
  }

  async execute(): Promise<void> {
    const descriptor = stableCoreServiceDescriptor(this.layout);
    const expectedDefinition = this.dependencies.launcher.renderDefinition(descriptor);
    const installed = this.dependencies.launcher.readInstalledDefinition();
    if (installed !== null && installed !== expectedDefinition) throw invalid('foreign service definition blocks rollback');
    if (installed !== null) {
      await this.dependencies.launcher.unload(descriptor);
      if ((await this.dependencies.launcher.loadedPid()) !== null) throw invalid('stable Core remained loaded during rollback');
      await this.dependencies.launcher.uninstall(descriptor);
      if (this.dependencies.launcher.readInstalledDefinition() !== null) throw invalid('stable service definition remained during rollback');
    }

    const baton = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      let current = this.store.read();
      const operation = current?.coordinatorPayload.currentOperation;
      if (current === null || operation?.kind !== 'INSTALL' || operation.phasePayload.operationArtifact === null) {
        throw invalid('recoverable INSTALL operation is absent');
      }
      const initialFresh = operation.phasePayload.installMode === 'FRESH';
      const createsData = operation.phasePayload.installMode !== 'RETAINED_REINSTALL';
      const controlIdentity = rootIdentityV1(this.layout.controlRoot, invalid);
      if (current.launcherControl.operationControl?.status === 'ROLLED_BACK') {
        removeLifecycleOperationArtifact({
          descriptor: operation.phasePayload.operationArtifact,
          operationId: operation.operationId,
          kind: 'INSTALL',
          operationsRoot: current.coordinatorPayload.roots.operationsRoot,
        });
        this.finishOperationsParent(operation.phasePayload.rollbackOperationsParent);
        if (initialFresh) {
          this.assertFreshRollbackRemainder(baton);
          this.store.removeExact(current.launcherControl.storeRevision, baton);
        } else {
          this.finalizeReinstall(current, baton);
        }
        return;
      }
      if (!['QUARANTINE_READY', 'RESTART_VERIFYING'].includes(operation.phasePayload.phase)) {
        throw invalid(`INSTALL phase ${operation.phasePayload.phase} cannot roll back`);
      }
      const facts = readLifecycleOperationFacts({
        descriptor: operation.phasePayload.operationArtifact,
        operationId: operation.operationId,
        kind: 'INSTALL',
        operationsRoot: current.coordinatorPayload.roots.operationsRoot,
      });
      const pair = ActivePairSchema.parse(facts['targetPair']);
      if (operation.phasePayload.targetPairRef?.pairId !== pair.pairId) throw invalid('target pair ref differs from rollback facts');
      const actions = readLifecycleActionPlan({
        descriptor: operation.phasePayload.operationArtifact,
        operationId: operation.operationId,
        kind: 'INSTALL',
        operationsRoot: current.coordinatorPayload.roots.operationsRoot,
        planRef: facts['cleanupPlanRef'],
      });
      const ownership = decodeInstallOwnedActions(actions, this.layout, pair.platform);
      inspectInstallOwnedContainers(this.layout, ownership.containers);
      const ownedParent = (key: InstallContainerState['key']) => ownership.containers.find((entry) => entry.key === key);
      const sourceActions = actions.filter(
        ({ ownerKind, objectRef }) => ownerKind === 'IDENTITY' && objectRef === `${this.layout.lifecycleStorePath}#installationState`,
      );
      if (
        initialFresh !== (sourceActions.length === 0) ||
        (!initialFresh && (sourceActions.length !== 1 || sourceActions[0]!.before === null || sourceActions[0]!.after === null))
      ) {
        throw invalid('source installation state action is invalid');
      }
      const sourceState = initialFresh
        ? null
        : InstallationStateSchema.parse(parseCanonicalJsonScj1(Buffer.from(sourceActions[0]!.before!).toString('utf8'), invalid));
      const plannedTargetState = initialFresh
        ? null
        : InstallationStateSchema.parse(parseCanonicalJsonScj1(Buffer.from(sourceActions[0]!.after!).toString('utf8'), invalid));
      if (
        (sourceState !== null && operation.phasePayload.sourceStateRef?.stateSha256 !== sha256State(sourceState)) ||
        (plannedTargetState !== null &&
          !same(plannedTargetState, {
            mode: 'ACTIVE',
            activePair: pair,
            retainedDataGeneration: null,
          })) ||
        (operation.phasePayload.installMode === 'RETAINED_REINSTALL'
          ? sourceState?.mode !== 'UNINSTALLED_DATA_RETAINED'
          : operation.phasePayload.installMode === 'FRESH_REINSTALL'
            ? sourceState?.mode !== 'UNINSTALLED_DATA_DELETED'
            : sourceState !== null)
      ) {
        throw invalid('source installation state differs from the INSTALL phase');
      }
      const context = { installationId: current.launcherControl.installationId };
      await this.dependencies.externalEffects.rollbackPreparedPlan(decodeInstallExternalEffectApplyPlan(actions), context);

      const credentialRefs = facts['createdCredentialRefs'];
      if (!Array.isArray(credentialRefs)) throw invalid('created credential refs are invalid');
      for (const value of credentialRefs) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('created credential ref is invalid');
        const ref = value as Record<string, unknown>;
        if (typeof ref['service'] !== 'string' || typeof ref['account'] !== 'string') throw invalid('created credential ref fields are invalid');
        await this.dependencies.credentials.delete(ref['service'], ref['account']);
        if ((await this.dependencies.credentials.inspect(ref['service'], ref['account'])).presence !== 'ABSENT') {
          throw invalid('created credential remained after rollback');
        }
      }

      const assets = actions.filter(({ ownerKind }) => ownerKind === 'EXTERNAL_ASSET');
      if (assets.length !== 1 || assets[0]!.actionKind !== 'CREATE' || assets[0]!.after === null) {
        throw invalid('external asset cleanup action is invalid');
      }
      const assetDescriptor = parseCanonicalJsonScj1(Buffer.from(assets[0]!.after).toString('utf8'), invalid) as NonNullable<
        InstallationLifecyclePayload['coordinatorPayload']['externalAssets']
      >;
      current = runArtifactDeletionWithProgress({
        store: this.store,
        current,
        baton,
        kind: 'INSTALL',
        objectRef: assetDescriptor.root,
        inventorySha256: assetDescriptor.inventoryDigest,
        remove: (progress) => removeExternalAssets(assetDescriptor, this.layout, progress, controlIdentity),
      });

      const executable = actions.filter(({ ownerKind, objectRef }) => ownerKind === 'EXECUTABLE' && objectRef === pair.executableRoot);
      if (executable.length !== 1 || executable[0]!.after === null) throw invalid('executable cleanup action is invalid');
      current = runArtifactDeletionWithProgress({
        store: this.store,
        current,
        baton,
        kind: 'INSTALL',
        objectRef: pair.executableRoot,
        inventoryBytes: executable[0]!.after,
        remove: (progress) => removeLifecycleExecutable(pair, executable[0]!.after!, this.layout, progress, ownedParent('EXECUTABLE_PARENT')),
      });

      const runtime = actions.filter(({ ownerKind, objectRef }) => ownerKind === 'EXECUTABLE' && objectRef === current!.launcherControl.stableRuntime.root);
      if (initialFresh) {
        if (runtime.length !== 1 || runtime[0]!.after === null) throw invalid('stable runtime cleanup action is invalid');
        const stableRuntime = current.launcherControl.stableRuntime;
        current = runArtifactDeletionWithProgress({
          store: this.store,
          current,
          baton,
          kind: 'INSTALL',
          objectRef: stableRuntime.root,
          inventoryBytes: runtime[0]!.after,
          remove: (progress) => removeLifecycleStableRuntime(stableRuntime, runtime[0]!.after!, progress, ownedParent('RUNTIME_PARENT')),
        });
        const launcher = actions.filter(({ ownerKind, objectRef }) => ownerKind === 'EXECUTABLE' && objectRef === current!.launcherControl.stableLauncher.path);
        if (launcher.length !== 1 || launcher[0]!.after === null) throw invalid('stable launcher cleanup action is invalid');
        removeLifecycleStableLauncher(current.launcherControl.stableLauncher.path, launcher[0]!.after, ownedParent('LAUNCHER_PARENT'));
      } else if (runtime.length !== 0) {
        throw invalid('retained reinstall attempted to own the stable runtime');
      }

      const data = actions.filter(({ ownerKind }) => ownerKind === 'DATA');
      if (createsData) {
        if (data.length !== 1 || data[0]!.objectRef !== pair.dataDir) throw invalid('fresh data cleanup action is invalid');
        removeLifecycleDataGeneration(pair, this.layout);
      } else if (data.length !== 0) {
        throw invalid('retained reinstall attempted to own retained data');
      }

      for (const log of ownership.initialLogs) removeInstallInitialLog(this.layout, log, ownedParent('LOGS_PARENT'));
      for (const container of [...ownership.containers].reverse()) {
        if (container.key !== 'OPERATIONS_PARENT') removeInstallOwnedContainer(this.layout, container);
      }
      const operationsParent = ownedParent('OPERATIONS_PARENT') ?? null;
      current = this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
        const latestOperation = value.coordinatorPayload.currentOperation;
        if (latestOperation?.kind !== 'INSTALL' || latestOperation.operationId !== operation.operationId) throw invalid('rollback operation changed');
        return {
          ...value,
          launcherControl: {
            ...value.launcherControl,
            storeRevision: value.launcherControl.storeRevision + 1,
            operationalHealth: 'HEALTHY',
            applicationBarrier: {
              ...value.launcherControl.applicationBarrier,
              mode: 'CLOSED',
              reason: 'INSTALL_ROLLED_BACK',
              sinceMs: Date.now(),
            },
            activePairRevision: initialFresh
              ? value.launcherControl.activePairRevision
              : (value.launcherControl.launcherView?.baseActivePairRevision ?? value.launcherControl.activePairRevision - 1) + 2,
            installationState: sourceState ?? value.launcherControl.installationState,
            launcherView: null,
            operationControl: {
              operationId: operation.operationId,
              kindToken: 'INSTALL',
              status: 'ROLLED_BACK',
              updatedAtMs: Date.now(),
            },
          },
          coordinatorPayload: {
            ...value.coordinatorPayload,
            serviceRef: null,
            credentialRefs: [],
            externalAssets: null,
            externalEffects: [],
            currentOperation: {
              ...operation,
              phasePayload: {
                ...operation.phasePayload,
                ...latestOperation.phasePayload,
                rollbackOperationsParent: operationsParent,
              },
            },
          },
        };
      });
      removeLifecycleOperationArtifact({
        descriptor: operation.phasePayload.operationArtifact,
        operationId: operation.operationId,
        kind: 'INSTALL',
        operationsRoot: current.coordinatorPayload.roots.operationsRoot,
      });
      this.finishOperationsParent(operationsParent);
      if (initialFresh) {
        this.assertFreshRollbackRemainder(baton);
        this.store.removeExact(current.launcherControl.storeRevision, baton);
      } else this.finalizeReinstall(current, baton);
    } catch (error) {
      cleanupAndRethrow(error, 'lifecycle operation and lock release failed', [() => baton.release()]);
    } finally {
      baton.release();
    }
  }

  private finishOperationsParent(parent: InstallContainerState | null | undefined): void {
    if (parent === null || parent === undefined) return;
    inspectInstallOwnedContainers(this.layout, [parent]);
    removeInstallOwnedContainer(this.layout, parent);
  }

  private assertFreshRollbackRemainder(baton: ReturnType<typeof acquireInstallationLifecycleLock>): void {
    const directory = opendirSync(this.layout.installationRoot, { bufferSize: 2 });
    try {
      const entry = directory.readSync();
      if (entry?.name !== 'control' || !entry.isDirectory() || directory.readSync() !== null) {
        throw invalid('fresh rollback retains an unowned installation entry');
      }
    } finally {
      directory.closeSync();
    }
    baton.assertOnlyAdministrativeEntries(secureNativeFiles.describeOwnerOnlyRegularFile(this.layout.lifecycleStorePath, true));
  }

  private finalizeReinstall(current: CurrentInstallationLifecyclePayload, baton: ReturnType<typeof acquireInstallationLifecycleLock>): void {
    const operation = current.coordinatorPayload.currentOperation;
    if (
      operation?.kind !== 'INSTALL' ||
      operation.phasePayload.installMode === 'FRESH' ||
      current.launcherControl.operationControl?.status !== 'ROLLED_BACK' ||
      (operation.phasePayload.installMode === 'RETAINED_REINSTALL'
        ? current.launcherControl.installationState.mode !== 'UNINSTALLED_DATA_RETAINED'
        : current.launcherControl.installationState.mode !== 'UNINSTALLED_DATA_DELETED')
    ) {
      throw invalid('reinstall rollback finalization context is invalid');
    }
    this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
      const finalStoreRevision = value.launcherControl.storeRevision + 1;
      return {
        ...value,
        launcherControl: { ...value.launcherControl, storeRevision: finalStoreRevision, operationControl: null },
        coordinatorPayload: {
          ...value.coordinatorPayload,
          currentOperation: null,
          terminalReceipts: appendLifecycleTerminalReceipt(value.coordinatorPayload.terminalReceipts, {
            schema: 'LIFECYCLE_TERMINAL_RECEIPT_V1',
            operationId: operation.operationId,
            kind: 'INSTALL',
            outcome: 'ROLLED_BACK',
            completedAtMs: Date.now(),
            finalStoreRevision,
            summaryCode: operation.phasePayload.installMode === 'RETAINED_REINSTALL' ? 'RETAINED_REINSTALL_ROLLED_BACK' : 'FRESH_REINSTALL_ROLLED_BACK',
          }),
        },
      };
    });
  }
}
