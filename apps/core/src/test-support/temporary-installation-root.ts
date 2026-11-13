import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { removeUtf8RegularFileIfMissingOrExact } from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { coreInstanceLockArbitrationPath } from '../composition/core-instance-lock-policy.js';

/** Contains both installation-root and control-root callers' sibling arbitration files. */
export function createInstallationFixtureRoot(prefix: string, cleanupRoots: string[]): string {
  const container = mkdtempSync(prefix);
  cleanupRoots.push(container);
  const root = join(container, 'installation', 'root');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

/** Called after fixture children/leases retire; preserves the measured path depth. */
export function removeInstallationFixtureRootGate(root: string): void {
  const absolute = resolve(root);
  const parent = secureNativeFiles.describeDirectory(dirname(absolute), false);
  const canonical = join(realpathSync.native(dirname(absolute)), basename(absolute));
  removeUtf8RegularFileIfMissingOrExact(coreInstanceLockArbitrationPath(canonical), 'SAPILUME_PROCESS_DIRECTORY_LOCK_ARBITRATION_V1\n', parent);
}
