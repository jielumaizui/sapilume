import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { InstallLayout } from './install-layout.js';
import { type LegacyInstallationSnapshot, restoreLegacyPermissionRepairs } from './legacy-installation-snapshot.js';

export const invalid = (detail: string): Error => new Error(`INSTALLATION_LIFECYCLE_BASELINE_INVALID: ${detail}`);
export const digest = (value: Uint8Array): string => createHash('sha256').update(value).digest('hex');
export const pairDigest = (value: unknown): string => digest(Buffer.from(canonicalJsonScj1(value, invalid), 'utf8'));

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
