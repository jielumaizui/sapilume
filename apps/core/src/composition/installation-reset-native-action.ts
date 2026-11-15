import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import type { InstallationResetPlan } from './installation-reset.js';
import { InstallationResetRefused } from './installation-reset-errors.js';
import type { InstallationResetProgress, InstallationResetProgressValue } from './installation-reset-progress.js';
import { lifecycleMutationSettlement } from './lifecycle-external-effects.js';

/** Qualification is necessary; the caller must also hold the original archived Core lock. */
export function assertResetMutationRecoveryQualified(pending: InstallationResetProgressValue['pending'] | undefined, plan: InstallationResetPlan): void {
  if (
    pending != null &&
    (process.platform !== 'darwin' ||
      pending.kind !== 'EFFECT' ||
      pending.retirement === undefined ||
      plan.sourceFamily === 'retired-project-family' ||
      pending.retirement.path !== [...plan.externalEffects].reverse()[pending.index]?.objectRef ||
      pending.retirement.parentDev !== pending.retirement.fileDev)
  )
    throw new InstallationResetRefused('INSTALLATION_RESET_TARGET_REFUSED', 'native mutation retirement is unconfirmed; no further reset writes are allowed');
}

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
