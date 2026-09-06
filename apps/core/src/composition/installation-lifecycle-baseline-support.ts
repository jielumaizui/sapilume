import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import type { InstallLayout } from './install-layout.js';
import { type CurrentInstallationLifecyclePayload, parseCurrentInstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { acquireInstallerOperationLock } from './installer-operation-lock.js';
import { type LegacyInstallationSnapshot, restoreLegacyPermissionRepairs } from './legacy-installation-snapshot.js';
import { appendLifecycleTerminalReceipt } from './lifecycle-terminal-receipts.js';

export const invalid = (detail: string): Error => new Error(`INSTALLATION_LIFECYCLE_BASELINE_INVALID: ${detail}`);
export const digest = (value: Uint8Array): string => createHash('sha256').update(value).digest('hex');
export const pairDigest = (value: unknown): string => digest(Buffer.from(canonicalJsonScj1(value, invalid), 'utf8'));

interface ReleasableLifecycleResource {
  isHeld(): boolean;
  release(): void;
}

export function releaseHeldResources(resources: readonly (ReleasableLifecycleResource | null)[]): unknown[] {
  const failures: unknown[] = [];
  for (const resource of resources) {
    if (resource?.isHeld()) {
      try {
        resource.release();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  return failures;
}

export function finishResourceScope(failure: { readonly error: unknown } | null, cleanupFailures: readonly unknown[], message: string): void {
  if (failure !== null) {
    if (cleanupFailures.length > 0) throw new AggregateError([failure.error, ...cleanupFailures], message);
    throw failure.error;
  }
  if (cleanupFailures.length > 0) throw new AggregateError(cleanupFailures, message);
}

export function acquireBaselineLegacyLockPair(
  dataDir: string,
  owners: {
    readonly acquireCore: (path: string) => ReturnType<typeof acquireCoreInstanceLock>;
    readonly acquireInstaller: (path: string) => ReturnType<typeof acquireInstallerOperationLock>;
  } = { acquireCore: acquireCoreInstanceLock, acquireInstaller: acquireInstallerOperationLock },
): {
  readonly core: ReturnType<typeof acquireCoreInstanceLock>;
  readonly installer: ReturnType<typeof acquireInstallerOperationLock>;
} {
  const core = owners.acquireCore(dataDir);
  try {
    return { core, installer: owners.acquireInstaller(dataDir) };
  } catch (error) {
    cleanupAndRethrow(error, 'baseline second lock acquisition and first lock cleanup both failed', [() => core.release()]);
  }
}

export async function runBaselineDatabaseScope<T>(database: { close(): void }, work: () => Promise<T>): Promise<T> {
  let result: T;
  try {
    result = await work();
  } catch (error) {
    cleanupAndRethrow(error, 'legacy database work and close both failed', [() => database.close()]);
  }
  database.close();
  return result;
}

export function completeBaselineAdoptionPayload(
  value: CurrentInstallationLifecyclePayload,
  operationId: string,
  barrierSinceMs: number,
  completedAtMs: number,
): CurrentInstallationLifecyclePayload {
  const finalStoreRevision = value.launcherControl.storeRevision + 1;
  return parseCurrentInstallationLifecyclePayload({
    ...value,
    launcherControl: {
      ...value.launcherControl,
      storeRevision: finalStoreRevision,
      applicationBarrier: {
        mode: 'OPEN',
        revision: value.launcherControl.applicationBarrier.revision + 1,
        reason: 'BASELINE_ADOPTED',
        sinceMs: barrierSinceMs,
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
        operationId,
        kind: 'BASELINE_ADOPT',
        outcome: 'COMPLETED',
        completedAtMs,
        finalStoreRevision,
        summaryCode: 'BASELINE_ADOPTED',
      }),
    },
  });
}

export function derivedUuid(operationId: string, domain: string): string {
  const bytes = createHash('sha256').update(`sapilume-baseline/${domain}\0${operationId}`, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function legacyServiceDescriptor(layout: InstallLayout): CoreServiceDescriptor {
  return {
    programArguments: [layout.nodePath, layout.coreMainPath, 'serve', '--data-dir', layout.dataDir],
    environment: {},
    stdoutPath: join(layout.dataDir, 'logs', 'core.stdout.log'),
    stderrPath: join(layout.dataDir, 'logs', 'core.stderr.log'),
  };
}

export async function waitFor(input: { readonly timeoutMs: number; readonly pollMs: number; readonly condition: () => Promise<boolean> }): Promise<void> {
  const deadline = Date.now() + input.timeoutMs;
  while (!(await input.condition())) {
    if (Date.now() >= deadline) throw invalid('bounded native transition timed out');
    await new Promise((resolve) => setTimeout(resolve, input.pollMs));
  }
}

export async function recoverLegacyPreSwitchState(input: {
  readonly primaryFailure: unknown;
  readonly permissionSnapshot: LegacyInstallationSnapshot | null;
  readonly restoreLegacyDatabaseMode: (() => void) | null;
  readonly launcher: CoreServiceController;
  readonly oldDescriptor: CoreServiceDescriptor;
  readonly oldDefinition: string;
}): Promise<void> {
  const recoveryFailures: unknown[] = [];
  if (input.restoreLegacyDatabaseMode !== null) {
    try {
      input.restoreLegacyDatabaseMode();
    } catch (error) {
      recoveryFailures.push(error);
    }
  }
  if (input.permissionSnapshot !== null) {
    try {
      restoreLegacyPermissionRepairs(input.permissionSnapshot);
    } catch (error) {
      recoveryFailures.push(error);
    }
  }
  if (input.launcher.readInstalledDefinition() === input.oldDefinition) {
    try {
      await input.launcher.install(input.oldDescriptor);
    } catch (error) {
      recoveryFailures.push(error);
    }
  }
  if (recoveryFailures.length > 0) {
    throw new AggregateError([input.primaryFailure, ...recoveryFailures], 'baseline pre-switch recovery did not restore the exact legacy state');
  }
}
