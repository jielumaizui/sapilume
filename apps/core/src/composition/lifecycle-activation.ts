import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { PortableRestoreFactsV2Schema, type ActivePair, type CurrentInstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { lifecycleOperationArtifactState, readLifecycleOperationFacts, removeLifecycleOperationArtifact } from './lifecycle-operation-artifact.js';
import { removeLifecycleDataGeneration } from './lifecycle-owned-artifact-cleanup.js';
import { appendLifecycleTerminalReceipt, type LifecycleTerminalReceipt } from './lifecycle-terminal-receipts.js';
import { finalizePackageUpgradeActivation, finalizePackageUpgradeRollback } from './package-upgrade-activation.js';
import { readStableLauncherStoreFile } from './stable-launcher-files.js';
import { attestStableCoreService } from './stable-core-bootstrap.js';
import { stableLauncherPlatformPolicyForService, type StableLauncherPlatformPolicy } from './stable-launcher-platform-policy.js';

function sha256Scj1(value: unknown): string {
  const invalid = (detail: string): Error => new Error(detail);
  return createHash('sha256')
    .update(Buffer.from(canonicalJsonScj1(value, invalid), 'utf8'))
    .digest('hex');
}

function assertDirectDirectory(path: string, code: string): void {
  const metadata = lstatSync(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(code);
}

function assertAbsent(path: string, code: string): void {
  try {
    lstatSync(path);
    throw new Error(code);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function pairRef(pair: ActivePair): { readonly pairId: string; readonly pairSha256: string } {
  return Object.freeze({ pairId: pair.pairId, pairSha256: sha256Scj1(pair) });
}

function restoreFacts(current: NonNullable<ReturnType<InstallationLifecycleStore['read']>>) {
  const operation = current.coordinatorPayload.currentOperation;
  if (operation?.kind !== 'PORTABLE_RESTORE_ACTIVATION') {
    throw new Error('PORTABLE_RESTORE_ACTIVATION_CONTEXT_INVALID');
  }
  return PortableRestoreFactsV2Schema.parse(
    readLifecycleOperationFacts({
      descriptor: operation.phasePayload.operationArtifact,
      operationId: operation.operationId,
      kind: operation.kind,
      operationsRoot: current.coordinatorPayload.roots.operationsRoot,
    }),
  );
}

function advancePortableRestoreToRestartVerifying(
  store: InstallationLifecycleStore,
  initial: CurrentInstallationLifecyclePayload,
  baton: InstallationLifecycleLockBaton,
  policy: StableLauncherPlatformPolicy,
): CurrentInstallationLifecyclePayload {
  const phases = ['PREPARED', 'ACTIVATING', 'RESTART_VERIFYING'] as const;
  let current = initial;
  for (;;) {
    const operation = current.coordinatorPayload.currentOperation;
    if (operation?.kind !== 'PORTABLE_RESTORE_ACTIVATION') {
      throw new Error('PORTABLE_RESTORE_ACTIVATION_CONTEXT_INVALID');
    }
    const index = phases.indexOf(operation.phasePayload.phase as (typeof phases)[number]);
    if (index === phases.length - 1) return current;
    if (index < 0) throw new Error('PORTABLE_RESTORE_ACTIVATION_PHASE_INVALID');
    const next = policy.nextPortableRestoreActivationPhase(operation.phasePayload.phase as 'PREPARED' | 'ACTIVATING');
    current = store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => {
      const live = value.coordinatorPayload.currentOperation;
      if (
        live?.operationId !== operation.operationId ||
        live.kind !== 'PORTABLE_RESTORE_ACTIVATION' ||
        live.phasePayload.phase !== operation.phasePayload.phase
      ) {
        throw new Error('PORTABLE_RESTORE_ACTIVATION_PHASE_CHANGED');
      }
      return {
        ...value,
        launcherControl: {
          ...value.launcherControl,
          storeRevision: value.launcherControl.storeRevision + 1,
        },
        coordinatorPayload: {
          ...value.coordinatorPayload,
          currentOperation: {
            ...live,
            phasePayload: { ...live.phasePayload, phase: next },
          },
        },
      };
    });
  }
}

/** Resumes manifest-last cleanup and the terminal CAS after target attestation. */
export function finalizePortableRestoreActivation(input: {
  readonly storePath: string;
  readonly baton: InstallationLifecycleLockBaton;
  readonly operationId: string;
  readonly nowMs: number;
}): void {
  if (!input.baton.isHeld()) throw new Error('INSTALLATION_LIFECYCLE_BATON_NOT_HELD');
  const store = new InstallationLifecycleStore(input.storePath);
  const current = store.read();
  const operation = current?.coordinatorPayload.currentOperation;
  const active = current?.launcherControl.installationState.mode === 'ACTIVE' ? current.launcherControl.installationState.activePair : null;
  if (
    current === null ||
    operation?.operationId !== input.operationId ||
    operation.kind !== 'PORTABLE_RESTORE_ACTIVATION' ||
    operation.phasePayload.phase !== 'FINALIZING' ||
    operation.phasePayload.activationReceipt === null ||
    active === null ||
    operation.phasePayload.targetPairRef.pairSha256 !== sha256Scj1(active) ||
    operation.phasePayload.activationReceipt.pairRef.pairSha256 !== sha256Scj1(active) ||
    current.launcherControl.launcherView !== null ||
    current.launcherControl.applicationBarrier.mode !== 'CLOSED' ||
    current.launcherControl.operationControl?.status !== 'RUNNING'
  ) {
    throw new Error('PORTABLE_RESTORE_FINALIZATION_CONTEXT_INVALID');
  }
  const descriptor = operation.phasePayload.operationArtifact;
  const artifactState = lifecycleOperationArtifactState({
    descriptor,
    operationId: operation.operationId,
    kind: operation.kind,
    operationsRoot: current.coordinatorPayload.roots.operationsRoot,
  });
  if (artifactState === 'INTACT') {
    const facts = restoreFacts(current);
    if (
      sha256Scj1(facts.targetPair) !== sha256Scj1(active) ||
      facts.handoffDigest !== operation.phasePayload.handoffDigest ||
      sha256Scj1(pairRef(facts.previousPair)) !== sha256Scj1(operation.phasePayload.previousPairRef)
    ) {
      throw new Error('PORTABLE_RESTORE_FINALIZATION_FACTS_INVALID');
    }
    removeLifecycleDataGeneration(facts.previousPair, {
      generationsRoot: current.coordinatorPayload.roots.generationsRoot,
    });
  }
  removeLifecycleOperationArtifact({
    descriptor,
    operationId: operation.operationId,
    kind: operation.kind,
    operationsRoot: current.coordinatorPayload.roots.operationsRoot,
  });
  assertAbsent(descriptor.root, 'PORTABLE_RESTORE_OPERATION_ARTIFACT_STILL_PRESENT');
  store.compareAndSwap(current.launcherControl.storeRevision, input.baton, (value) => {
    const live = value.coordinatorPayload.currentOperation;
    if (live?.operationId !== operation.operationId || live.kind !== 'PORTABLE_RESTORE_ACTIVATION' || live.phasePayload.phase !== 'FINALIZING') {
      throw new Error('PORTABLE_RESTORE_FINALIZATION_CONTEXT_CHANGED');
    }
    const finalStoreRevision = value.launcherControl.storeRevision + 1;
    return {
      ...value,
      launcherControl: {
        ...value.launcherControl,
        storeRevision: finalStoreRevision,
        operationalHealth: 'HEALTHY',
        applicationBarrier: {
          mode: 'OPEN',
          revision: value.launcherControl.applicationBarrier.revision + 1,
          reason: 'PORTABLE_RESTORE_ACTIVATED',
          sinceMs: input.nowMs,
        },
        operationControl: null,
      },
      coordinatorPayload: {
        ...value.coordinatorPayload,
        currentOperation: null,
        terminalReceipts: appendLifecycleTerminalReceipt(value.coordinatorPayload.terminalReceipts, {
          schema: 'LIFECYCLE_TERMINAL_RECEIPT_V1',
          operationId: operation.operationId,
          kind: operation.kind,
          outcome: 'COMPLETED',
          completedAtMs: input.nowMs,
          finalStoreRevision,
          summaryCode: 'PORTABLE_RESTORE_COMPLETED',
        }),
      },
    };
  });
}

/** Resumes target-generation cleanup and terminal rollback after previous-pair attestation. */
export function finalizePortableRestoreRollback(input: {
  readonly storePath: string;
  readonly generationsRoot: string;
  readonly baton: InstallationLifecycleLockBaton;
  readonly operationId: string;
  readonly nowMs: number;
}): void {
  if (!input.baton.isHeld()) throw new Error('INSTALLATION_LIFECYCLE_BATON_NOT_HELD');
  const store = new InstallationLifecycleStore(input.storePath);
  let current = store.read();
  let operation = current?.coordinatorPayload.currentOperation;
  if (
    current === null ||
    operation?.operationId !== input.operationId ||
    operation.kind !== 'PORTABLE_RESTORE_ACTIVATION' ||
    !['RESTART_VERIFYING', 'FINALIZING'].includes(operation.phasePayload.phase) ||
    operation.phasePayload.activationReceipt !== null ||
    current.launcherControl.launcherView !== null ||
    current.launcherControl.applicationBarrier.mode !== 'CLOSED' ||
    current.launcherControl.operationControl?.status !== 'ROLLED_BACK' ||
    current.launcherControl.installationState.mode !== 'ACTIVE' ||
    operation.phasePayload.previousPairRef.pairSha256 !== sha256Scj1(current.launcherControl.installationState.activePair)
  ) {
    throw new Error('PORTABLE_RESTORE_ROLLBACK_FINALIZATION_CONTEXT_INVALID');
  }
  if (operation.phasePayload.phase === 'RESTART_VERIFYING') {
    const facts = restoreFacts(current);
    if (
      sha256Scj1(facts.previousPair) !== sha256Scj1(current.launcherControl.installationState.activePair) ||
      facts.handoffDigest !== operation.phasePayload.handoffDigest
    ) {
      throw new Error('PORTABLE_RESTORE_ROLLBACK_FINALIZATION_FACTS_INVALID');
    }
    removeLifecycleDataGeneration(facts.targetPair, { generationsRoot: input.generationsRoot });
    current = store.compareAndSwap(current.launcherControl.storeRevision, input.baton, (value) => {
      const live = value.coordinatorPayload.currentOperation;
      if (
        live?.operationId !== operation!.operationId ||
        live.kind !== 'PORTABLE_RESTORE_ACTIVATION' ||
        live.phasePayload.phase !== 'RESTART_VERIFYING' ||
        value.launcherControl.operationControl?.status !== 'ROLLED_BACK' ||
        value.launcherControl.launcherView !== null
      ) {
        throw new Error('PORTABLE_RESTORE_ROLLBACK_FINALIZATION_CONTEXT_CHANGED');
      }
      return {
        ...value,
        launcherControl: { ...value.launcherControl, storeRevision: value.launcherControl.storeRevision + 1 },
        coordinatorPayload: {
          ...value.coordinatorPayload,
          currentOperation: {
            ...live,
            phasePayload: { ...live.phasePayload, phase: 'FINALIZING' },
          },
        },
      };
    });
    operation = current.coordinatorPayload.currentOperation;
  }
  if (operation?.kind !== 'PORTABLE_RESTORE_ACTIVATION' || operation.phasePayload.phase !== 'FINALIZING') {
    throw new Error('PORTABLE_RESTORE_ROLLBACK_FINALIZATION_PHASE_INVALID');
  }
  removeLifecycleOperationArtifact({
    descriptor: operation.phasePayload.operationArtifact,
    operationId: operation.operationId,
    kind: operation.kind,
    operationsRoot: current.coordinatorPayload.roots.operationsRoot,
  });
  assertAbsent(operation.phasePayload.operationArtifact.root, 'PORTABLE_RESTORE_OPERATION_ARTIFACT_STILL_PRESENT');
  store.compareAndSwap(current.launcherControl.storeRevision, input.baton, (value) => {
    const live = value.coordinatorPayload.currentOperation;
    const liveState = value.launcherControl.installationState;
    if (
      live?.operationId !== operation!.operationId ||
      live.kind !== 'PORTABLE_RESTORE_ACTIVATION' ||
      live.phasePayload.phase !== 'FINALIZING' ||
      value.launcherControl.operationControl?.status !== 'ROLLED_BACK' ||
      liveState.mode !== 'ACTIVE' ||
      sha256Scj1(liveState.activePair) !== live.phasePayload.previousPairRef.pairSha256
    ) {
      throw new Error('PORTABLE_RESTORE_ROLLBACK_TERMINAL_CONTEXT_CHANGED');
    }
    const finalStoreRevision = value.launcherControl.storeRevision + 1;
    return {
      ...value,
      launcherControl: {
        ...value.launcherControl,
        storeRevision: finalStoreRevision,
        operationalHealth: 'HEALTHY',
        applicationBarrier: {
          mode: 'OPEN',
          revision: value.launcherControl.applicationBarrier.revision + 1,
          reason: 'PORTABLE_RESTORE_ROLLED_BACK',
          sinceMs: input.nowMs,
        },
        operationControl: null,
      },
      coordinatorPayload: {
        ...value.coordinatorPayload,
        currentOperation: null,
        terminalReceipts: appendLifecycleTerminalReceipt(value.coordinatorPayload.terminalReceipts, {
          schema: 'LIFECYCLE_TERMINAL_RECEIPT_V1',
          operationId: operation!.operationId,
          kind: operation!.kind,
          outcome: 'ROLLED_BACK',
          completedAtMs: input.nowMs,
          finalStoreRevision,
          summaryCode: 'PORTABLE_RESTORE_TARGET_CRASH_ROLLBACK',
        }),
      },
    };
  });
}

/** Waits for the loaded Core to archive one activation operation or expose its durable failure. */
export async function waitForLifecycleActivation(input: {
  readonly storePath: string;
  readonly operationId: string;
  readonly timeoutMs: number;
  readonly pollIntervalMs: number;
}): Promise<void> {
  const store = new InstallationLifecycleStore(input.storePath);
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    const current = store.read();
    const receipt = current?.coordinatorPayload.terminalReceipts.find(({ operationId }) => operationId === input.operationId);
    if (receipt?.outcome === 'COMPLETED') return;
    if (
      receipt !== undefined ||
      current?.launcherControl.operationalHealth === 'REPAIR_REQUIRED' ||
      current?.launcherControl.operationControl?.status === 'FAILED'
    ) {
      throw new Error('INSTALLATION_LIFECYCLE_ACTIVATION_DID_NOT_COMPLETE');
    }
    if (Date.now() >= deadline) throw new Error('INSTALLATION_LIFECYCLE_ACTIVATION_TIMEOUT');
    await new Promise((resolve) => setTimeout(resolve, input.pollIntervalMs));
  }
}

/** Resumes manifest-last cleanup and the terminal CAS after target attestation. */
export function finalizeInstallActivation(input: {
  readonly storePath: string;
  readonly baton: InstallationLifecycleLockBaton;
  readonly operationId: string;
  readonly nowMs: number;
}): void {
  if (!input.baton.isHeld()) throw new Error('INSTALLATION_LIFECYCLE_BATON_NOT_HELD');
  const store = new InstallationLifecycleStore(input.storePath);
  const current = store.read();
  const operation = current?.coordinatorPayload.currentOperation;
  if (
    current === null ||
    current.launcherControl.installationState.mode !== 'ACTIVE' ||
    operation?.operationId !== input.operationId ||
    operation.kind !== 'INSTALL' ||
    operation.phasePayload.phase !== 'FINALIZING' ||
    operation.phasePayload.operationArtifact === null ||
    operation.phasePayload.activationReceipt === null ||
    operation.phasePayload.activationReceipt.operationId !== operation.operationId ||
    operation.phasePayload.activationReceipt.pairRef.pairSha256 !== sha256Scj1(current.launcherControl.installationState.activePair) ||
    current.launcherControl.applicationBarrier.mode !== 'CLOSED' ||
    current.launcherControl.launcherView !== null ||
    current.launcherControl.operationControl?.status !== 'RUNNING'
  ) {
    throw new Error('INSTALL_FINALIZATION_CONTEXT_INVALID');
  }
  const descriptor = operation.phasePayload.operationArtifact;
  removeLifecycleOperationArtifact({
    descriptor,
    operationId: operation.operationId,
    kind: operation.kind,
    operationsRoot: current.coordinatorPayload.roots.operationsRoot,
  });
  try {
    lstatSync(descriptor.root);
    throw new Error('INSTALL_OPERATION_ARTIFACT_STILL_PRESENT');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  store.compareAndSwap(current.launcherControl.storeRevision, input.baton, (value) => {
    const liveOperation = value.coordinatorPayload.currentOperation;
    if (liveOperation?.operationId !== operation.operationId || liveOperation.kind !== 'INSTALL' || liveOperation.phasePayload.phase !== 'FINALIZING')
      throw new Error('INSTALL_FINALIZATION_CONTEXT_CHANGED');
    const finalStoreRevision = value.launcherControl.storeRevision + 1;
    const terminal: LifecycleTerminalReceipt = {
      schema: 'LIFECYCLE_TERMINAL_RECEIPT_V1',
      operationId: operation.operationId,
      kind: operation.kind,
      outcome: 'COMPLETED',
      completedAtMs: input.nowMs,
      finalStoreRevision,
      summaryCode: 'INSTALL_COMPLETED',
    };
    return {
      ...value,
      launcherControl: {
        ...value.launcherControl,
        storeRevision: finalStoreRevision,
        operationalHealth: 'HEALTHY',
        applicationBarrier: {
          mode: 'OPEN',
          revision: value.launcherControl.applicationBarrier.revision + 1,
          reason: 'INSTALL_ACTIVATED',
          sinceMs: input.nowMs,
        },
        operationControl: null,
      },
      coordinatorPayload: {
        ...value.coordinatorPayload,
        currentOperation: null,
        terminalReceipts: appendLifecycleTerminalReceipt(value.coordinatorPayload.terminalReceipts, terminal),
      },
    };
  });
}

/** Version-aware target attestation and terminal CAS owner used by the loaded Core. */
export async function attestStableCoreActivation(input: {
  readonly storePath: string;
  readonly generationsRoot: string;
  readonly backupRoot?: string | undefined;
  readonly baton: InstallationLifecycleLockBaton;
  readonly pair: ActivePair;
  readonly launchAttemptToken: string | null;
  readonly uiRoot: string;
  readonly nowMs: number;
  readonly service: CoreServiceController;
  readonly serviceDescriptor: CoreServiceDescriptor;
}): Promise<boolean> {
  if (!input.baton.isHeld()) throw new Error('INSTALLATION_LIFECYCLE_BATON_NOT_HELD');
  assertDirectDirectory(input.uiRoot, 'STABLE_CORE_UI_ATTESTATION_FAILED');
  const store = new InstallationLifecycleStore(input.storePath);
  const stable = readStableLauncherStoreFile(input.storePath);
  if (
    stable.launcherControl.installationState.mode !== 'ACTIVE' ||
    sha256Scj1(stable.launcherControl.installationState.activePair) !== sha256Scj1(input.pair)
  ) {
    throw new Error('STABLE_CORE_PAIR_ATTESTATION_FAILED');
  }
  if (
    input.launchAttemptToken === null &&
    stable.launcherControl.launcherView === null &&
    stable.launcherControl.applicationBarrier.mode === 'OPEN' &&
    stable.launcherControl.operationalHealth === 'HEALTHY'
  )
    return true;
  let current = stable.storeVersion === 3 ? store.readV3() : store.readBeforePortableRestore();
  if (current === null) throw new Error('STABLE_CORE_LIFECYCLE_STORE_ABSENT');
  if (input.launchAttemptToken === null) {
    const operation = current.coordinatorPayload.currentOperation;
    if (
      current.storeVersion === 3 &&
      operation?.kind === 'PACKAGE_UPGRADE' &&
      operation.phasePayload.phase === 'FINALIZING' &&
      current.launcherControl.launcherView === null
    ) {
      if (input.backupRoot === undefined) throw new Error('PACKAGE_UPGRADE_BACKUP_ROOT_REQUIRED');
      if (current.launcherControl.operationControl?.status === 'ROLLED_BACK') {
        await finalizePackageUpgradeRollback({
          storePath: input.storePath,
          generationsRoot: input.generationsRoot,
          backupRoot: input.backupRoot,
          baton: input.baton,
          operationId: operation.operationId,
          nowMs: input.nowMs,
        });
      } else {
        await finalizePackageUpgradeActivation({
          storePath: input.storePath,
          generationsRoot: input.generationsRoot,
          backupRoot: input.backupRoot,
          baton: input.baton,
          operationId: operation.operationId,
          nowMs: input.nowMs,
        });
      }
      return true;
    }
    if (
      operation?.kind === 'PORTABLE_RESTORE_ACTIVATION' &&
      current.launcherControl.launcherView === null &&
      ['RESTART_VERIFYING', 'FINALIZING'].includes(operation.phasePayload.phase)
    ) {
      if (current.launcherControl.operationControl?.status === 'ROLLED_BACK') {
        finalizePortableRestoreRollback({
          storePath: input.storePath,
          generationsRoot: input.generationsRoot,
          baton: input.baton,
          operationId: operation.operationId,
          nowMs: input.nowMs,
        });
      } else {
        finalizePortableRestoreActivation({
          storePath: input.storePath,
          baton: input.baton,
          operationId: operation.operationId,
          nowMs: input.nowMs,
        });
      }
      return true;
    }
    return (
      current.launcherControl.launcherView === null &&
      current.launcherControl.applicationBarrier.mode === 'OPEN' &&
      current.launcherControl.operationalHealth === 'HEALTHY'
    );
  }
  const view = current.launcherControl.launcherView;
  const operation = current.coordinatorPayload.currentOperation;
  const serviceRef = current.coordinatorPayload.serviceRef;
  const { definitionDigest } = await attestStableCoreService(input.service, input.serviceDescriptor);
  if (
    serviceRef === null ||
    serviceRef.serviceKind !== input.service.serviceKind ||
    serviceRef.serviceId !== input.service.serviceId ||
    serviceRef.definitionPath !== input.service.definitionPath ||
    serviceRef.definitionDigest !== definitionDigest
  ) {
    throw new Error('STABLE_CORE_SERVICE_ATTESTATION_FAILED');
  }
  const attempt = view?.launchAttempt;
  const targetAttempt = view?.activationPhase === 'RESTART_VERIFYING' && attempt?.phase === 'TARGET' && view.targetPair.pairId === input.pair.pairId;
  const rollbackAttempt = view?.activationPhase === 'ROLLING_BACK' && attempt?.phase === 'ROLLBACK_PREVIOUS' && view.previousPair?.pairId === input.pair.pairId;
  if (
    attempt?.attemptId !== input.launchAttemptToken ||
    operation === null ||
    current.launcherControl.operationControl?.status !== 'RUNNING' ||
    (!targetAttempt && !rollbackAttempt)
  ) {
    throw new Error('STABLE_CORE_ACTIVATION_CONTEXT_INVALID');
  }
  const receipt = {
    schema: 'LIFECYCLE_ACTIVATION_RECEIPT_V1' as const,
    operationId: operation.operationId,
    pairRef: { pairId: input.pair.pairId, pairSha256: sha256Scj1(input.pair) },
    activePairBindingId: input.pair.activePairBindingId,
    serviceDefinitionDigest: definitionDigest,
    buildIdentity: input.pair.buildIdentity,
    schemaFamily: input.pair.schemaFamily,
    schemaVersion: input.pair.schemaVersion,
    restoreEpoch: input.pair.restoreEpoch,
    health: 'PASSED' as const,
    ui: 'PASSED' as const,
    observedAtMs: input.nowMs,
  };

  if (current.storeVersion === 3 && operation.kind === 'PACKAGE_UPGRADE') {
    if (input.backupRoot === undefined) throw new Error('PACKAGE_UPGRADE_BACKUP_ROOT_REQUIRED');
    if (rollbackAttempt) {
      current = store.compareAndSwapV3(current.launcherControl.storeRevision, input.baton, (live) => {
        const liveOperation = live.coordinatorPayload.currentOperation;
        const liveState = live.launcherControl.installationState;
        if (
          liveOperation?.kind !== 'PACKAGE_UPGRADE' ||
          liveOperation.operationId !== operation.operationId ||
          !['ACTIVATING', 'RESTART_VERIFYING'].includes(liveOperation.phasePayload.phase) ||
          live.launcherControl.launcherView?.activationPhase !== 'ROLLING_BACK' ||
          live.launcherControl.launcherView.launchAttempt?.attemptId !== input.launchAttemptToken ||
          liveState.mode !== 'ACTIVE' ||
          liveState.activePair.pairId !== input.pair.pairId
        ) {
          throw new Error('PACKAGE_UPGRADE_ROLLBACK_CONTEXT_CHANGED');
        }
        return {
          ...live,
          launcherControl: {
            ...live.launcherControl,
            storeRevision: live.launcherControl.storeRevision + 1,
            launcherView: null,
            operationControl: {
              operationId: liveOperation.operationId,
              kindToken: liveOperation.kind,
              status: 'ROLLED_BACK',
              updatedAtMs: input.nowMs,
            },
          },
        };
      });
      await finalizePackageUpgradeRollback({
        storePath: input.storePath,
        generationsRoot: input.generationsRoot,
        backupRoot: input.backupRoot,
        baton: input.baton,
        operationId: operation.operationId,
        nowMs: input.nowMs,
      });
      return true;
    }
    if (!targetAttempt || !['ACTIVATING', 'RESTART_VERIFYING'].includes(operation.phasePayload.phase)) {
      throw new Error('PACKAGE_UPGRADE_TARGET_CONTEXT_INVALID');
    }
    if (operation.phasePayload.phase === 'ACTIVATING') {
      current = store.compareAndSwapV3(current.launcherControl.storeRevision, input.baton, (live) => {
        const liveOperation = live.coordinatorPayload.currentOperation;
        if (
          liveOperation?.kind !== 'PACKAGE_UPGRADE' ||
          liveOperation.operationId !== operation.operationId ||
          liveOperation.phasePayload.phase !== 'ACTIVATING'
        )
          throw new Error('PACKAGE_UPGRADE_PHASE_CHANGED');
        return {
          ...live,
          launcherControl: { ...live.launcherControl, storeRevision: live.launcherControl.storeRevision + 1 },
          coordinatorPayload: {
            ...live.coordinatorPayload,
            currentOperation: {
              ...liveOperation,
              phasePayload: { ...liveOperation.phasePayload, phase: 'RESTART_VERIFYING' },
            },
          },
        };
      });
    }
    await finalizePackageUpgradeActivation({
      storePath: input.storePath,
      generationsRoot: input.generationsRoot,
      backupRoot: input.backupRoot,
      baton: input.baton,
      operationId: operation.operationId,
      activationReceipt: receipt,
      launchAttemptToken: input.launchAttemptToken,
      nowMs: input.nowMs,
    });
    return true;
  }

  if (operation.kind === 'BASELINE_ADOPT') {
    if (!targetAttempt) throw new Error('BASELINE_ACTIVATION_CONTEXT_INVALID');
    if (operation.phasePayload.phase !== 'RESTART_VERIFYING') throw new Error('BASELINE_ACTIVATION_PHASE_INVALID');
    store.compareAndSwap(current.launcherControl.storeRevision, input.baton, (value) => ({
      ...value,
      launcherControl: {
        ...value.launcherControl,
        storeRevision: value.launcherControl.storeRevision + 1,
        launcherView: null,
      },
      coordinatorPayload: {
        ...value.coordinatorPayload,
        currentOperation: {
          ...operation,
          phasePayload: { ...operation.phasePayload, phase: 'TARGET_ATTESTED', activationReceipt: receipt },
        },
      },
    }));
    return false;
  }
  if (operation.kind === 'PORTABLE_RESTORE_ACTIVATION') {
    if (current.storeVersion === 1) throw new Error('PORTABLE_RESTORE_STORE_VERSION_INVALID');
    const restoreCurrent = advancePortableRestoreToRestartVerifying(
      store,
      current,
      input.baton,
      stableLauncherPlatformPolicyForService(input.service.serviceKind),
    );
    const restoreOperation = restoreCurrent.coordinatorPayload.currentOperation;
    if (restoreOperation?.kind !== 'PORTABLE_RESTORE_ACTIVATION') {
      throw new Error('PORTABLE_RESTORE_ACTIVATION_CONTEXT_INVALID');
    }
    const facts = restoreFacts(restoreCurrent);
    if (
      facts.handoffDigest !== restoreOperation.phasePayload.handoffDigest ||
      sha256Scj1(pairRef(facts.previousPair)) !== sha256Scj1(restoreOperation.phasePayload.previousPairRef) ||
      sha256Scj1(pairRef(facts.targetPair)) !== sha256Scj1(restoreOperation.phasePayload.targetPairRef) ||
      sha256Scj1(facts.previousPair) !== sha256Scj1(view!.previousPair) ||
      sha256Scj1(facts.targetPair) !== sha256Scj1(view!.targetPair)
    ) {
      throw new Error('PORTABLE_RESTORE_ACTIVATION_FACTS_INVALID');
    }
    if (rollbackAttempt) {
      if (sha256Scj1(facts.previousPair) !== sha256Scj1(input.pair)) {
        throw new Error('PORTABLE_RESTORE_ROLLBACK_PAIR_INVALID');
      }
      store.compareAndSwap(restoreCurrent.launcherControl.storeRevision, input.baton, (value) => {
        const live = value.coordinatorPayload.currentOperation;
        const liveState = value.launcherControl.installationState;
        if (
          live?.operationId !== restoreOperation.operationId ||
          live.kind !== 'PORTABLE_RESTORE_ACTIVATION' ||
          live.phasePayload.phase !== 'RESTART_VERIFYING' ||
          value.launcherControl.launcherView?.activationPhase !== 'ROLLING_BACK' ||
          value.launcherControl.launcherView.launchAttempt?.attemptId !== input.launchAttemptToken ||
          liveState.mode !== 'ACTIVE' ||
          sha256Scj1(liveState.activePair) !== sha256Scj1(facts.previousPair)
        ) {
          throw new Error('PORTABLE_RESTORE_ROLLBACK_CONTEXT_CHANGED');
        }
        return {
          ...value,
          launcherControl: {
            ...value.launcherControl,
            storeRevision: value.launcherControl.storeRevision + 1,
            launcherView: null,
            operationControl: {
              operationId: restoreOperation.operationId,
              kindToken: restoreOperation.kind,
              status: 'ROLLED_BACK',
              updatedAtMs: input.nowMs,
            },
          },
        };
      });
      finalizePortableRestoreRollback({
        storePath: input.storePath,
        generationsRoot: input.generationsRoot,
        baton: input.baton,
        operationId: restoreOperation.operationId,
        nowMs: input.nowMs,
      });
      return true;
    }
    if (!targetAttempt || sha256Scj1(facts.targetPair) !== sha256Scj1(input.pair)) {
      throw new Error('PORTABLE_RESTORE_TARGET_PAIR_INVALID');
    }
    store.compareAndSwap(restoreCurrent.launcherControl.storeRevision, input.baton, (value) => ({
      ...value,
      launcherControl: {
        ...value.launcherControl,
        storeRevision: value.launcherControl.storeRevision + 1,
        launcherView: null,
      },
      coordinatorPayload: {
        ...value.coordinatorPayload,
        currentOperation: {
          ...restoreOperation,
          phasePayload: { ...restoreOperation.phasePayload, phase: 'FINALIZING', activationReceipt: receipt },
        },
      },
    }));
    finalizePortableRestoreActivation({
      storePath: input.storePath,
      baton: input.baton,
      operationId: restoreOperation.operationId,
      nowMs: input.nowMs,
    });
    return true;
  }
  if (
    operation.kind !== 'INSTALL' ||
    !targetAttempt ||
    operation.phasePayload.phase !== 'RESTART_VERIFYING' ||
    operation.phasePayload.operationArtifact === null
  ) {
    throw new Error('INSTALL_ACTIVATION_PHASE_INVALID');
  }
  store.compareAndSwap(current.launcherControl.storeRevision, input.baton, (value) => ({
    ...value,
    launcherControl: {
      ...value.launcherControl,
      storeRevision: value.launcherControl.storeRevision + 1,
      launcherView: null,
    },
    coordinatorPayload: {
      ...value.coordinatorPayload,
      currentOperation: {
        ...operation,
        phasePayload: { ...operation.phasePayload, phase: 'FINALIZING', activationReceipt: receipt },
      },
    },
  }));
  finalizeInstallActivation({
    storePath: input.storePath,
    baton: input.baton,
    operationId: operation.operationId,
    nowMs: input.nowMs,
  });
  return true;
}
