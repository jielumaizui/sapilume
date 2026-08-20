import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type {
  CoreServiceController,
  CoreServiceDescriptor,
} from '@sapilume/agent-connector-bridge/core-service';
import type { ActivePairV1 } from './installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { removeLifecycleOperationArtifact } from './lifecycle-operation-artifact.js';
import {
  appendLifecycleTerminalReceipt,
  type LifecycleTerminalReceipt,
} from './lifecycle-terminal-receipts.js';

function sha256Scj1(value: unknown): string {
  const invalid = (detail: string): Error => new Error(detail);
  return createHash('sha256').update(Buffer.from(canonicalJsonScj1(value, invalid), 'utf8')).digest('hex');
}

function assertDirectDirectory(path: string, code: string): void {
  const metadata = lstatSync(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(code);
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
    if (receipt !== undefined || current?.launcherControl.operationalHealth === 'REPAIR_REQUIRED'
      || current?.launcherControl.operationControl?.status === 'FAILED') {
      throw new Error('INSTALLATION_LIFECYCLE_ACTIVATION_DID_NOT_COMPLETE');
    }
    if (Date.now() >= deadline) throw new Error('INSTALLATION_LIFECYCLE_ACTIVATION_TIMEOUT');
    await new Promise((resolve) => setTimeout(resolve, input.pollIntervalMs));
  }
}

/** Resumes the manifest-last cleanup and the terminal CAS after a target crash. */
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
  if (current === null || current.launcherControl.installationState.mode !== 'ACTIVE'
    || operation?.operationId !== input.operationId || operation.kind !== 'INSTALL'
    || operation.phasePayload.phase !== 'FINALIZING'
    || operation.phasePayload.operationArtifact === null
    || operation.phasePayload.activationReceipt === null
    || operation.phasePayload.activationReceipt.operationId !== operation.operationId
    || operation.phasePayload.activationReceipt.pairRef.pairSha256
      !== sha256Scj1(current.launcherControl.installationState.activePair)
    || current.launcherControl.applicationBarrier.mode !== 'CLOSED'
    || current.launcherControl.launcherView !== null
    || current.launcherControl.operationControl?.status !== 'RUNNING') {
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
    if (liveOperation?.operationId !== operation.operationId || liveOperation.kind !== 'INSTALL'
      || liveOperation.phasePayload.phase !== 'FINALIZING') throw new Error('INSTALL_FINALIZATION_CONTEXT_CHANGED');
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
  readonly baton: InstallationLifecycleLockBaton;
  readonly pair: ActivePairV1;
  readonly launchAttemptToken: string | null;
  readonly uiRoot: string;
  readonly nowMs: number;
  readonly service: CoreServiceController;
  readonly serviceDescriptor: CoreServiceDescriptor;
}): Promise<boolean> {
  if (!input.baton.isHeld()) throw new Error('INSTALLATION_LIFECYCLE_BATON_NOT_HELD');
  assertDirectDirectory(input.uiRoot, 'STABLE_CORE_UI_ATTESTATION_FAILED');
  const store = new InstallationLifecycleStore(input.storePath);
  const current = store.read();
  if (current === null || current.launcherControl.installationState.mode !== 'ACTIVE'
    || sha256Scj1(current.launcherControl.installationState.activePair) !== sha256Scj1(input.pair)) {
    throw new Error('STABLE_CORE_PAIR_ATTESTATION_FAILED');
  }
  if (input.launchAttemptToken === null) {
    return current.launcherControl.launcherView === null
      && current.launcherControl.applicationBarrier.mode === 'OPEN'
      && current.launcherControl.operationalHealth === 'HEALTHY';
  }
  const view = current.launcherControl.launcherView;
  const operation = current.coordinatorPayload.currentOperation;
  const serviceRef = current.coordinatorPayload.serviceRef;
  const expectedDefinition = input.service.renderDefinition(input.serviceDescriptor);
  const installedDefinition = input.service.readInstalledDefinition();
  const definitionDigest = createHash('sha256').update(Buffer.from(expectedDefinition, 'utf8')).digest('hex');
  const serviceOwned = await input.service.ownsRuntime({ pid: process.pid, parentPid: process.ppid });
  if (serviceRef === null || installedDefinition !== expectedDefinition || !serviceOwned
    || serviceRef.serviceKind !== input.service.serviceKind || serviceRef.serviceId !== input.service.serviceId
    || serviceRef.definitionPath !== input.service.definitionPath || serviceRef.definitionDigest !== definitionDigest) {
    throw new Error('STABLE_CORE_SERVICE_ATTESTATION_FAILED');
  }
  if (view?.activationPhase !== 'RESTART_VERIFYING' || view.launchAttempt?.attemptId !== input.launchAttemptToken
    || view.targetPair.pairId !== input.pair.pairId || operation === null
    || current.launcherControl.operationControl?.status !== 'RUNNING') {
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

  if (operation.kind === 'BASELINE_ADOPT') {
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
  if (operation.kind !== 'INSTALL' || operation.phasePayload.phase !== 'RESTART_VERIFYING'
    || operation.phasePayload.operationArtifact === null) {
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
