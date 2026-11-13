import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { InstallationResetRefused } from './installation-reset-errors.js';
import type { InstallationResetProgress } from './installation-reset-progress.js';
import { lifecycleMutationSettlement } from './lifecycle-external-effects.js';

/** Clear an intent only after its owner has returned and any native process has retired. */
export async function completeResetMutation(progress: InstallationResetProgress, operation: () => Promise<void>): Promise<void> {
  if (progress.value.pending === null) throw new Error('INSTALLATION_RESET_MUTATION_INTENT_REQUIRED');
  try {
    await operation();
  } catch (error) {
    const retirement = lifecycleMutationSettlement(error);
    if (retirement === null) cleanupAndRethrow(error, 'reset mutation and settled intent publication failed', [() => progress.write({ pending: null })]);
    const settlement = retirement.then(() => progress.write({ pending: null }));
    const failure = new InstallationResetRefused('INSTALLATION_RESET_CLEANUP_INCOMPLETE', 'native mutation retirement remains pending', error);
    Object.defineProperty(failure, 'processSettlement', { value: settlement });
    void settlement.catch(() => undefined);
    throw failure;
  }
  progress.write({ pending: null });
}
