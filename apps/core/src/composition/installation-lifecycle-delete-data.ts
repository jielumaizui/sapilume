import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { CoreServiceController } from '@sapilume/agent-connector-bridge/core-service';
import { parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { walkArtifactFilesV1, type ArtifactFileV1 } from './artifact-tree.js';
import { directoryIdentity, verifyRootIdentityV1 } from './fs-target-discipline.js';
import type { InstallLayout } from './install-layout.js';
import type { CurrentInstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { buildLifecycleActionPlan, lifecycleStateBytes } from './lifecycle-action-plan.js';
import { lifecycleArtifactEntry, lifecycleArtifactEntryRef, scj1Bytes, sha256Bytes } from './lifecycle-artifact-entry.js';
import {
  publishLifecycleOperationArtifact,
  readLifecycleActionPlan,
  readLifecycleOperationFacts,
  removeLifecycleOperationArtifact,
} from './lifecycle-operation-artifact.js';
import { appendLifecycleTerminalReceipt } from './lifecycle-terminal-receipts.js';
import { removeAuthorizedArtifactTree } from './artifact-materializer.js';
import { runArtifactDeletionWithProgress } from './lifecycle-artifact-deletion-progress.js';
import { nativeLockDurability } from './native-lock-durability.js';

const invalid = (detail: string): Error => new Error(`INSTALLATION_LIFECYCLE_DELETE_DATA_INVALID: ${detail}`);
const scj1 = (value: unknown): Buffer => scj1Bytes(value, invalid);
type Payload = CurrentInstallationLifecyclePayload;
type DeleteOperation = Extract<NonNullable<Payload['coordinatorPayload']['currentOperation']>, { kind: 'UNINSTALL' }>;
type RetainedState = Extract<Payload['launcherControl']['installationState'], { mode: 'UNINSTALLED_DATA_RETAINED' }>;

export interface LifecycleDeleteDataPlan {
  readonly schema: 'LIFECYCLE_DELETE_DATA_AUTHORIZATION_V1';
  readonly installationId: string;
  readonly sourceStoreRevision: number;
  readonly sourceStateSha256: string;
  readonly dataGenerationId: string;
  readonly dataDir: string;
  readonly dataDirIdentity: RetainedState['retainedDataGeneration']['dataDirIdentity'];
  readonly files: readonly ArtifactFileV1[];
  readonly totalBytes: number;
  readonly authorizationDigest: string;
}

function inventoryBytes(files: readonly ArtifactFileV1[]): Buffer {
  return scj1({ schema: 'DATA_GENERATION_DELETE_INVENTORY_V1', files });
}

function planDigest(plan: Omit<LifecycleDeleteDataPlan, 'authorizationDigest'>): string {
  return sha256Bytes(scj1(plan));
}

/** The sole destructive data lifecycle owner. It accepts only an already-retained installation. */
export class InstallationLifecycleDeleteData {
  private readonly store: InstallationLifecycleStore;

  constructor(
    private readonly layout: InstallLayout,
    private readonly launcher: CoreServiceController,
  ) {
    this.store = new InstallationLifecycleStore(layout.lifecycleStorePath);
  }

  plan(): LifecycleDeleteDataPlan {
    const current = this.store.read();
    if (current === null) throw invalid('lifecycle store is absent');
    if (current.coordinatorPayload.currentOperation !== null || current.launcherControl.operationControl !== null) {
      throw invalid('delete-data planning requires a stable lifecycle state');
    }
    return this.planFrom(current, current.launcherControl.storeRevision);
  }

  execute(authorizationDigest: string): void {
    this.authorize(authorizationDigest);
    this.resumeAuthorized(authorizationDigest);
  }

  /** Persists the exact immutable deletion denominator before any data byte is removed. */
  authorize(authorizationDigest: string): void {
    this.prepareAuthorization(authorizationDigest);
    const baton = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      let current = this.store.read();
      if (current === null) throw invalid('lifecycle store is absent');
      let operation = this.operation(current);
      if (operation.phasePayload.deletionAuthorizationDigest !== authorizationDigest) {
        throw invalid('authorization digest differs from the durable operation');
      }
      if (operation.phasePayload.phase === 'PREPARING') {
        const plan = this.planFrom(current, operation.phasePayload.baseStoreRevision);
        if (plan.authorizationDigest !== authorizationDigest) throw invalid('authorized data changed before artifact publication');
        current = this.bindAuthorizedArtifact(current, baton, plan);
        operation = this.operation(current);
      }
      if (
        operation.phasePayload.phase !== 'DELETE_AUTHORIZED' &&
        operation.phasePayload.phase !== 'DATA_DELETED' &&
        operation.phasePayload.phase !== 'FINALIZING'
      ) {
        throw invalid(`delete-data authorization cannot resume from ${operation.phasePayload.phase}`);
      }
    } catch (error) {
      cleanupAndRethrow(error, 'lifecycle operation and lock release failed', [() => baton.release()]);
    } finally {
      baton.release();
    }
  }

  /** First durable phase; a later authorize call resumes artifact publication after a crash. */
  prepareAuthorization(authorizationDigest: string): void {
    if (!/^[0-9a-f]{64}$/u.test(authorizationDigest)) throw invalid('authorization digest is not SHA-256');
    const baton = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      let current = this.store.read();
      if (current === null) throw invalid('lifecycle store is absent');
      if (current.coordinatorPayload.currentOperation === null) {
        const plan = this.planFrom(current, current.launcherControl.storeRevision);
        if (plan.authorizationDigest !== authorizationDigest) throw invalid('authorization digest is stale or belongs to another plan');
        current = this.beginPreparing(current, baton, plan);
      }
      const operation = this.operation(current);
      if (operation.phasePayload.deletionAuthorizationDigest !== authorizationDigest) {
        throw invalid('authorization digest differs from the durable operation');
      }
    } catch (error) {
      cleanupAndRethrow(error, 'lifecycle operation and lock release failed', [() => baton.release()]);
    } finally {
      baton.release();
    }
  }

  /** Resumes only the deletion already authorized in store+artifact. */
  resumeAuthorized(authorizationDigest: string): void {
    const baton = acquireInstallationLifecycleLock(this.layout.controlRoot, 'INSTALLER', nativeLockDurability);
    try {
      let current = this.store.read();
      if (current === null) throw invalid('lifecycle store is absent');
      let operation = this.operation(current);
      if (operation.phasePayload.deletionAuthorizationDigest !== authorizationDigest) {
        throw invalid('authorization digest differs from the durable operation');
      }
      if (operation.phasePayload.phase === 'DELETE_AUTHORIZED') {
        current = this.removePlannedData(current, operation, baton);
        operation = this.operation(current);
        current = this.advance(current, baton, 'DATA_DELETED', (value) => ({
          ...value,
          launcherControl: {
            ...value.launcherControl,
            activePairRevision: value.launcherControl.activePairRevision + 1,
            installationState: { mode: 'UNINSTALLED_DATA_DELETED', activePair: null, retainedDataGeneration: null },
            applicationBarrier: {
              ...value.launcherControl.applicationBarrier,
              mode: 'CLOSED',
              reason: 'UNINSTALLED_DATA_DELETED',
              sinceMs: Date.now(),
            },
          },
        }));
        operation = this.operation(current);
      }
      if (operation.phasePayload.phase === 'DATA_DELETED') {
        current = this.advance(current, baton, 'FINALIZING');
        operation = this.operation(current);
      }
      if (operation.phasePayload.phase !== 'FINALIZING' || operation.phasePayload.operationArtifact === null) {
        throw invalid(`delete-data cannot finalize from ${operation.phasePayload.phase}`);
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

  private planFrom(current: Payload, sourceStoreRevision: number): LifecycleDeleteDataPlan {
    const state = current.launcherControl.installationState;
    if (
      state.mode !== 'UNINSTALLED_DATA_RETAINED' ||
      current.launcherControl.launcherView !== null ||
      current.coordinatorPayload.serviceRef !== null ||
      current.coordinatorPayload.credentialRefs.length !== 0 ||
      current.coordinatorPayload.externalAssets !== null ||
      current.coordinatorPayload.externalEffects.length !== 0 ||
      this.launcher.readInstalledDefinition() !== null
    ) {
      throw invalid('delete-data planning requires one clean retained installation with no native service');
    }
    const retained = state.retainedDataGeneration;
    const roots = current.coordinatorPayload.roots;
    if (
      roots.installationRoot !== this.layout.installationRoot ||
      roots.controlRoot !== this.layout.controlRoot ||
      roots.generationsRoot !== this.layout.generationsRoot ||
      roots.managedOutputRoot !== this.layout.managedOutputRoot ||
      roots.operationsRoot !== join(this.layout.controlRoot, 'operations') ||
      retained.dataDir !== join(this.layout.generationsRoot, 'data', retained.dataGenerationId)
    ) {
      throw invalid('retained data is outside the bound lifecycle layout');
    }
    verifyRootIdentityV1(retained.dataDir, retained.dataDirIdentity, invalid);
    const files = walkArtifactFilesV1({ root: retained.dataDir, invalid });
    const base = {
      schema: 'LIFECYCLE_DELETE_DATA_AUTHORIZATION_V1' as const,
      installationId: current.launcherControl.installationId,
      sourceStoreRevision,
      sourceStateSha256: sha256Bytes(scj1(state)),
      dataGenerationId: retained.dataGenerationId,
      dataDir: retained.dataDir,
      dataDirIdentity: retained.dataDirIdentity,
      files,
      totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    };
    return Object.freeze({ ...base, authorizationDigest: planDigest(base) });
  }

  private beginPreparing(initial: Payload, baton: ReturnType<typeof acquireInstallationLifecycleLock>, plan: LifecycleDeleteDataPlan): Payload {
    const operationId = randomUUID();
    const sourceStateRef = { storeRevision: plan.sourceStoreRevision, stateSha256: plan.sourceStateSha256 };
    const preparing = this.store.compareAndSwap(initial.launcherControl.storeRevision, baton, (current) => ({
      ...current,
      launcherControl: {
        ...current.launcherControl,
        storeRevision: current.launcherControl.storeRevision + 1,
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
            uninstallMode: 'DELETE_DATA',
            baseStoreRevision: initial.launcherControl.storeRevision,
            operationArtifact: null,
            sourceStateRef,
            retainedSnapshotRef: null,
            deletionAuthorizationDigest: plan.authorizationDigest,
          },
        },
      },
    }));
    return preparing;
  }

  private bindAuthorizedArtifact(preparing: Payload, baton: ReturnType<typeof acquireInstallationLifecycleLock>, plan: LifecycleDeleteDataPlan): Payload {
    const operation = this.operation(preparing);
    if (
      operation.phasePayload.phase !== 'PREPARING' ||
      operation.phasePayload.operationArtifact !== null ||
      operation.phasePayload.baseStoreRevision !== plan.sourceStoreRevision ||
      operation.phasePayload.sourceStateRef.stateSha256 !== plan.sourceStateSha256
    ) {
      throw invalid('delete-data artifact publication context changed');
    }
    const deletionPlan = buildLifecycleActionPlan('deletion-plan.scj1', [
      {
        ownerKind: 'DATA',
        actionKind: 'DELETE',
        objectRef: plan.dataDir,
        before: lifecycleStateBytes(inventoryBytes(plan.files)),
      },
    ]);
    const facts = lifecycleArtifactEntry(
      'facts.scj1',
      'UNINSTALL_FACTS_V1',
      scj1({
        schema: 'UNINSTALL_FACTS_V1',
        operationId: operation.operationId,
        uninstallMode: 'DELETE_DATA',
        deletionPlanRef: lifecycleArtifactEntryRef(deletionPlan.plan),
        deletionAuthorizationDigest: plan.authorizationDigest,
      }),
    );
    const artifact = publishLifecycleOperationArtifact({
      operationId: operation.operationId,
      kind: 'UNINSTALL',
      operationsRoot: preparing.coordinatorPayload.roots.operationsRoot,
      entries: [facts, deletionPlan.plan, ...deletionPlan.states],
      platform: plan.dataDirIdentity.platform,
    });
    return this.store.compareAndSwap(preparing.launcherControl.storeRevision, baton, (current) => ({
      ...current,
      launcherControl: { ...current.launcherControl, storeRevision: current.launcherControl.storeRevision + 1 },
      coordinatorPayload: {
        ...current.coordinatorPayload,
        currentOperation: {
          ...operation,
          phasePayload: { ...operation.phasePayload, phase: 'DELETE_AUTHORIZED', operationArtifact: artifact },
        },
      },
    }));
  }

  private removePlannedData(current: Payload, operation: DeleteOperation, baton: ReturnType<typeof acquireInstallationLifecycleLock>): Payload {
    const artifact = operation.phasePayload.operationArtifact;
    if (artifact === null) throw invalid('delete-data artifact is absent');
    const facts = readLifecycleOperationFacts({
      descriptor: artifact,
      operationId: operation.operationId,
      kind: 'UNINSTALL',
      operationsRoot: current.coordinatorPayload.roots.operationsRoot,
    });
    if (facts['deletionAuthorizationDigest'] !== operation.phasePayload.deletionAuthorizationDigest) {
      throw invalid('delete-data facts differ from their phase');
    }
    const actions = readLifecycleActionPlan({
      descriptor: artifact,
      operationId: operation.operationId,
      kind: 'UNINSTALL',
      operationsRoot: current.coordinatorPayload.roots.operationsRoot,
      planRef: facts['deletionPlanRef'],
    });
    const action = actions.length === 1 ? actions[0] : undefined;
    if (action?.ownerKind !== 'DATA' || action.actionKind !== 'DELETE' || action.before === null) {
      throw invalid('delete-data action denominator is invalid');
    }
    const state = current.launcherControl.installationState;
    if (
      state.mode !== 'UNINSTALLED_DATA_RETAINED' ||
      action.objectRef !== state.retainedDataGeneration.dataDir ||
      sha256Bytes(scj1(state)) !== operation.phasePayload.sourceStateRef.stateSha256
    ) {
      throw invalid('retained source changed after authorization');
    }
    const expected = parseCanonicalJsonScj1(Buffer.from(action.before).toString('utf8'), invalid);
    if (
      expected === null ||
      typeof expected !== 'object' ||
      Array.isArray(expected) ||
      (expected as Record<string, unknown>)['schema'] !== 'DATA_GENERATION_DELETE_INVENTORY_V1' ||
      !Array.isArray((expected as Record<string, unknown>)['files'])
    ) {
      throw invalid('data generation deletion inventory is invalid');
    }
    const files = (expected as { files: ArtifactFileV1[] }).files;
    const expectedBytes = Buffer.from(action.before);
    if (!expectedBytes.equals(inventoryBytes(files))) throw invalid('data generation deletion inventory is not canonical');
    const persistedRoot = state.retainedDataGeneration.dataDirIdentity;
    const root = existsSync(action.objectRef)
      ? (verifyRootIdentityV1(action.objectRef, persistedRoot, invalid), directoryIdentity(action.objectRef, invalid))
      : { path: action.objectRef, dev: BigInt(persistedRoot.deviceIdDecimal), ino: BigInt(persistedRoot.inodeDecimal) };
    return runArtifactDeletionWithProgress({
      store: this.store,
      current,
      baton,
      kind: 'UNINSTALL',
      objectRef: action.objectRef,
      inventoryBytes: expectedBytes,
      remove: (progress) => removeAuthorizedArtifactTree(root, directoryIdentity(join(this.layout.generationsRoot, 'data'), invalid), files, progress),
    });
  }

  private operation(current: Payload): DeleteOperation {
    const operation = current.coordinatorPayload.currentOperation;
    if (
      operation?.kind !== 'UNINSTALL' ||
      operation.phasePayload.uninstallMode !== 'DELETE_DATA' ||
      current.launcherControl.operationControl?.operationId !== operation.operationId
    ) {
      throw invalid('delete-data operation is absent or changed');
    }
    return operation;
  }

  private advance(
    current: Payload,
    baton: ReturnType<typeof acquireInstallationLifecycleLock>,
    phase: 'DATA_DELETED' | 'FINALIZING',
    patch?: (value: Payload) => Payload,
  ): Payload {
    const operation = this.operation(current);
    return this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
      const base = patch?.(value) ?? value;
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

  private finalize(current: Payload, baton: ReturnType<typeof acquireInstallationLifecycleLock>, operation: DeleteOperation): void {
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
            summaryCode: 'UNINSTALL_DATA_DELETED',
          }),
        },
      };
    });
  }
}
