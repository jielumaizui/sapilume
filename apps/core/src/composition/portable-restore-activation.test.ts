import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it } from 'vitest';
import type { PortableRestoreOperationStore, PortableRestoreOperationView } from '../modules/data-lifecycle/portable-restore-operation-contract.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { createInstallationFixtureRoot } from '../test-support/temporary-installation-root.js';
import { rootIdentityV1 } from './fs-target-discipline.js';
import { type ActivePair, InstallationLifecyclePayloadSchema } from './installation-lifecycle-contract.js';
import { acquireInstallationLifecycleLock, type InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { attestStableCoreActivation, finalizePortableRestoreActivation, finalizePortableRestoreRollback } from './lifecycle-activation.js';
import { removeLifecycleDataGeneration } from './lifecycle-owned-artifact-cleanup.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { PortableRestoreActivationCoordinator, portableRestoreHandoffDigest } from './portable-restore-activation.js';
import { ensurePortableScratchRoot } from './portable-scratch-discipline.js';
import { applyStableLauncherTransition, type StableLauncherTransition } from './stable-launcher-store.js';

const roots: string[] = [];
const batons: InstallationLifecycleLockBaton[] = [];

/** Root identities are verified against the host platform; keep the durable stamp host-derived. */
const hostPlatform = process.platform === 'win32' ? ('win32' as const) : ('darwin' as const);

/**
 * Windows cleanup owners verify the protected owner-only DACL on every
 * lifecycle-owned directory and file; POSIX keeps its mode-bit discipline, so
 * sealing is a no-op off Windows.
 */
const sealOwnerOnly = (path: string, directory: boolean): void => {
  if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(path, directory);
};

afterEach(() => {
  runAllCleanups('portable restore activation fixture cleanup failed', [
    ...batons
      .splice(0)
      .reverse()
      .map((baton) => () => baton.release()),
    ...roots
      .splice(0)
      .reverse()
      .map((root) => () => rmSync(root, { recursive: true, force: true })),
  ]);
});

const sha256 = (value: Uint8Array | string): string => createHash('sha256').update(value).digest('hex');

class OwnedService implements CoreServiceController {
  readonly serviceKind = 'macos-launch-agent' as const;
  readonly serviceId = 'com.sapilume.restore-test';
  readonly definitionPath: string;

  constructor(
    private readonly definition: string,
    root: string,
  ) {
    this.definitionPath = join(root, 'service.plist');
  }

  renderDefinition(_descriptor: CoreServiceDescriptor): string {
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
    return 'restore-test';
  }
}

function operationOwner(initial: PortableRestoreOperationView): {
  readonly store: PortableRestoreOperationStore;
  readonly read: () => PortableRestoreOperationView;
  readonly replace: (value: PortableRestoreOperationView) => void;
} {
  let operation = initial;
  const unsupported = (): never => {
    throw new Error('unsupported test operation');
  };
  return {
    read: () => operation,
    replace: (value) => {
      operation = value;
    },
    store: {
      createPreviewed: unsupported,
      find: (operationId) => (operationId === operation.operationId ? operation : null),
      findForUser: (userId) => (userId === operation.userId ? operation : null),
      remove: unsupported,
      confirm: unsupported,
      beginStaging: unsupported,
      markValidated: unsupported,
      prepareHandoff: unsupported,
      markHandedOff: (operationId, nowMs) => {
        if (operationId !== operation.operationId || operation.state !== 'HANDOFF_PREPARED') return false;
        operation = { ...operation, state: 'HANDED_OFF', handedOffAtMs: nowMs, updatedAtMs: nowMs };
        return true;
      },
      markCleanupPending: unsupported,
      failAfterCleanup: unsupported,
    },
  };
}

function fixture() {
  const installationRoot = createInstallationFixtureRoot(join(tmpdir(), 'sapilume-restore-activation-'), roots);
  const controlRoot = join(installationRoot, 'control');
  const generationsRoot = join(installationRoot, 'generations');
  const operationsRoot = join(controlRoot, 'operations');
  const dataRoot = join(generationsRoot, 'data');
  const executableRoot = join(generationsRoot, 'executable');
  for (const path of [controlRoot, operationsRoot, generationsRoot, dataRoot, executableRoot]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  }

  const base = lifecyclePayloadFixture(installationRoot, 'ACTIVE');
  if (base.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('active fixture required');
  const previousDataDir = base.launcherControl.installationState.activePair.dataDir;
  const previousExecutableRoot = base.launcherControl.installationState.activePair.executableRoot;
  mkdirSync(join(previousExecutableRoot, 'control-center'), { recursive: true, mode: 0o700 });
  mkdirSync(previousDataDir, { recursive: true, mode: 0o700 });
  chmodSync(previousDataDir, 0o700);
  writeFileSync(join(previousDataDir, 'sapilume.db'), 'previous', { mode: 0o600 });
  sealOwnerOnly(join(previousDataDir, 'sapilume.db'), false);
  sealOwnerOnly(previousDataDir, true);
  const previousPair: ActivePair = {
    ...base.launcherControl.installationState.activePair,
    platform: hostPlatform,
    executableRootIdentity: rootIdentityV1(previousExecutableRoot, Error, hostPlatform),
    dataDirIdentity: rootIdentityV1(previousDataDir, Error, hostPlatform),
    schemaVersion: 32,
  };
  const targetDataGenerationId = randomUUID();
  const targetDataDir = join(dataRoot, targetDataGenerationId);
  mkdirSync(targetDataDir, { mode: 0o700 });
  const databaseBytes = Buffer.from('restored-database', 'utf8');
  writeFileSync(join(targetDataDir, 'sapilume.db'), databaseBytes, { mode: 0o600 });
  sealOwnerOnly(join(targetDataDir, 'sapilume.db'), false);
  sealOwnerOnly(targetDataDir, true);
  const targetPair: ActivePair = {
    ...previousPair,
    pairId: randomUUID(),
    dataGenerationId: targetDataGenerationId,
    activePairBindingId: 'restored-binding',
    dataDir: targetDataDir,
    dataDirIdentity: rootIdentityV1(targetDataDir, Error, hostPlatform),
    restoreEpoch: 1,
  };
  const stagingValidationReceipt = {
    schema: 'PORTABLE_STAGING_VALIDATION_RECEIPT_V1' as const,
    dataGenerationId: targetPair.dataGenerationId,
    dataRootIdentity: targetPair.dataDirIdentity,
    databaseRelative: 'sapilume.db' as const,
    databaseBytes: databaseBytes.length,
    databaseSha256: sha256(databaseBytes),
    activePairBindingId: targetPair.activePairBindingId,
    schemaFamily: targetPair.schemaFamily,
    schemaVersion: targetPair.schemaVersion,
    restoreEpoch: targetPair.restoreEpoch,
    checks: {
      quickCheck: 'PASSED' as const,
      foreignKeyCheck: 'PASSED' as const,
      ownerReferentialCheck: 'PASSED' as const,
      portableRoundTripCheck: 'PASSED' as const,
      dbBindingCheck: 'PASSED' as const,
    },
    validatedAtMs: 5,
  };
  const service = new OwnedService('restore-service-definition', installationRoot);
  const definitionDigest = sha256(service.renderDefinition({ programArguments: [], environment: {}, stdoutPath: '', stderrPath: '' }));
  const payload = InstallationLifecyclePayloadSchema.parse({
    ...base,
    launcherControl: {
      ...base.launcherControl,
      installationState: { mode: 'ACTIVE', activePair: previousPair, retainedDataGeneration: null },
    },
    coordinatorPayload: {
      ...base.coordinatorPayload,
      serviceRef: {
        serviceKind: service.serviceKind,
        serviceId: service.serviceId,
        definitionPath: service.definitionPath,
        definitionDigest,
      },
    },
  });
  const operationId = randomUUID();
  const archiveFileIdentity = {
    schema: 'PORTABLE_ARCHIVE_FILE_IDENTITY_V1' as const,
    platform: hostPlatform,
    canonicalPathSha256: '1'.repeat(64),
    deviceIdDecimal: '1',
    inodeDecimal: '2',
    sizeBytesDecimal: '3',
    mtimeNsDecimal: '4',
    archiveSha256: '2'.repeat(64),
  };
  const operationBase = {
    operationId,
    userId: randomUUID(),
    archiveFileIdentity,
    previewBindingDigest: '3'.repeat(64),
    confirmationBindingDigest: '4'.repeat(64),
    expectedStoreRevision: 0,
    expectedActivePairRevision: 0,
    targetEmptyStateDigest: '5'.repeat(64),
    stagingDataGenerationId: targetPair.dataGenerationId,
    stagingGenerationPathToken: 'staging-token',
    targetRestoreEpoch: 0,
    nextRestoreEpoch: 1,
    state: 'HANDOFF_PREPARED' as const,
    handoffDigest: null,
    failureCode: null,
    cleanupRequestedAtMs: null,
    cleanupCompletedAtMs: null,
    createdAtMs: 1,
    updatedAtMs: 5,
    confirmedAtMs: 2,
    handedOffAtMs: null,
  };
  const handoffDigest = portableRestoreHandoffDigest({
    operation: operationBase,
    previousPair,
    targetPair,
    stagingValidationReceipt,
  });
  const operations = operationOwner({ ...operationBase, handoffDigest });
  const baton = acquireInstallationLifecycleLock(controlRoot, 'CORE', nativeLockDurability);
  batons.push(baton);
  const storePath = join(controlRoot, 'installation-lifecycle.json');
  const store = new InstallationLifecycleStore(storePath);
  store.create(payload, baton);
  const coordinator = new PortableRestoreActivationCoordinator(store, operations.store);
  const serviceDescriptor: CoreServiceDescriptor = {
    programArguments: [],
    environment: {},
    stdoutPath: '',
    stderrPath: '',
  };
  return {
    installationRoot,
    generationsRoot,
    operationsRoot,
    storePath,
    store,
    coordinator,
    operations,
    operationId,
    previousPair,
    targetPair,
    stagingValidationReceipt,
    baton,
    service,
    serviceDescriptor,
    uiRoot: join(previousExecutableRoot, 'control-center'),
  };
}

async function accept(value: ReturnType<typeof fixture>) {
  return value.coordinator.accept({
    operationId: value.operationId,
    targetPair: value.targetPair,
    stagingValidationReceipt: value.stagingValidationReceipt,
    baton: value.baton,
    nowMs: 10,
    drainMutations: () => Promise.resolve(),
    recheckEmptyTargetDigest: () => '5'.repeat(64),
  });
}

function transition(value: ReturnType<typeof fixture>, name: StableLauncherTransition, attemptId?: string): void {
  const current = value.store.read()!;
  value.store.compareAndSwap(current.launcherControl.storeRevision, value.baton, (payload) => ({
    ...payload,
    launcherControl: applyStableLauncherTransition({
      control: payload.launcherControl,
      transition: name,
      nowMs: payload.launcherControl.storeRevision + 20,
      attemptId,
    }),
  }));
}

function activationReceipt(value: ReturnType<typeof fixture>, observedAtMs: number) {
  const current = value.store.read()!;
  const serviceDefinitionDigest = current.coordinatorPayload.serviceRef?.definitionDigest;
  if (serviceDefinitionDigest === undefined) throw new Error('service ref required');
  return {
    schema: 'LIFECYCLE_ACTIVATION_RECEIPT_V1' as const,
    operationId: value.operationId,
    pairRef: {
      pairId: value.targetPair.pairId,
      pairSha256: sha256(canonicalJsonScj1(value.targetPair, Error)),
    },
    activePairBindingId: value.targetPair.activePairBindingId,
    serviceDefinitionDigest,
    buildIdentity: value.targetPair.buildIdentity,
    schemaFamily: value.targetPair.schemaFamily,
    schemaVersion: value.targetPair.schemaVersion,
    restoreEpoch: value.targetPair.restoreEpoch,
    health: 'PASSED' as const,
    ui: 'PASSED' as const,
    observedAtMs,
  };
}

function migrateFixtureToV3(value: ReturnType<typeof fixture>): void {
  const migrated = value.store.migrateV2ToV3(0, value.baton);
  const operation = value.operations.read();
  const next = {
    ...operation,
    expectedStoreRevision: migrated.launcherControl.storeRevision,
  };
  value.operations.replace({
    ...next,
    handoffDigest: portableRestoreHandoffDigest({
      operation: next,
      previousPair: value.previousPair,
      targetPair: value.targetPair,
      stagingValidationReceipt: value.stagingValidationReceipt,
    }),
  });
}

describe('portable restore lifecycle activation owner', () => {
  it('preserves the package truth fields while activating a restore from the current v3 store', async () => {
    const value = fixture();
    migrateFixtureToV3(value);
    await accept(value);
    const prepared = value.store.read();
    expect(prepared).toMatchObject({
      storeVersion: 3,
      coordinatorPayload: {
        schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V3',
        activePackageIdentity: null,
        packageHighwaters: [],
        trustHighwater: null,
        currentOperation: { kind: 'PORTABLE_RESTORE_ACTIVATION' },
      },
    });
    transition(value, 'ADVANCE_PREPARED');
    transition(value, 'ACTIVATE_TARGET');
    const attemptId = randomUUID();
    transition(value, 'WRITE_TARGET_INTENT', attemptId);
    await expect(
      attestStableCoreActivation({
        storePath: value.storePath,
        generationsRoot: value.generationsRoot,
        baton: value.baton,
        pair: value.targetPair,
        launchAttemptToken: attemptId,
        uiRoot: value.uiRoot,
        nowMs: 30,
        service: value.service,
        serviceDescriptor: value.serviceDescriptor,
      }),
    ).resolves.toBe(true);
    expect(value.store.read()).toMatchObject({
      storeVersion: 3,
      coordinatorPayload: {
        activePackageIdentity: null,
        packageHighwaters: [],
        trustHighwater: null,
        currentOperation: null,
      },
    });
  });

  it('accepts one exact handoff, activates the target, and treats the terminal receipt as inert', async () => {
    const value = fixture();
    ensurePortableScratchRoot(value.previousPair.dataDir, Error);
    const accepted = await accept(value);
    expect(accepted.oldDatabaseMarkedHandedOff).toBe(true);
    expect(accepted.store.coordinatorPayload.currentOperation).toMatchObject({
      kind: 'PORTABLE_RESTORE_ACTIVATION',
      phasePayload: { phase: 'PREPARED' },
    });
    transition(value, 'ADVANCE_PREPARED');
    transition(value, 'ACTIVATE_TARGET');
    const attemptId = randomUUID();
    transition(value, 'WRITE_TARGET_INTENT', attemptId);
    const activationRevision = value.store.read()!.launcherControl.storeRevision;
    await expect(
      attestStableCoreActivation({
        storePath: value.storePath,
        generationsRoot: value.generationsRoot,
        baton: value.baton,
        pair: value.targetPair,
        launchAttemptToken: attemptId,
        uiRoot: value.uiRoot,
        nowMs: 30,
        service: value.service,
        serviceDescriptor: value.serviceDescriptor,
      }),
    ).resolves.toBe(true);
    const completed = value.store.read()!;
    expect(completed.launcherControl.storeRevision - activationRevision).toBe(4);
    expect(completed.launcherControl).toMatchObject({
      applicationBarrier: { mode: 'OPEN' },
      operationControl: null,
      installationState: { mode: 'ACTIVE', activePair: { pairId: value.targetPair.pairId } },
    });
    expect(completed.coordinatorPayload.terminalReceipts.at(-1)).toMatchObject({
      operationId: value.operationId,
      outcome: 'COMPLETED',
      summaryCode: 'PORTABLE_RESTORE_COMPLETED',
    });
    expect(existsSync(join(value.operationsRoot, value.operationId))).toBe(false);
    expect(existsSync(value.previousPair.dataDir)).toBe(false);

    const revision = completed.launcherControl.storeRevision;
    await expect(accept(value)).resolves.toMatchObject({ oldDatabaseMarkedHandedOff: true });
    expect(value.store.read()!.launcherControl.storeRevision).toBe(revision);
  });

  it('rolls back to the previous pair exactly once and removes the inactive target generation', async () => {
    const value = fixture();
    await accept(value);
    transition(value, 'ADVANCE_PREPARED');
    transition(value, 'ACTIVATE_TARGET');
    transition(value, 'WRITE_TARGET_INTENT', randomUUID());
    transition(value, 'HANDLE_TARGET_HARD_CRASH');
    transition(value, 'SWITCH_TO_PREVIOUS');
    const rollbackAttemptId = randomUUID();
    transition(value, 'WRITE_PREVIOUS_INTENT', rollbackAttemptId);
    await expect(
      attestStableCoreActivation({
        storePath: value.storePath,
        generationsRoot: value.generationsRoot,
        baton: value.baton,
        pair: value.previousPair,
        launchAttemptToken: rollbackAttemptId,
        uiRoot: value.uiRoot,
        nowMs: 40,
        service: value.service,
        serviceDescriptor: value.serviceDescriptor,
      }),
    ).resolves.toBe(true);
    const rolledBack = value.store.read()!;
    expect(rolledBack.launcherControl).toMatchObject({
      applicationBarrier: { mode: 'OPEN' },
      operationControl: null,
      installationState: { mode: 'ACTIVE', activePair: { pairId: value.previousPair.pairId } },
    });
    expect(rolledBack.coordinatorPayload.terminalReceipts.at(-1)).toMatchObject({
      operationId: value.operationId,
      outcome: 'ROLLED_BACK',
      summaryCode: 'PORTABLE_RESTORE_TARGET_CRASH_ROLLBACK',
    });
    expect(existsSync(value.targetPair.dataDir)).toBe(false);
    expect(existsSync(value.previousPair.dataDir)).toBe(true);
    expect(existsSync(join(value.operationsRoot, value.operationId))).toBe(false);
    await expect(accept(value)).rejects.toThrow('already ended as ROLLED_BACK');
  });

  it.each(process.platform === 'win32' ? ['entry-prefix', 'manifest-last'] : ['entry-prefix'])(
    'resumes success after manifest-last artifact cleanup has already removed the facts (%s)',
    async (crashEdge) => {
      const value = fixture();
      await accept(value);
      transition(value, 'ADVANCE_PREPARED');
      transition(value, 'ACTIVATE_TARGET');
      transition(value, 'WRITE_TARGET_INTENT', randomUUID());
      const current = value.store.read()!;
      value.store.compareAndSwap(current.launcherControl.storeRevision, value.baton, (payload) => {
        const operation = payload.coordinatorPayload.currentOperation;
        if (operation?.kind !== 'PORTABLE_RESTORE_ACTIVATION') throw new Error('portable operation required');
        return {
          ...payload,
          launcherControl: {
            ...payload.launcherControl,
            storeRevision: payload.launcherControl.storeRevision + 1,
            launcherView: null,
          },
          coordinatorPayload: {
            ...payload.coordinatorPayload,
            currentOperation: {
              ...operation,
              phasePayload: {
                ...operation.phasePayload,
                phase: 'FINALIZING',
                activationReceipt: activationReceipt(value, 30),
              },
            },
          },
        };
      });
      const finalizing = value.store.read()!;
      const operation = finalizing.coordinatorPayload.currentOperation;
      if (operation?.kind !== 'PORTABLE_RESTORE_ACTIVATION') throw new Error('portable operation required');
      if (process.platform === 'win32') writeFileSync(join(value.previousPair.dataDir, 'sapilume.db-journal'), 'crash journal');
      removeLifecycleDataGeneration(value.previousPair, { generationsRoot: value.generationsRoot });
      unlinkSync(join(operation.phasePayload.operationArtifact.root, 'facts.scj1'));
      if (crashEdge === 'manifest-last') {
        const artifact = operation.phasePayload.operationArtifact;
        for (const name of readdirSync(artifact.root)) {
          if (name !== 'manifest.scj1') rmSync(join(artifact.root, name), { recursive: true });
        }
        unlinkSync(artifact.manifestPath);
        expect(readdirSync(artifact.root)).toEqual([]);
      }

      finalizePortableRestoreActivation({
        storePath: value.storePath,
        baton: value.baton,
        operationId: value.operationId,
        nowMs: 31,
      });

      expect(value.store.read()!.coordinatorPayload.terminalReceipts.at(-1)?.outcome).toBe('COMPLETED');
      expect(existsSync(operation.phasePayload.operationArtifact.root)).toBe(false);
      expect(existsSync(value.previousPair.dataDir)).toBe(false);
    },
  );

  it.each(process.platform === 'win32' ? ['before-finalizing', 'manifest-last'] : ['before-finalizing'])(
    'resumes rollback when target cleanup completed before the FINALIZING phase CAS (%s)',
    async (crashEdge) => {
      const value = fixture();
      await accept(value);
      transition(value, 'ADVANCE_PREPARED');
      transition(value, 'ACTIVATE_TARGET');
      transition(value, 'WRITE_TARGET_INTENT', randomUUID());
      transition(value, 'HANDLE_TARGET_HARD_CRASH');
      transition(value, 'SWITCH_TO_PREVIOUS');
      transition(value, 'WRITE_PREVIOUS_INTENT', randomUUID());
      const current = value.store.read()!;
      value.store.compareAndSwap(current.launcherControl.storeRevision, value.baton, (payload) => {
        const operation = payload.coordinatorPayload.currentOperation;
        if (operation?.kind !== 'PORTABLE_RESTORE_ACTIVATION') throw new Error('portable operation required');
        return {
          ...payload,
          launcherControl: {
            ...payload.launcherControl,
            storeRevision: payload.launcherControl.storeRevision + 1,
            launcherView: null,
            operationControl: {
              operationId: value.operationId,
              kindToken: 'PORTABLE_RESTORE_ACTIVATION',
              status: 'ROLLED_BACK',
              updatedAtMs: 40,
            },
          },
          coordinatorPayload: {
            ...payload.coordinatorPayload,
            currentOperation: {
              ...operation,
              phasePayload: { ...operation.phasePayload, phase: crashEdge === 'manifest-last' ? 'FINALIZING' : 'RESTART_VERIFYING' },
            },
          },
        };
      });
      removeLifecycleDataGeneration(value.targetPair, { generationsRoot: value.generationsRoot });
      if (crashEdge === 'manifest-last') {
        const operation = value.store.read()!.coordinatorPayload.currentOperation;
        if (operation?.kind !== 'PORTABLE_RESTORE_ACTIVATION') throw new Error('portable operation required');
        const artifact = operation.phasePayload.operationArtifact;
        for (const name of readdirSync(artifact.root)) {
          if (name !== 'manifest.scj1') rmSync(join(artifact.root, name), { recursive: true });
        }
        unlinkSync(artifact.manifestPath);
        expect(readdirSync(artifact.root)).toEqual([]);
      }

      finalizePortableRestoreRollback({
        storePath: value.storePath,
        generationsRoot: value.generationsRoot,
        baton: value.baton,
        operationId: value.operationId,
        nowMs: 41,
      });

      expect(value.store.read()!.coordinatorPayload.terminalReceipts.at(-1)?.outcome).toBe('ROLLED_BACK');
      expect(existsSync(value.targetPair.dataDir)).toBe(false);
      expect(existsSync(value.previousPair.dataDir)).toBe(true);
    },
  );

  it('refuses to reactivate a HANDED_OFF old row when the lifecycle owner is absent', async () => {
    const value = fixture();
    value.operations.replace({
      ...value.operations.read(),
      state: 'HANDED_OFF',
      handedOffAtMs: 9,
      updatedAtMs: 9,
    });
    await expect(accept(value)).rejects.toThrow('old DB is inert');
    expect(value.store.read()!.launcherControl.storeRevision).toBe(0);
  });

  it('rejects target database drift at the final pre-PREPARED attestation', async () => {
    const value = fixture();
    writeFileSync(join(value.targetPair.dataDir, 'sapilume.db'), 'drifted-restored-database', {
      flag: 'w',
      mode: 0o600,
    });
    await expect(accept(value)).rejects.toThrow('receipt no longer attests');
    expect(value.store.read()!).toMatchObject({
      launcherControl: { applicationBarrier: { mode: 'OPEN' }, operationControl: null, launcherView: null },
      coordinatorPayload: { currentOperation: null },
    });
    expect(existsSync(join(value.operationsRoot, value.operationId))).toBe(false);
    expect(value.operations.read().state).toBe('HANDOFF_PREPARED');
  });
});
