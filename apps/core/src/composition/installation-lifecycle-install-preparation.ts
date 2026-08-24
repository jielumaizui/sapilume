import { randomUUID } from 'node:crypto';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { installationBootstrapCredentialAccountV2 } from '@sapilume/contracts/credential-account';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import type { InstallLayout } from './install-layout.js';
import { stableCoreServiceDescriptor } from './install-layout.js';
import type { InstallationArtifactMaterializer } from './installation-artifact-materializer.js';
import type { CurrentInstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { createInitialInstallationPayload } from './lifecycle-install-artifact.js';
import { scj1Bytes, sha256Bytes } from './lifecycle-artifact-entry.js';

const invalid = (detail: string): Error => new Error(`INSTALLATION_LIFECYCLE_INSTALL_PREPARATION_INVALID: ${detail}`);
const scj1 = (value: unknown): Buffer => scj1Bytes(value, invalid);

export interface PreparedInstallTransition {
  readonly operationId: string;
  readonly descriptor: CoreServiceDescriptor;
  readonly definitionBytes: Buffer;
  readonly definitionDigest: string;
  readonly prepared: ReturnType<InstallationArtifactMaterializer['prepare']>;
  readonly installMode: 'FRESH' | 'RETAINED_REINSTALL' | 'FRESH_REINSTALL';
  readonly sourceStateRef: { readonly storeRevision: number; readonly stateSha256: string } | null;
  readonly sourceInstallationState: CurrentInstallationLifecyclePayload['launcherControl']['installationState'] | null;
  readonly credentialRefs: readonly { readonly service: string; readonly account: string }[];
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

  beginFresh(baton: InstallationLifecycleLockBaton): PreparedInstallTransition {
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

  beginRetained(baton: InstallationLifecycleLockBaton, initial: CurrentInstallationLifecyclePayload): PreparedInstallTransition {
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

  beginFreshReinstall(baton: InstallationLifecycleLockBaton, initial: CurrentInstallationLifecyclePayload): PreparedInstallTransition {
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

  resume(baton: InstallationLifecycleLockBaton): PreparedInstallTransition {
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
    };
    const prepared =
      installOperation.phasePayload.installMode === 'FRESH'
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
                retained: sourceState.retainedDataGeneration,
              });
            })();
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
    };
  }
}
