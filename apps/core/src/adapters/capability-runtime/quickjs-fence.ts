import { closeSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';

export const CAPABILITY_RUNTIME_FENCE_FILENAME = 'capability-runtime.fence';
export const capabilityRuntimeFencePath = (ownerDirectory: string): string => join(ownerDirectory, CAPABILITY_RUNTIME_FENCE_FILENAME);

/** The caller already excludes new Core parents with the Core/installer lock.
 * Inspect the inherited native fence without adding files to a frozen lifecycle inventory. */
export function assertCapabilityRuntimeQuiescent(ownerDirectory: string, native: Partial<Pick<typeof secureNativeFiles, 'acquireProcessFence'>>): void {
  if (typeof native.acquireProcessFence !== 'function') throw new Error('CAPABILITY_CHILD_FENCE_OWNER_UNAVAILABLE');
  const path = capabilityRuntimeFencePath(ownerDirectory);
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return;
  const descriptor = native.acquireProcessFence(path);
  if (descriptor === null) throw new Error('CAPABILITY_CHILD_TERMINATION_UNCONFIRMED');
  closeSync(descriptor);
}
