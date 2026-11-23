import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { InstallationResetRefused } from './installation-reset-errors.js';
import type { InstallationResetProgress } from './installation-reset-progress.js';
import { lifecycleMutationSettlement } from './lifecycle-external-effects.js';

const invalid = (detail: string, cause?: unknown): InstallationResetRefused => new InstallationResetRefused('INSTALLATION_RESET_TARGET_REFUSED', detail, cause);

function resetUnlinkTargetAbsent(witness: NativeLocalUnlinkWitness): boolean {
  let parent: DirectoryScanHandle;
  try {
    parent = directoryScan.open(dirname(witness.path), witness.parentDev, witness.parentIno);
  } catch (error) {
    throw invalid('native unlink parent identity differs or is unavailable', error);
  }
  try {
    directoryScan.stat(parent, basename(witness.path));
    return false;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return true;
    throw error;
  } finally {
    directoryScan.close(parent);
  }
}

export function retryResetUnlink(expected: NativeLocalUnlinkWitness, remove: ((intent: NativeUnlinkIntent) => void) | null): void {
  if (remove === null) throw invalid('pending native unlink owner is unavailable');
  if (resetUnlinkTargetAbsent(expected)) return;
  remove((observed) => {
    if (canonicalJsonScj1(observed) !== canonicalJsonScj1(expected)) throw invalid('native unlink target identity differs from pending reset intent');
  });
  if (!resetUnlinkTargetAbsent(expected)) throw invalid('native registration remained after reset removal');
}

/** On success the caller publishes the cursor and clears the intent in the same durable write. */
export async function completeResetMutation(
  progress: InstallationResetProgress,
  operation: () => Promise<void>,
  intent: 'PUBLISHED' | 'NATIVE_UNLINK' | 'RETAIN_ON_FAILURE' = 'PUBLISHED',
): Promise<void> {
  if (intent !== 'NATIVE_UNLINK' && progress.value.pending === null) throw new Error('INSTALLATION_RESET_MUTATION_INTENT_REQUIRED');
  if (intent === 'NATIVE_UNLINK' && progress.value.pending !== null) throw new Error('INSTALLATION_RESET_MUTATION_ALREADY_PENDING');
  const clear = () => {
    // Even a retired CLI can have changed the original registration. Keep
    // unconfirmed intent so a retry cannot act on a replacement registration.
    if (intent !== 'RETAIN_ON_FAILURE' && progress.value.pending !== null) progress.write({ pending: null });
  };
  try {
    await operation();
  } catch (error) {
    // A failed verification after the owner retired must still reenter in read-only verification.
    if (progress.value.pending?.kind === 'EFFECT_SETTLED') throw error;
    const retirement = lifecycleMutationSettlement(error);
    // Re-resolving this account after a possibly committed delete could select
    // a new item, including an item in another Keychain on the search list.
    if (
      progress.value.pending?.kind === 'CREDENTIAL' &&
      error instanceof Error &&
      'code' in error &&
      error.code === 'MACOS_KEYCHAIN_DELETE_OUTCOME_UNCONFIRMED'
    )
      throw error;
    if (retirement === null) cleanupAndRethrow(error, 'reset mutation and settled intent publication failed', [clear]);
    const settlement = retirement.then(clear);
    const failure = new InstallationResetRefused('INSTALLATION_RESET_CLEANUP_INCOMPLETE', 'native mutation retirement remains pending', error);
    Object.defineProperty(failure, 'processSettlement', { value: settlement });
    void settlement.catch(() => undefined);
    throw failure;
  }
}
import { basename, dirname } from 'node:path';
import type { NativeLocalUnlinkWitness, NativeUnlinkIntent } from '@sapilume/agent-connector-bridge/secure-native-files';
import { type DirectoryScanHandle, directoryScan } from '../platform/directory-scan.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
