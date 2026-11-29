import { randomUUID } from 'node:crypto';
import { basename, dirname, join, relative } from 'node:path';
import type { CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import type { NativeLocalUnlinkWitness, NativeUnlinkIntent } from '@sapilume/agent-connector-bridge/secure-native-files';
import { type DirectoryScanHandle, directoryScan } from '../platform/directory-scan.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import type { InstallationResetOwners, InstallationResetPlan } from './installation-reset-contract.js';
import { InstallationResetRefused } from './installation-reset-errors.js';
import { assertEmptyPublishedRoot } from './installation-reset-files.js';
import { type InstallationResetProgress, type InstallationResetProgressValue, type KeyedRetirementIntent } from './installation-reset-progress.js';
import { isCodexResetEffect, type LifecycleExternalEffectRegistry, lifecycleMutationSettlement } from './lifecycle-external-effects.js';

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

function retryResetUnlink(expected: NativeLocalUnlinkWitness, unlink: ((intent: NativeUnlinkIntent) => void) | null): void {
  if (unlink === null) throw invalid('pending native unlink owner is unavailable');
  if (resetUnlinkTargetAbsent(expected)) return;
  unlink((observed) => {
    if (canonicalJsonScj1(observed) !== canonicalJsonScj1(expected)) throw invalid('native unlink target identity differs from pending reset intent');
  });
  if (!resetUnlinkTargetAbsent(expected)) throw invalid('native registration remained after reset removal');
}

/** On success the caller publishes the cursor and clears the intent in the same durable write. */
export async function completeResetMutation(progress: InstallationResetProgress, operation: () => Promise<void>): Promise<void> {
  if (progress.value.pending === null) throw new Error('INSTALLATION_RESET_MUTATION_INTENT_REQUIRED');
  const clear = () => {
    const pending = progress.value.pending;
    // A closed process does not establish the result of an external change.
    // Only the native effect or its result lookup can settle that intent.
    if (pending?.kind === 'SERVICE' || pending?.kind === 'CREDENTIAL') progress.write({ pending: null });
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

type ResetDirectoryIdentity = Parameters<typeof assertEmptyPublishedRoot>[1];

type ResetMutationRecovery = NativeLocalUnlinkWitness | KeyedRetirementIntent | 'EFFECT_SETTLED' | null;

/** Qualification is necessary; the caller must also hold the original archived Core lock. */
export function qualifyResetMutation(pending: InstallationResetProgressValue['pending'] | undefined, plan: InstallationResetPlan): ResetMutationRecovery {
  if (pending == null) return null;
  if (
    pending.kind === 'HERMES_DISABLE' &&
    process.platform === 'darwin' &&
    plan.sourceFamily === 'sapilume-global-v1' &&
    plan.hermesPlugin != null &&
    plan.externalEffects[plan.externalEffects.length - 1 - pending.index]?.kind === 'hermes-plugin'
  )
    return pending;
  if (pending.kind === 'CODEX_RETIRE' && process.platform === 'darwin' && plan.sourceFamily === 'sapilume-global-v1') {
    const effect = plan.externalEffects[plan.externalEffects.length - 1 - pending.index];
    if (effect !== undefined && isCodexResetEffect(effect.kind) && plan.codexInstances?.[effect.kind] !== undefined) return pending;
  }
  if (
    pending.kind === 'OPENCLAW_RETIRE' &&
    plan.sourceFamily === 'sapilume-global-v1' &&
    plan.openClawPlugin !== undefined &&
    plan.externalEffects[plan.externalEffects.length - 1 - pending.index]?.kind === 'openclaw-plugin-registration'
  )
    return pending;
  if (pending.kind === 'EFFECT_SETTLED' && canRecordRemovalSettlement(plan, pending.index)) return 'EFFECT_SETTLED';
  if (
    process.platform !== 'darwin' ||
    pending.kind !== 'EFFECT' ||
    pending.retirement === undefined ||
    plan.sourceFamily !== 'sapilume-global-v1' ||
    pending.retirement.path !== plan.externalEffects[plan.externalEffects.length - 1 - pending.index]?.objectRef ||
    pending.retirement.parentDev !== pending.retirement.fileDev
  )
    throw new InstallationResetRefused('INSTALLATION_RESET_TARGET_REFUSED', 'native mutation retirement is unconfirmed; no further reset writes are allowed');
  return pending.retirement;
}

function canRecordRemovalSettlement(plan: InstallationResetPlan, index: number): boolean {
  if (process.platform !== 'darwin' || plan.sourceFamily !== 'sapilume-global-v1') return false;
  const kind = plan.externalEffects[plan.externalEffects.length - 1 - index]?.kind;
  return kind === 'codex-marketplace' || kind === 'codex-plugin' || kind === 'openclaw-plugin-registration';
}

export function resetExternalEffects(plan: InstallationResetPlan, owners: InstallationResetOwners): LifecycleExternalEffectRegistry {
  return plan.sourceFamily === 'retired-project-family' ? owners.legacyExternalEffects : owners.managedExternalEffects;
}

export async function finishResetNativeCleanup(
  plan: InstallationResetPlan,
  owners: InstallationResetOwners,
  descriptor: CoreServiceDescriptor,
  published: ResetDirectoryIdentity,
  progress: InstallationResetProgress,
  recovery: ResetMutationRecovery = null,
): Promise<void> {
  if (progress.value.pending !== null && recovery === null) throw invalid('native mutation retirement is unconfirmed; no further reset writes are allowed');
  const effects = resetExternalEffects(plan, owners);
  const context = {
    installationId: plan.installationId,
    ...(plan.sourceFamily === 'sapilume-global-v1'
      ? {
          nativeAssetsSourceRoot: join(plan.recoveryDirectory, 'installation-root', relative(owners.layout.installationRoot, owners.layout.externalAssetsRoot)),
        }
      : {}),
  };
  const ordered = [...plan.externalEffects].reverse();
  const assertStoppedService = async (): Promise<void> => {
    assertEmptyPublishedRoot(plan.dataDir, published);
    const definition = owners.launcher.readInstalledDefinition();
    if (
      (await owners.launcher.isLoaded()) ||
      (definition !== null && (progress.value.serviceRemoved || !plan.service.present || definition !== owners.launcher.renderDefinition(descriptor)))
    )
      throw invalid('native Core service reappeared or changed during reset cleanup');
  };
  const assertCompletedEffectsAbsent = async (): Promise<void> => {
    for (const effect of ordered.slice(0, progress.value.effectsRemoved)) {
      if (!(await effects.queryAbsent([effect], context))) throw invalid('completed native registration reappeared during reset cleanup');
    }
  };
  await assertStoppedService();
  await assertCompletedEffectsAbsent();
  if (recovery !== null && recovery !== 'EFFECT_SETTLED' && 'operationKey' in recovery) {
    const registration = effects.resetRegistration(ordered[recovery.index]!, context);
    const owner = { HERMES_DISABLE: 'hermes', CODEX_RETIRE: 'codex', OPENCLAW_RETIRE: 'openclaw' } as const;
    if (registration?.kind !== owner[recovery.kind]) throw invalid('pending native registration owner is unavailable');
  } else if (recovery !== null) {
    const index = progress.value.effectsRemoved;
    const effect = ordered[index]!;
    if (recovery === 'EFFECT_SETTLED') {
      if (!(await effects.queryAbsent([effect], context))) throw invalid('settled native registration reappeared during reset cleanup');
    } else {
      retryResetUnlink(recovery, effects.prepareRemovalWithNativeIntent(effect, context));
    }
    progress.write({ effectsRemoved: index + 1, pending: null });
  }
  for (let index = progress.value.effectsRemoved; index < ordered.length; index++) {
    const effect = ordered[index]!;
    await assertStoppedService();
    await assertCompletedEffectsAbsent();
    const registration = plan.sourceFamily === 'sapilume-global-v1' ? effects.resetRegistration(effect, context) : null;
    const codexInstance = isCodexResetEffect(effect.kind) ? plan.codexInstances?.[effect.kind] : undefined;
    const retire = async (kind: KeyedRetirementIntent['kind'], run: (key: string) => Promise<void>) => {
      const existing = progress.value.pending;
      if (existing !== null && existing.kind !== kind) throw invalid('pending native registration differs from the planned operation');
      const operationKey = existing?.operationKey ?? randomUUID();
      if (existing === null) progress.write({ forwardOnly: true, pending: { kind, index, operationKey } });
      await completeResetMutation(progress, () => run(operationKey));
    };
    if (registration?.kind === 'hermes') {
      const instance = plan.hermesPlugin;
      if (effect.kind !== 'hermes-plugin' || instance === undefined) throw invalid('reset plan did not bind the original Hermes registration');
      if (instance !== null) await retire('HERMES_DISABLE', (key) => registration.retire(instance, key));
      if (!(await effects.queryAbsent([effect], context))) throw invalid('Hermes registration remained after conditional reset');
    } else if (codexInstance !== undefined) {
      if (registration?.kind !== 'codex') throw invalid('planned Codex registration owner is unavailable');
      await retire('CODEX_RETIRE', (key) => registration.retire(codexInstance, key));
      if (!(await effects.queryAbsent([effect], context))) throw invalid('Codex registration remained after conditional reset');
    } else if (effect.kind === 'openclaw-plugin-registration' && plan.openClawPlugin !== undefined) {
      const instance = plan.openClawPlugin;
      if (registration?.kind !== 'openclaw') throw invalid('planned OpenClaw registration owner is unavailable');
      await retire('OPENCLAW_RETIRE', (key) => registration.retire(instance, key));
      if (!(await effects.queryAbsent([effect], context))) throw invalid('OpenClaw registration remained after conditional reset');
    } else if (!(await effects.queryAbsent([effect], context))) {
      if (registration?.kind === 'codex' || registration?.kind === 'openclaw') {
        throw invalid(`reset plan did not bind the original ${effect.kind} registration`);
      }
      const nativeRemoval = plan.sourceFamily === 'sapilume-global-v1' ? effects.prepareRemovalWithNativeIntent(effect, context) : null;
      if (nativeRemoval !== null) {
        if (progress.value.pending !== null) throw new Error('INSTALLATION_RESET_MUTATION_ALREADY_PENDING');
        // An unlink error must leave the original identity available for exact retry.
        nativeRemoval((retirement) => {
          if (retirement !== null && retirement.path !== effect.objectRef) throw invalid('native unlink target differs from reset plan');
          if (effect.kind === 'hermes-installation-identity' && plan.hermesPlugin !== undefined) {
            const instance = plan.hermesPlugin;
            if (instance === null || retirement === null || retirement.parentDev !== instance.dev || retirement.parentIno !== instance.ino) {
              throw invalid('Hermes identity file directory differs from the planned registration');
            }
          }
          progress.write({ forwardOnly: true, pending: { kind: 'EFFECT', index, ...(retirement === null ? {} : { retirement }) } });
        });
      } else {
        progress.write({ forwardOnly: true, pending: { kind: 'EFFECT', index } });
        const recordSettlement = canRecordRemovalSettlement(plan, index);
        const remove = async () => {
          if (plan.sourceFamily === 'retired-project-family') await effects.removeRetired([effect], context);
          else if (recordSettlement) await effects.remove([effect], context, () => progress.write({ pending: { kind: 'EFFECT_SETTLED', index } }));
          else await effects.remove([effect], context);
        };
        await completeResetMutation(progress, remove);
      }
      if (!(await effects.queryAbsent([effect], context))) throw invalid('native registration remained after reset removal');
    }
    progress.write({ effectsRemoved: index + 1, pending: null });
  }
  await assertStoppedService();
  if (!progress.value.serviceRemoved) {
    if (owners.launcher.readInstalledDefinition() !== null) {
      progress.write({ pending: { kind: 'SERVICE' } });
      await completeResetMutation(progress, () => owners.launcher.uninstall(descriptor));
    }
    await assertCleanupTarget(owners, plan.dataDir, published);
    progress.write({ serviceRemoved: true, pending: null });
  }
  for (let index = progress.value.credentialsRemoved; index < plan.credentialRefs.length; index++) {
    await assertCleanupTarget(owners, plan.dataDir, published);
    await assertCompletedEffectsAbsent();
    const ref = plan.credentialRefs[index]!;
    // Metadata absence is enough to avoid starting a new operation, never to
    // retire a previously persisted pending operation (rejected above).
    if (owners.credentials.isPresent(ref.service, ref.account)) {
      progress.write({ forwardOnly: true, pending: { kind: 'CREDENTIAL', index } });
      await completeResetMutation(progress, () => owners.credentials.delete(ref.service, ref.account));
    }
    progress.write({ forwardOnly: true, credentialsRemoved: index + 1, pending: null });
  }
  await assertCleanupTarget(owners, plan.dataDir, published);
  await assertCompletedEffectsAbsent();
  progress.write({ complete: true });
}

async function assertCleanupTarget(owners: InstallationResetOwners, dataDir: string, published: ResetDirectoryIdentity): Promise<void> {
  if ((await owners.launcher.isLoaded()) || owners.launcher.readInstalledDefinition() !== null) throw invalid('native Core service present during cleanup');
  assertEmptyPublishedRoot(dataDir, published);
}
