import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { ActivePair } from './installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { readStableLauncherStoreFile, writeStableLauncherStoreFile } from './stable-launcher-files.js';

const invalid = (detail: string): Error => new Error(`STABLE_CORE_BOOTSTRAP_INVALID: ${detail}`);
const digest = (value: unknown): string =>
  createHash('sha256')
    .update(Buffer.from(canonicalJsonScj1(value, invalid), 'utf8'))
    .digest('hex');

/** One stable service attestation shared by version-aware target and opaque rollback bootstrap paths. */
export async function attestStableCoreService(
  service: CoreServiceController,
  descriptor: CoreServiceDescriptor,
): Promise<{ readonly definitionDigest: string }> {
  const expected = service.renderDefinition(descriptor);
  const installed = service.readInstalledDefinition();
  const owned = await service.ownsRuntime({ pid: process.pid, parentPid: process.ppid });
  if (installed !== expected || !owned) throw invalid('native service binding is not exact');
  return Object.freeze({
    definitionDigest: createHash('sha256').update(Buffer.from(expected, 'utf8')).digest('hex'),
  });
}

/**
 * Cross-version previous-pair acknowledgement. It reads and writes only the
 * frozen launcher projection, leaving an unknown coordinator payload byte-for-byte
 * opaque for the matching current installer/coordinator to finalize later.
 */
export async function acknowledgeStableRollbackBootstrap(input: {
  readonly storePath: string;
  readonly baton: InstallationLifecycleLockBaton;
  readonly pair: ActivePair;
  readonly launchAttemptToken: string;
  readonly uiRoot: string;
  readonly nowMs: number;
  readonly service: CoreServiceController;
  readonly serviceDescriptor: CoreServiceDescriptor;
}): Promise<void> {
  if (!input.baton.isHeld()) throw invalid('lifecycle baton is not held');
  const ui = lstatSync(input.uiRoot);
  if (!ui.isDirectory() || ui.isSymbolicLink()) throw invalid('UI root is not one direct directory');
  await attestStableCoreService(input.service, input.serviceDescriptor);
  const stable = readStableLauncherStoreFile(input.storePath);
  const control = stable.launcherControl;
  const view = control.launcherView;
  const attempt = view?.launchAttempt;
  if (
    control.installationState.mode !== 'ACTIVE' ||
    digest(control.installationState.activePair) !== digest(input.pair) ||
    control.applicationBarrier.mode !== 'CLOSED' ||
    control.operationControl?.status !== 'RUNNING' ||
    view?.activationPhase !== 'ROLLING_BACK' ||
    view.previousPair === null ||
    digest(view.previousPair) !== digest(input.pair) ||
    attempt?.phase !== 'ROLLBACK_PREVIOUS' ||
    attempt.attemptId !== input.launchAttemptToken ||
    attempt.pairId !== input.pair.pairId ||
    view.operationId !== control.operationControl.operationId
  ) {
    throw invalid('rollback launch context is stale or foreign');
  }
  writeStableLauncherStoreFile(
    input.storePath,
    control.storeRevision,
    {
      ...control,
      storeRevision: control.storeRevision + 1,
      launcherView: null,
      operationControl: {
        ...control.operationControl,
        status: 'ROLLED_BACK',
        updatedAtMs: input.nowMs,
      },
    },
    input.baton,
  );
}
