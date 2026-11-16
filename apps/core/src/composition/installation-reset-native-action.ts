import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { InstallationResetRefused } from './installation-reset-errors.js';
import type { InstallationResetProgress } from './installation-reset-progress.js';
import { lifecycleMutationSettlement } from './lifecycle-external-effects.js';

/** Clear an intent only after its owner has returned and any native process has retired. */
export async function completeResetMutation(progress: InstallationResetProgress, operation: () => Promise<void>, nativePublishesIntent = false): Promise<void> {
  if (!nativePublishesIntent && progress.value.pending === null) throw new Error('INSTALLATION_RESET_MUTATION_INTENT_REQUIRED');
  if (nativePublishesIntent && progress.value.pending !== null) throw new Error('INSTALLATION_RESET_MUTATION_ALREADY_PENDING');
  const clear = () => {
    if (progress.value.pending !== null) progress.write({ pending: null });
  };
  try {
    await operation();
  } catch (error) {
    const retirement = lifecycleMutationSettlement(error);
    if (retirement === null) cleanupAndRethrow(error, 'reset mutation and settled intent publication failed', [clear]);
    const settlement = retirement.then(clear);
    const failure = new InstallationResetRefused('INSTALLATION_RESET_CLEANUP_INCOMPLETE', 'native mutation retirement remains pending', error);
    Object.defineProperty(failure, 'processSettlement', { value: settlement });
    void settlement.catch(() => undefined);
    throw failure;
  }
  clear();
}
