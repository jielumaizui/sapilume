import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { CoreServiceController } from '@sapilume/agent-connector-bridge/core-service';
import type { InstallationCredentialStore } from '../platform/platform-adapter.js';
import { openDatabase } from './database-platform-policy.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { RetainedUninstallRepository } from '../adapters/sqlite/retained-uninstall-repository.js';
import { parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';
import { removeExternalAssets } from './external-asset-inventory.js';
import type { InstallLayout } from './install-layout.js';
import { stableCoreServiceDescriptor } from './install-layout.js';
import {
  CredentialRefSchema,
  ExternalAssetsSchema,
  ExternalEffectSchema,
  InstallationStateSchema,
  type InstallationLifecyclePayload,
  type CurrentInstallationLifecyclePayload,
  parseCurrentInstallationLifecyclePayload,
} from './installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { runArtifactDeletionWithProgress } from './lifecycle-artifact-deletion-progress.js';
import { buildLifecycleActionPlan, credentialPresenceState, lifecycleStateBytes } from './lifecycle-action-plan.js';
import { lifecycleArtifactEntry, lifecycleArtifactEntryRef, scj1Bytes, sha256Bytes } from './lifecycle-artifact-entry.js';
import type { LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';
import {
  publishLifecycleOperationArtifact,
  readLifecycleActionPlan,
  readLifecycleOperationFacts,
  removeLifecycleOperationArtifact,
} from './lifecycle-operation-artifact.js';
import { removeLifecycleExecutable } from './lifecycle-owned-artifact-cleanup.js';
import { appendLifecycleTerminalReceipt } from './lifecycle-terminal-receipts.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';

const invalid = (detail: string): Error => new Error(`INSTALLATION_LIFECYCLE_RETAINED_UNINSTALL_INVALID: ${detail}`);
const scj1 = (value: unknown): Buffer => scj1Bytes(value, invalid);
const digest = sha256Bytes;
type UninstallOperation = Extract<NonNullable<InstallationLifecyclePayload['coordinatorPayload']['currentOperation']>, { kind: 'UNINSTALL' }>;

interface FrozenSource {
  readonly installationState: Extract<InstallationLifecyclePayload['launcherControl']['installationState'], { mode: 'ACTIVE' }>;
  readonly credentialRefs: InstallationLifecyclePayload['coordinatorPayload']['credentialRefs'];
  readonly externalAssets: InstallationLifecyclePayload['coordinatorPayload']['externalAssets'];
  readonly externalEffects: InstallationLifecyclePayload['coordinatorPayload']['externalEffects'];
}

/** The sole RETAIN_DATA phase engine; every phase is restartable from store+artifact. */
export class InstallationLifecycleRetainedUninstall {
  private readonly store: InstallationLifecycleStore;

  constructor(
    private readonly layout: InstallLayout,
    private readonly dependencies: {
      readonly launcher: CoreServiceController;
      readonly credentials: InstallationCredentialStore;
      readonly externalEffects: LifecycleExternalEffectRegistry;
      readonly timeoutMs?: number | undefined;
      readonly pollMs?: number | undefined;
    },
  ) {
    this.store = new InstallationLifecycleStore(layout.lifecycleStorePath);
  }

  async execute(): Promise<void> {
    const descriptor = stableCoreServiceDescriptor(this.layout);
    const expectedDefinition = this.dependencies.launcher.renderDefinition(descriptor);
    const before = this.store.read();
    const existing = before?.coordinatorPayload.currentOperation;
    if (before === null || (existing !== null && existing?.kind !== 'UNINSTALL')) {
      throw invalid('retained uninstall requires an installation with no competing operation');
    }
    const serviceDefinition = this.dependencies.launcher.readInstalledDefinition();
    if (existing === null && serviceDefinition !== expectedDefinition) {
      throw invalid('new retained uninstall requires the exact owned Core service definition');
    }
    if (serviceDefinition !== null && serviceDefinition !== expectedDefinition) throw invalid('foreign Core service blocks uninstall recovery');
    if (serviceDefinition === expectedDefinition) await this.dependencies.launcher.unload(descriptor);
    const deadline = Date.now() + (this.dependencies.timeoutMs ?? 30_000);
    while ((await this.dependencies.launcher.loadedPid()) !== null) {
      if (Date.now() >= deadline) throw invalid('Core service did not stop');
      await new Promise((resolve) => setTimeout(resolve, this.dependencies.pollMs ?? 50));
    }

    const baton = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      let current = this.store.read();
      if (current === null) throw invalid('lifecycle store disappeared');
      if (current.coordinatorPayload.currentOperation === null) current = this.begin(current, baton, expectedDefinition);
      let operation = this.operation(current);
      if (operation.phasePayload.operationArtifact === null) current = this.bindArtifact(current, baton, expectedDefinition);
      operation = this.operation(current);
      if (operation.phasePayload.phase === 'FINALIZING') {
        removeLifecycleOperationArtifact({
          descriptor: operation.phasePayload.operationArtifact!,
          operationId: operation.operationId,
          kind: 'UNINSTALL',
          operationsRoot: current.coordinatorPayload.roots.operationsRoot,
        });
        this.finalize(current, baton, operation);
        return;
      }
      const frozen = this.readFrozenSource(current, operation);
      const pair = frozen.installationState.activePair;

      if (operation.phasePayload.phase === 'PREPARING') {
        const database = openDatabase(join(pair.dataDir, 'sapilume.db'), 5_000);
        try {
          const owner = new RetainedUninstallRepository(database);
          owner.prepare(operation.operationId, Date.now());
          owner.assertPrepared();
        } finally {
          database.close();
        }
        current = this.advance(current, baton, 'DB_REVOKED');
        operation = this.operation(current);
      }
      if (operation.phasePayload.phase === 'DB_REVOKED') {
        const database = openDatabase(join(pair.dataDir, 'sapilume.db'), 5_000);
        try {
          const owner = new RetainedUninstallRepository(database);
          const refs = new Map<string, { service: string; account: string }>();
          for (const ref of [...frozen.credentialRefs, ...owner.listCredentialCleanupRefs()]) {
            refs.set(`${ref.service}\u0000${ref.account}`, { service: ref.service, account: ref.account });
          }
          for (const ref of refs.values()) {
            await this.dependencies.credentials.delete(ref.service, ref.account);
            if ((await this.dependencies.credentials.inspect(ref.service, ref.account)).presence !== 'ABSENT') {
              throw invalid('credential remained after deletion');
            }
            owner.completeCredentialCleanup(ref.service, ref.account, Date.now());
          }
          owner.assertCredentialCleanupTerminal();
        } finally {
          database.close();
        }
        await this.dependencies.externalEffects.remove(frozen.externalEffects, {
          installationId: current.launcherControl.installationId,
        });
        if (frozen.externalAssets !== null) {
          current = runArtifactDeletionWithProgress({
            store: this.store,
            current,
            baton,
            kind: 'UNINSTALL',
            objectRef: frozen.externalAssets.root,
            inventorySha256: frozen.externalAssets.inventoryDigest,
            remove: (progress) => removeExternalAssets(frozen.externalAssets!, this.layout, progress),
          });
        }
        current = this.advance(current, baton, 'EFFECTS_CLEANED', (value) => ({
          ...value,
          coordinatorPayload: {
            ...value.coordinatorPayload,
            credentialRefs: [],
            externalAssets: null,
            externalEffects: [],
          },
        }));
        operation = this.operation(current);
      }
      if (operation.phasePayload.phase === 'EFFECTS_CLEANED') {
        if (this.dependencies.launcher.readInstalledDefinition() === expectedDefinition) await this.dependencies.launcher.uninstall(descriptor);
        if (this.dependencies.launcher.readInstalledDefinition() !== null || (await this.dependencies.launcher.loadedPid()) !== null) {
          throw invalid('Core service remained after uninstall');
        }
        current = this.advance(current, baton, 'SERVICE_REMOVED', (value) => ({
          ...value,
          coordinatorPayload: { ...value.coordinatorPayload, serviceRef: null },
        }));
        operation = this.operation(current);
      }
      if (operation.phasePayload.phase === 'SERVICE_REMOVED') {
        const artifact = operation.phasePayload.operationArtifact!;
        const facts = readLifecycleOperationFacts({
          descriptor: artifact,
          operationId: operation.operationId,
          kind: 'UNINSTALL',
          operationsRoot: current.coordinatorPayload.roots.operationsRoot,
        });
        const actions = readLifecycleActionPlan({
          descriptor: artifact,
          operationId: operation.operationId,
          kind: 'UNINSTALL',
          operationsRoot: current.coordinatorPayload.roots.operationsRoot,
          planRef: facts['deletionPlanRef'],
        });
        const executable = actions.filter(({ ownerKind, objectRef }) => ownerKind === 'EXECUTABLE' && objectRef === pair.executableRoot);
        if (executable.length !== 1 || executable[0]!.before === null) throw invalid('executable deletion denominator is invalid');
        current = runArtifactDeletionWithProgress({
          store: this.store,
          current,
          baton,
          kind: 'UNINSTALL',
          objectRef: pair.executableRoot,
          inventoryBytes: executable[0]!.before,
          remove: (progress) => removeLifecycleExecutable(pair, executable[0]!.before!, this.layout, progress),
        });
        const retainedAction = actions.find(
          ({ ownerKind, actionKind, objectRef }) => ownerKind === 'DATA' && actionKind === 'REPLACE' && objectRef === join(pair.dataDir, 'sapilume.db'),
        );
        if (retainedAction?.after === null || retainedAction?.after === undefined) {
          throw invalid('retained state action is absent');
        }
        const retainedState = InstallationStateSchema.parse(parseCanonicalJsonScj1(Buffer.from(retainedAction.after).toString('utf8'), invalid));
        if (retainedState.mode !== 'UNINSTALLED_DATA_RETAINED') throw invalid('retained snapshot is invalid');
        current = this.advance(current, baton, 'DATA_RETAINED', (value) => ({
          ...value,
          launcherControl: {
            ...value.launcherControl,
            activePairRevision: value.launcherControl.activePairRevision + 1,
            installationState: retainedState,
            launcherView: null,
          },
        }));
        operation = this.operation(current);
      }
      if (operation.phasePayload.phase === 'DATA_RETAINED') {
        current = this.advance(current, baton, 'FINALIZING');
        operation = this.operation(current);
      }
      if (operation.phasePayload.phase !== 'FINALIZING' || operation.phasePayload.operationArtifact === null) {
        throw invalid(`uninstall cannot finalize from ${operation.phasePayload.phase}`);
      }
      removeLifecycleOperationArtifact({
        descriptor: operation.phasePayload.operationArtifact,
        operationId: operation.operationId,
        kind: 'UNINSTALL',
        operationsRoot: current.coordinatorPayload.roots.operationsRoot,
      });
      this.finalize(current, baton, operation);
    } catch (error) {
      cleanupAndRethrow(error, 'lifecycle operation and lock release failed', [() => baton.release()]);
    } finally {
      baton.release();
    }
  }

  private begin(
    initial: CurrentInstallationLifecyclePayload,
    baton: ReturnType<typeof acquireInstallationLifecycleLock>,
    expectedDefinition: string,
  ): CurrentInstallationLifecyclePayload {
    if (
      initial.launcherControl.installationState.mode !== 'ACTIVE' ||
      initial.launcherControl.launcherView !== null ||
      initial.launcherControl.operationControl !== null ||
      initial.launcherControl.applicationBarrier.mode !== 'OPEN'
    ) {
      throw invalid('retained uninstall requires one normal active installation');
    }
    const pair = initial.launcherControl.installationState.activePair;
    const database = openDatabase(join(pair.dataDir, 'sapilume.db'), 5_000);
    try {
      new SqliteInstallationRepository(database).assertActivePairBinding({
        installationId: initial.launcherControl.installationId,
        controlCenterPort: initial.launcherControl.controlCenterPort,
        dataGenerationId: pair.dataGenerationId,
        activePairBindingId: pair.activePairBindingId,
      });
    } finally {
      database.close();
    }
    const operationId = randomUUID();
    const retainedState = {
      mode: 'UNINSTALLED_DATA_RETAINED' as const,
      activePair: null,
      retainedDataGeneration: {
        dataGenerationId: pair.dataGenerationId,
        activePairBindingId: pair.activePairBindingId,
        dataDir: pair.dataDir,
        dataDirIdentity: pair.dataDirIdentity,
        lastBuildIdentity: pair.buildIdentity,
        provenance: pair.provenance,
        platform: pair.platform,
        arch: pair.arch,
        schemaFamily: pair.schemaFamily,
        schemaVersion: pair.schemaVersion,
        restoreEpoch: pair.restoreEpoch,
      },
    };
    const sourceStateRef = {
      storeRevision: initial.launcherControl.storeRevision,
      stateSha256: digest(scj1(initial.launcherControl.installationState)),
    };
    const retainedSnapshotRef = {
      storeRevision: initial.launcherControl.storeRevision,
      stateSha256: digest(scj1(retainedState)),
    };
    const preparing = this.store.compareAndSwap(initial.launcherControl.storeRevision, baton, (current) => ({
      ...current,
      launcherControl: {
        ...current.launcherControl,
        storeRevision: current.launcherControl.storeRevision + 1,
        applicationBarrier: {
          mode: 'CLOSED',
          revision: current.launcherControl.applicationBarrier.revision + 1,
          reason: 'RETAINED_UNINSTALL',
          sinceMs: Date.now(),
        },
        operationControl: { operationId, kindToken: 'UNINSTALL', status: 'RUNNING', updatedAtMs: Date.now() },
      },
      coordinatorPayload: {
        ...current.coordinatorPayload,
        currentOperation: {
          operationId,
          kind: 'UNINSTALL',
          phasePayload: {
            schema: 'UNINSTALL_PHASE_V1',
            phase: 'PREPARING',
            uninstallMode: 'RETAIN_DATA',
            baseStoreRevision: initial.launcherControl.storeRevision,
            operationArtifact: null,
            sourceStateRef,
            retainedSnapshotRef,
            deletionAuthorizationDigest: null,
          },
        },
      },
    }));
    return this.bindArtifact(preparing, baton, expectedDefinition);
  }

  private bindArtifact(
    current: CurrentInstallationLifecyclePayload,
    baton: ReturnType<typeof acquireInstallationLifecycleLock>,
    expectedDefinition: string,
  ): CurrentInstallationLifecyclePayload {
    const operation = this.operation(current);
    if (
      operation.phasePayload.phase !== 'PREPARING' ||
      operation.phasePayload.operationArtifact !== null ||
      current.launcherControl.installationState.mode !== 'ACTIVE'
    )
      throw invalid('artifact publication context is invalid');
    const pair = current.launcherControl.installationState.activePair;
    const retainedState = {
      mode: 'UNINSTALLED_DATA_RETAINED' as const,
      activePair: null,
      retainedDataGeneration: {
        dataGenerationId: pair.dataGenerationId,
        activePairBindingId: pair.activePairBindingId,
        dataDir: pair.dataDir,
        dataDirIdentity: pair.dataDirIdentity,
        lastBuildIdentity: pair.buildIdentity,
        provenance: pair.provenance,
        platform: pair.platform,
        arch: pair.arch,
        schemaFamily: pair.schemaFamily,
        schemaVersion: pair.schemaVersion,
        restoreEpoch: pair.restoreEpoch,
      },
    };
    const executableInventory = developmentExecutableContract({
      platform: pair.platform,
      arch: pair.arch,
      files: walkArtifactFilesV1({ root: pair.executableRoot, invalid, executablePaths: developmentExecutablePaths() }),
    }).inventoryBytes;
    const deletionPlan = buildLifecycleActionPlan('deletion-plan.scj1', [
      {
        ownerKind: 'DATA',
        actionKind: 'REPLACE',
        objectRef: join(pair.dataDir, 'sapilume.db'),
        before: lifecycleStateBytes(scj1(current.launcherControl.installationState)),
        after: lifecycleStateBytes(scj1(retainedState)),
      },
      ...current.coordinatorPayload.credentialRefs.map(({ service, account }) => ({
        ownerKind: 'CREDENTIAL' as const,
        actionKind: 'DELETE' as const,
        objectRef: `${service}\u0000${account}`,
        before: credentialPresenceState(service, account, 'PRESENT'),
      })),
      ...current.coordinatorPayload.externalEffects.map((effect) => ({
        ownerKind: 'EXTERNAL_EFFECT' as const,
        actionKind: 'UNREGISTER' as const,
        objectRef: effect.objectRef,
        before: lifecycleStateBytes(scj1(effect)),
      })),
      ...(current.coordinatorPayload.externalAssets === null
        ? []
        : [
            {
              ownerKind: 'EXTERNAL_ASSET' as const,
              actionKind: 'DELETE' as const,
              objectRef: current.coordinatorPayload.externalAssets.root,
              before: lifecycleStateBytes(scj1(current.coordinatorPayload.externalAssets)),
            },
          ]),
      {
        ownerKind: 'SERVICE',
        actionKind: 'DELETE',
        objectRef: this.dependencies.launcher.serviceId,
        before: lifecycleStateBytes(Buffer.from(expectedDefinition, 'utf8')),
      },
      {
        ownerKind: 'EXECUTABLE',
        actionKind: 'DELETE',
        objectRef: pair.executableRoot,
        before: lifecycleStateBytes(executableInventory),
      },
    ]);
    const facts = lifecycleArtifactEntry(
      'facts.scj1',
      'UNINSTALL_FACTS_V1',
      scj1({
        schema: 'UNINSTALL_FACTS_V1',
        operationId: operation.operationId,
        uninstallMode: 'RETAIN_DATA',
        deletionPlanRef: lifecycleArtifactEntryRef(deletionPlan.plan),
        deletionAuthorizationDigest: null,
      }),
    );
    const artifact = publishLifecycleOperationArtifact({
      operationId: operation.operationId,
      kind: 'UNINSTALL',
      operationsRoot: current.coordinatorPayload.roots.operationsRoot,
      entries: [facts, deletionPlan.plan, ...deletionPlan.states],
      platform: pair.platform,
    });
    return this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => ({
      ...value,
      launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
      coordinatorPayload: {
        ...value.coordinatorPayload,
        currentOperation: { ...operation, phasePayload: { ...operation.phasePayload, operationArtifact: artifact } },
      },
    }));
  }

  private readFrozenSource(current: CurrentInstallationLifecyclePayload, operation: UninstallOperation): FrozenSource {
    if (operation.phasePayload.operationArtifact === null) throw invalid('uninstall artifact is absent');
    const facts = readLifecycleOperationFacts({
      descriptor: operation.phasePayload.operationArtifact,
      operationId: operation.operationId,
      kind: 'UNINSTALL',
      operationsRoot: current.coordinatorPayload.roots.operationsRoot,
    });
    const actions = readLifecycleActionPlan({
      descriptor: operation.phasePayload.operationArtifact,
      operationId: operation.operationId,
      kind: 'UNINSTALL',
      operationsRoot: current.coordinatorPayload.roots.operationsRoot,
      planRef: facts['deletionPlanRef'],
    });
    const one = (ownerKind: string) => {
      const matches = actions.filter((action) => action.ownerKind === ownerKind);
      if (matches.length !== 1 || matches[0]!.before === null) throw invalid(`${ownerKind} source denominator is invalid`);
      return matches[0]!;
    };
    const state = InstallationStateSchema.parse(parseCanonicalJsonScj1(Buffer.from(one('DATA').before!).toString('utf8'), invalid));
    if (state.mode !== 'ACTIVE' || digest(scj1(state)) !== operation.phasePayload.sourceStateRef.stateSha256) {
      throw invalid('frozen source state differs from its phase ref');
    }
    const credentialRefs = actions
      .filter(({ ownerKind }) => ownerKind === 'CREDENTIAL')
      .map((action) => {
        if (action.before === null) throw invalid('credential source observation is absent');
        const observation = parseCanonicalJsonScj1(Buffer.from(action.before).toString('utf8'), invalid);
        if (
          observation === null ||
          typeof observation !== 'object' ||
          Array.isArray(observation) ||
          (observation as Record<string, unknown>)['presence'] !== 'PRESENT'
        ) {
          throw invalid('credential source observation is invalid');
        }
        const record = observation as Record<string, unknown>;
        return CredentialRefSchema.parse({ service: record['service'], account: record['account'] });
      });
    const effectActions = actions.filter(({ ownerKind }) => ownerKind === 'EXTERNAL_EFFECT');
    const externalEffects = effectActions.map((action) => {
      if (action.before === null) throw invalid('external effect source state is absent');
      return ExternalEffectSchema.parse(parseCanonicalJsonScj1(Buffer.from(action.before).toString('utf8'), invalid));
    });
    const assetActions = actions.filter(({ ownerKind }) => ownerKind === 'EXTERNAL_ASSET');
    if (assetActions.length > 1 || assetActions[0]?.before === null) throw invalid('external asset source denominator is invalid');
    const externalAssets =
      assetActions.length === 0 ? null : ExternalAssetsSchema.parse(parseCanonicalJsonScj1(Buffer.from(assetActions[0]!.before!).toString('utf8'), invalid));
    return { installationState: state, credentialRefs, externalAssets, externalEffects };
  }

  private operation(current: CurrentInstallationLifecyclePayload): UninstallOperation {
    const operation = current.coordinatorPayload.currentOperation;
    if (
      operation?.kind !== 'UNINSTALL' ||
      operation.phasePayload.uninstallMode !== 'RETAIN_DATA' ||
      current.launcherControl.operationControl?.operationId !== operation.operationId
    ) {
      throw invalid('retained uninstall operation is absent or changed');
    }
    return operation;
  }

  private advance(
    current: CurrentInstallationLifecyclePayload,
    baton: ReturnType<typeof acquireInstallationLifecycleLock>,
    phase: 'DB_REVOKED' | 'EFFECTS_CLEANED' | 'SERVICE_REMOVED' | 'DATA_RETAINED' | 'FINALIZING',
    patch?: (value: CurrentInstallationLifecyclePayload) => unknown,
  ): CurrentInstallationLifecyclePayload {
    const operation = this.operation(current);
    return this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
      const base = parseCurrentInstallationLifecyclePayload(patch?.(value) ?? value);
      return {
        ...base,
        launcherControl: {
          ...base.launcherControl,
          storeRevision: value.launcherControl.storeRevision + 1,
          operationControl: {
            operationId: operation.operationId,
            kindToken: 'UNINSTALL',
            status: 'RUNNING',
            updatedAtMs: Date.now(),
          },
        },
        coordinatorPayload: {
          ...base.coordinatorPayload,
          currentOperation: { ...operation, phasePayload: { ...operation.phasePayload, phase } },
        },
      };
    });
  }

  private finalize(
    current: CurrentInstallationLifecyclePayload,
    baton: ReturnType<typeof acquireInstallationLifecycleLock>,
    operation: UninstallOperation,
  ): void {
    this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
      const finalStoreRevision = value.launcherControl.storeRevision + 1;
      return {
        ...value,
        launcherControl: {
          ...value.launcherControl,
          storeRevision: finalStoreRevision,
          operationalHealth: 'HEALTHY',
          operationControl: null,
        },
        coordinatorPayload: {
          ...value.coordinatorPayload,
          currentOperation: null,
          terminalReceipts: appendLifecycleTerminalReceipt(value.coordinatorPayload.terminalReceipts, {
            schema: 'LIFECYCLE_TERMINAL_RECEIPT_V1',
            operationId: operation.operationId,
            kind: 'UNINSTALL',
            outcome: 'COMPLETED',
            completedAtMs: Date.now(),
            finalStoreRevision,
            summaryCode: 'UNINSTALL_DATA_RETAINED',
          }),
        },
      };
    });
  }
}
