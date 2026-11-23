import { createHash } from 'node:crypto';
import { type BigIntStats, closeSync, existsSync, fstatSync, lstatSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import type { NativeLocalUnlinkWitness } from '@sapilume/agent-connector-bridge/secure-native-files';
import { openRegularFileNoFollowSync } from '../platform/open-regular-file-no-follow.js';
import type { InstallationCredentialStore } from '../platform/platform-adapter.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { cleanupAndRethrow, runAllCleanups } from '../support/resource-cleanup.js';
import { acquireCoreInstanceLock, coreInstanceLockArbitrationPath } from './core-instance-lock.js';
import { fsyncDirectory } from './fs-target-discipline.js';
import type { InstallLayout } from './install-layout.js';
import { stableCoreServiceDescriptor } from './install-layout.js';
import { legacyServiceDescriptor } from './installation-lifecycle-baseline-support.js';
import { acquireInstallationRootArbitration } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { InstallationResetRefused } from './installation-reset-errors.js';
import {
  assertEmptyPublishedRoot,
  assertResetWritersIdle,
  directDirectory,
  directFile,
  type InstallationResetFile,
  inventory,
  readPlanBytes,
  retireEmptyFilesystemOnlyStage,
  savedRecoveryPath,
  target,
  writePlan,
} from './installation-reset-files.js';
import { completeResetMutation, retryResetUnlink } from './installation-reset-native-action.js';
import { InstallationResetProgress, type InstallationResetProgressValue } from './installation-reset-progress.js';
import { type InstallationResetService, retiredServiceDescriptor, servicePlan } from './installation-reset-service.js';
import { inventoryLegacyCredentialRefs } from './legacy-credential-census.js';
import { snapshotLegacyExternalEffects } from './legacy-external-effect-snapshot.js';
import { type LifecycleExternalEffect, type LifecycleExternalEffectRegistry, lifecycleMutationSettlement } from './lifecycle-external-effects.js';
import { nativeLockDurability } from './native-lock-durability.js';
import { openReadonlyDatabase } from './readonly-database-platform-policy.js';

export { type InstallationResetErrorCode, InstallationResetRefused } from './installation-reset-errors.js';
export type { InstallationResetFile } from './installation-reset-files.js';

export interface InstallationResetOwners {
  readonly layout: InstallLayout;
  readonly defaultDataDir: string;
  readonly launcher: CoreServiceController & {
    restoreAfterReset?(descriptor: CoreServiceDescriptor, wasLoaded: boolean): Promise<void>;
  };
  readonly credentials: Pick<InstallationCredentialStore, 'isPresent' | 'delete'>;
  readonly legacyExternalEffects: LifecycleExternalEffectRegistry;
  readonly managedExternalEffects: LifecycleExternalEffectRegistry;
}

interface InstallationResetCredentialRef {
  readonly service: string;
  readonly account: string;
}

export interface InstallationResetPlan {
  readonly schema: 'INSTALLATION_RESET_PLAN_V2';
  readonly dataDir: string;
  readonly rootIdentity: { readonly dev: string; readonly ino: string };
  readonly sourceFamily: 'retired-project-family' | 'sapilume-global-v1';
  readonly installationId: string;
  readonly files: readonly InstallationResetFile[];
  readonly totalBytes: number;
  readonly service: InstallationResetService;
  readonly externalEffects: readonly LifecycleExternalEffect[];
  readonly credentialRefs: readonly InstallationResetCredentialRef[];
  readonly irreversibleBoundary: 'FIRST_NATIVE_EFFECT_REMOVAL_INTENT_OR_CREDENTIAL_DELETE_INTENT';
  readonly nextState: 'READY_FOR_FRESH_INSTALL';
  readonly planDigest: `sha256:${string}`;
  readonly recoveryDirectory: string;
  readonly stagingDirectory: string;
}

type ResetMutationRecovery = NativeLocalUnlinkWitness | 'EFFECT_SETTLED' | null;

/** Qualification is necessary; the caller must also hold the original archived Core lock. */
function qualifyResetMutation(pending: InstallationResetProgressValue['pending'] | undefined, plan: InstallationResetPlan): ResetMutationRecovery {
  if (pending == null) return null;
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
  return (
    process.platform === 'darwin' &&
    plan.sourceFamily === 'sapilume-global-v1' &&
    plan.externalEffects[plan.externalEffects.length - 1 - index]?.kind === 'codex-marketplace'
  );
}

const invalid = (detail: string): InstallationResetRefused => new InstallationResetRefused('INSTALLATION_RESET_TARGET_REFUSED', detail);
const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const same = (left: unknown, right: unknown): boolean => canonicalJsonScj1(left, invalid) === canonicalJsonScj1(right, invalid);
const failureDetail = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));
const compareRefs = (left: InstallationResetCredentialRef, right: InstallationResetCredentialRef): number =>
  Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)) || Buffer.compare(Buffer.from(left.account), Buffer.from(right.account));

async function sourcePlan(
  owners: InstallationResetOwners,
  dataDir: string,
): Promise<{
  readonly sourceFamily: InstallationResetPlan['sourceFamily'];
  readonly installationId: string;
  readonly service: InstallationResetService;
  readonly descriptor: CoreServiceDescriptor;
  readonly credentialRefs: readonly InstallationResetCredentialRef[];
  readonly externalEffects: readonly LifecycleExternalEffect[];
}> {
  const legacyDatabasePath = join(dataDir, 'sapilume.db');
  const lifecyclePresent = directFile(owners.layout.lifecycleStorePath);
  if (lifecyclePresent && directFile(legacyDatabasePath)) throw invalid('source schema families are mixed');
  if (lifecyclePresent) {
    const current = new InstallationLifecycleStore(owners.layout.lifecycleStorePath).read();
    if (current === null || current.coordinatorPayload.currentOperation !== null)
      throw invalid('global lifecycle state is absent or has an operation in progress');
    if (
      current.coordinatorPayload.roots.installationRoot !== owners.layout.installationRoot ||
      current.coordinatorPayload.roots.controlRoot !== owners.layout.controlRoot ||
      current.coordinatorPayload.roots.generationsRoot !== owners.layout.generationsRoot
    ) {
      throw invalid('global lifecycle roots differ from the resolved installation layout');
    }
    const descriptor = stableCoreServiceDescriptor(owners.layout);
    const definition = owners.launcher.renderDefinition(descriptor);
    const ref = current.coordinatorPayload.serviceRef;
    if (
      ref !== null &&
      (ref.serviceKind !== owners.launcher.serviceKind ||
        ref.serviceId !== owners.launcher.serviceId ||
        ref.definitionPath !== owners.launcher.definitionPath ||
        ref.definitionDigest !== sha256(definition))
    ) {
      throw invalid('global lifecycle service reference differs from the native owner');
    }
    const context = { installationId: current.launcherControl.installationId };
    if (current.coordinatorPayload.externalEffects.length > 0) {
      const planned = await owners.managedExternalEffects.plan(context);
      if (!same(planned, current.coordinatorPayload.externalEffects)) throw invalid('global external effects differ from the canonical registry');
    }
    return {
      sourceFamily: 'sapilume-global-v1',
      installationId: current.launcherControl.installationId,
      descriptor,
      service: await servicePlan(owners, descriptor, ref !== null),
      credentialRefs: Object.freeze([...current.coordinatorPayload.credentialRefs].sort(compareRefs).map((refValue) => Object.freeze({ ...refValue }))),
      externalEffects: Object.freeze(current.coordinatorPayload.externalEffects.map((effect) => Object.freeze({ ...effect }))),
    };
  }

  if (!directFile(legacyDatabasePath)) throw invalid('source schema family is unknown');
  const database = openReadonlyDatabase(legacyDatabasePath, 1_000);
  try {
    const objects = new Set(
      database.all<{ name: string }>(`SELECT name FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'`).map(({ name }) => name),
    );
    if (!objects.has('uc_projects') || objects.has('sl_schema_metadata') || objects.has('sl_schema_migrations')) {
      throw invalid('retired source schema family is unknown, mixed or incomplete');
    }
    const hasBackupArchives = directDirectory(join(dataDir, 'backups')) && readdirSync(join(dataDir, 'backups')).some((name) => name.endsWith('.sapbk'));
    const credentials = inventoryLegacyCredentialRefs({
      dataDir,
      identityPath: join(dataDir, 'installation.identity.json'),
      database,
      hasBackupArchives,
    });
    const descriptor = retiredServiceDescriptor(owners);
    const externalEffects = await snapshotLegacyExternalEffects({
      inventoryPath: join(dataDir, 'external-change-inventory.json'),
      registry: owners.legacyExternalEffects,
      context: { installationId: credentials.installationId },
      serviceEntry: { kind: 'core-launch-agent', objectRef: owners.launcher.definitionPath },
      requireCurrentState: false,
    });
    return {
      sourceFamily: 'retired-project-family',
      installationId: credentials.installationId,
      descriptor,
      service: await servicePlan(owners, descriptor, true),
      credentialRefs: credentials.refs,
      externalEffects,
    };
  } finally {
    database.close();
  }
}

function digest(base: Omit<InstallationResetPlan, 'planDigest' | 'recoveryDirectory' | 'stagingDirectory'>): `sha256:${string}` {
  return `sha256:${sha256(canonicalJsonScj1(base, invalid))}`;
}

/** Read-only plan for the one current-user default installation root. Secret bytes never cross this boundary. */
export async function planInstallationReset(owners: InstallationResetOwners): Promise<InstallationResetPlan> {
  const dataDir = target(owners);
  const before = statSync(dataDir, { bigint: true });
  const source = await sourcePlan(owners, dataDir);
  const firstFiles = inventory(dataDir);
  const secondFiles = inventory(dataDir);
  const after = statSync(dataDir, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || !same(firstFiles, secondFiles)) {
    throw new InstallationResetRefused('INSTALLATION_RESET_TARGET_BUSY', 'installation root changed while planning');
  }
  const base = {
    schema: 'INSTALLATION_RESET_PLAN_V2' as const,
    dataDir,
    rootIdentity: { dev: before.dev.toString(), ino: before.ino.toString() },
    sourceFamily: source.sourceFamily,
    installationId: source.installationId,
    files: firstFiles,
    totalBytes: firstFiles.reduce((sum, file) => sum + file.bytes, 0),
    service: source.service,
    externalEffects: source.externalEffects,
    credentialRefs: source.credentialRefs,
    irreversibleBoundary: 'FIRST_NATIVE_EFFECT_REMOVAL_INTENT_OR_CREDENTIAL_DELETE_INTENT' as const,
    nextState: 'READY_FOR_FRESH_INSTALL' as const,
  };
  const planDigest = digest(base);
  const suffix = planDigest.slice('sha256:'.length);
  return Object.freeze({
    ...base,
    planDigest,
    recoveryDirectory: savedRecoveryPath(dataDir, planDigest),
    stagingDirectory: join(dirname(dataDir), `.${basename(dataDir)}.reset-staging-${suffix}`),
  });
}

function readSavedPlan(path: string, expectedDigest: string, dataDir: string): InstallationResetPlan {
  const maximumBytes = 8 * 1024 * 1024;
  const fd = openRegularFileNoFollowSync(path);
  let bytes: Buffer;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.size > BigInt(maximumBytes)) throw invalid('saved reset plan exceeds its byte bound');
    bytes = readPlanBytes(path, fd, opened);
  } finally {
    closeSync(fd);
  }
  const parsed = parseCanonicalJsonScj1(bytes, invalid, { maximumBytes });
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('saved reset plan is not an object');
  const plan = parsed as InstallationResetPlan;
  if (
    plan.schema !== 'INSTALLATION_RESET_PLAN_V2' ||
    plan.irreversibleBoundary !== 'FIRST_NATIVE_EFFECT_REMOVAL_INTENT_OR_CREDENTIAL_DELETE_INTENT' ||
    plan.dataDir !== dataDir ||
    plan.planDigest !== expectedDigest ||
    plan.nextState !== 'READY_FOR_FRESH_INSTALL' ||
    typeof plan.service?.wasLoaded !== 'boolean' ||
    !Array.isArray(plan.files) ||
    !Array.isArray(plan.externalEffects) ||
    !Array.isArray(plan.credentialRefs)
  ) {
    throw invalid('saved reset plan identity or shape differs');
  }
  const { planDigest, recoveryDirectory, stagingDirectory, ...base } = plan;
  if (digest(base) !== planDigest) throw invalid('saved reset plan digest differs');
  const suffix = planDigest.slice('sha256:'.length);
  if (
    recoveryDirectory !== savedRecoveryPath(dataDir, planDigest) ||
    stagingDirectory !== join(dirname(dataDir), `.${basename(dataDir)}.reset-staging-${suffix}`)
  ) {
    throw invalid('saved reset plan paths differ from its digest');
  }
  return Object.freeze(plan);
}

function descriptorFor(plan: InstallationResetPlan, owners: InstallationResetOwners): CoreServiceDescriptor {
  const retired = plan.sourceFamily === 'retired-project-family';
  const current = retired ? legacyServiceDescriptor(owners.layout) : stableCoreServiceDescriptor(owners.layout);
  const descriptor = retired ? { ...current, programArguments: [plan.service.programExecutable, ...current.programArguments.slice(1)] } : current;
  if (
    descriptor.programArguments[0] !== plan.service.programExecutable ||
    `sha256:${sha256(owners.launcher.renderDefinition(descriptor))}` !== plan.service.definitionDigest
  ) {
    throw invalid('authorized native service definition cannot be reconstructed exactly');
  }
  return descriptor;
}

function effectsFor(plan: InstallationResetPlan, owners: InstallationResetOwners): LifecycleExternalEffectRegistry {
  return plan.sourceFamily === 'retired-project-family' ? owners.legacyExternalEffects : owners.managedExternalEffects;
}

function releaseResetAfterFailure(
  error: unknown,
  plan: InstallationResetPlan | undefined,
  owners: InstallationResetOwners,
  cleanups: readonly (() => void)[],
): never {
  const registryPending = plan === undefined ? null : effectsFor(plan, owners).pendingMutationSettlement;
  const errorPending = lifecycleMutationSettlement(error);
  const pending = registryPending === null ? errorPending : errorPending === null ? registryPending : Promise.all([registryPending, errorPending]);
  if (pending === null) cleanupAndRethrow(error, 'reset failure and lock release failed', cleanups);
  const settlement = pending.then(() => runAllCleanups('reset retired process lock release failed', cleanups));
  const failure = new InstallationResetRefused(
    'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
    `native mutation is not retired; reset locks remain held: ${failureDetail(error)}`,
    error,
  );
  Object.defineProperty(failure, 'processSettlement', { value: settlement });
  // The rejection is exposed on the returned failure. Rejection is not proof
  // of retirement, so that branch deliberately does not release the locks.
  void settlement.then(
    () => undefined,
    () => undefined,
  );
  throw failure;
}

type ResetDirectoryIdentity = ReturnType<typeof nativeLockDurability.describeDirectory>;

function createResetProgress(plan: InstallationResetPlan, published: ResetDirectoryIdentity): InstallationResetProgress {
  return new InstallationResetProgress(
    plan.recoveryDirectory,
    {
      schema: 'INSTALLATION_RESET_PROGRESS_V1',
      planDigest: plan.planDigest,
      publishedRoot: { dev: String(published.dev), ino: String(published.ino) },
      forwardOnly: false,
      effectsRemoved: 0,
      serviceRemoved: false,
      credentialsRemoved: 0,
      pending: null,
      complete: false,
    },
    plan.externalEffects.length,
    plan.credentialRefs.length,
    true,
  );
}

async function finishResetNativeCleanup(
  plan: InstallationResetPlan,
  owners: InstallationResetOwners,
  published: ResetDirectoryIdentity,
  progress: InstallationResetProgress,
  recovery: ResetMutationRecovery = null,
): Promise<void> {
  if (progress.value.pending !== null && recovery === null) throw invalid('native mutation retirement is unconfirmed; no further reset writes are allowed');
  const effects = effectsFor(plan, owners);
  const context = { installationId: plan.installationId };
  const ordered = [...plan.externalEffects].reverse();
  const descriptor = descriptorFor(plan, owners);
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
  if (recovery !== null) {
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
    if (!(await effects.queryAbsent([effect], context))) {
      const nativeRemoval = plan.sourceFamily === 'sapilume-global-v1' ? effects.prepareRemovalWithNativeIntent(effect, context) : null;
      if (nativeRemoval !== null) {
        await completeResetMutation(
          progress,
          async () =>
            nativeRemoval((retirement) => {
              if (retirement !== null && retirement.path !== effect.objectRef) throw invalid('native unlink target differs from reset plan');
              progress.write({ forwardOnly: true, pending: { kind: 'EFFECT', index, ...(retirement === null ? {} : { retirement }) } });
            }),
          'NATIVE_UNLINK',
        );
      } else {
        progress.write({ forwardOnly: true, pending: { kind: 'EFFECT', index } });
        const recordSettlement = canRecordRemovalSettlement(plan, index);
        const remove = async () => {
          if (plan.sourceFamily === 'retired-project-family') await effects.removeRetired([effect], context);
          else if (recordSettlement) await effects.remove([effect], context, () => progress.write({ pending: { kind: 'EFFECT_SETTLED', index } }));
          else await effects.remove([effect], context);
        };
        await completeResetMutation(progress, remove, recordSettlement ? 'RETAIN_ON_FAILURE' : 'PUBLISHED');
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

function assertFilesystemOnlyRecovery(plan: InstallationResetPlan): void {
  if (plan.service.present || plan.externalEffects.length !== 0 || plan.credentialRefs.length !== 0) {
    throw invalid('V1 plan lacks the native before state required to resume');
  }
}

function recoverArchivedFilesystemOnlyRoot(plan: InstallationResetPlan): ResetDirectoryIdentity {
  assertFilesystemOnlyRecovery(plan);
  if (lstatSync(plan.dataDir, { throwIfNoEntry: false }) !== undefined) throw invalid('default root appeared before recovery');
  const parent = nativeLockDurability.describeDirectory(dirname(plan.dataDir), false);
  retireEmptyFilesystemOnlyStage(plan, parent);
  return nativeLockDurability.createOwnerOnlyDirectory(parent.path, parent.dev, parent.ino, basename(plan.dataDir), false);
}

async function resumeInstallationResetCleanup(
  owners: InstallationResetOwners,
  planDigest: string,
  dataDir: string,
  recoveryDirectory: string,
): Promise<{ readonly dataDir: string; readonly recoveryDirectory: string; readonly state: 'READY_FOR_FRESH_INSTALL' }> {
  // Keep the published root empty while excluding a fresh install or Core start.
  const gate = acquireInstallationRootArbitration(dataDir, 'INSTALLER', nativeLockDurability);
  let archivedLock: ReturnType<typeof acquireCoreInstanceLock> | null = null;
  let restartPlan: InstallationResetPlan | undefined;
  let cleanupPlan: InstallationResetPlan | undefined;
  const cleanups = [() => archivedLock?.release(), () => gate.release()];
  try {
    const plan = readSavedPlan(join(recoveryDirectory, 'reset-plan.json'), planDigest, dataDir);
    cleanupPlan = plan;
    const root = lstatSync(dataDir, { throwIfNoEntry: false });
    if (root !== undefined && !root.isDirectory()) throw invalid('published fresh-install root is not a direct directory');
    let published = root === undefined ? undefined : nativeLockDurability.describeDirectory(dataDir, true);
    if (published !== undefined) assertEmptyPublishedRoot(dataDir, published);
    const archivedRoot = join(recoveryDirectory, 'installation-root');
    archivedLock = acquireCoreInstanceLock(archivedRoot, { dev: BigInt(plan.rootIdentity.dev), ino: BigInt(plan.rootIdentity.ino) });
    assertResetWritersIdle(archivedLock);
    if (!same(inventory(archivedRoot), plan.files)) {
      throw invalid('archived installation root differs from the authorized plan');
    }
    descriptorFor(plan, owners);
    if (plan.service.serviceId !== owners.launcher.serviceId || plan.service.definitionPath !== owners.launcher.definitionPath) {
      throw invalid('authorized service owner differs on reset retry');
    }
    const progressPath = join(recoveryDirectory, 'reset-progress.json');
    const progress =
      lstatSync(progressPath, { throwIfNoEntry: false }) === undefined
        ? undefined
        : InstallationResetProgress.read(recoveryDirectory, planDigest, plan.externalEffects.length, plan.credentialRefs.length);
    if (progress === undefined) assertFilesystemOnlyRecovery(plan);
    const recovery = qualifyResetMutation(progress?.value.pending, plan);
    if (progress !== undefined) {
      if (published === undefined && !progress.value.forwardOnly) {
        const stage = nativeLockDurability.describeDirectory(plan.stagingDirectory, true);
        if (String(stage.dev) !== progress.value.publishedRoot.dev || String(stage.ino) !== progress.value.publishedRoot.ino)
          throw invalid('staging root differs from durable reset preparation');
        assertEmptyPublishedRoot(plan.stagingDirectory, stage);
        if (lstatSync(dataDir, { throwIfNoEntry: false }) !== undefined) throw invalid('default root appeared during reset recovery');
        renameSync(plan.stagingDirectory, dataDir);
        fsyncDirectory(dirname(dataDir));
        published = nativeLockDurability.describeDirectory(dataDir, true);
      }
      if (published === undefined || String(published.dev) !== progress.value.publishedRoot.dev || String(published.ino) !== progress.value.publishedRoot.ino)
        throw invalid('published fresh-install root differs from durable reset intent');
    }
    published ??= recoverArchivedFilesystemOnlyRoot(plan);
    assertEmptyPublishedRoot(dataDir, published);
    if (recovery !== null) {
      // The archived Core lock excludes the prior reset caller. A CLI needs a
      // separate owner-published settlement before it can qualify.
      archivedLock.arbitration.assertHeld();
    }
    if (
      progress !== undefined &&
      !progress.value.forwardOnly &&
      !progress.value.complete &&
      (plan.service.present || plan.externalEffects.length > 0 || plan.credentialRefs.length > 0)
    ) {
      // No native mutation was authorized yet. Restore the exact preparation
      // before restarting, so a later failure still uses the frozen prestate.
      const definition = owners.launcher.readInstalledDefinition();
      if (
        (await owners.launcher.isLoaded()) ||
        (definition !== null && (!plan.service.present || definition !== owners.launcher.renderDefinition(descriptorFor(plan, owners))))
      )
        throw invalid('native service changed before reversible reset recovery');
      if (plan.service.present && owners.launcher.restoreAfterReset === undefined) throw invalid('native service rollback is unavailable');
      nativeLockDurability.describeDirectory(recoveryDirectory, true);
      archivedLock.arbitration.assertHeld();
      if (
        !same(
          [...nativeLockDurability.ownerOnlyDirectoryEntries(recoveryDirectory, 5)].sort(),
          [basename(archivedLock.arbitration.path), 'installation-root', 'reset-plan.json', 'reset-progress.json'].sort(),
        )
      )
        throw invalid('recovery contains unrecognized entries before rollback');
      const parent = nativeLockDurability.describeDirectory(dirname(dataDir), false);
      nativeLockDurability.removeOwnerOnlyDirectory(dataDir, published.dev, published.ino, parent.dev, parent.ino);
      renameSync(archivedRoot, dataDir);
      fsyncDirectory(dirname(dataDir));
      archivedLock.release(dataDir);
      archivedLock = null;
      progress.removeBeforeBoundary();
      // Retain the immutable plan across service restoration and the restart;
      // another crash must retain the original loaded/unloaded state as well.
      readSavedPlan(join(recoveryDirectory, 'reset-plan.json'), planDigest, dataDir);
      restartPlan = plan;
    } else {
      try {
        await finishResetNativeCleanup(plan, owners, published, progress ?? createResetProgress(plan, published), recovery);
      } catch (error) {
        throw new InstallationResetRefused('INSTALLATION_RESET_CLEANUP_INCOMPLETE', `reset cleanup retry remains incomplete: ${failureDetail(error)}`, error);
      }
    }
  } catch (error) {
    releaseResetAfterFailure(error, cleanupPlan, owners, cleanups);
  }
  runAllCleanups('reset cleanup retry lock release failed', cleanups);
  if (restartPlan !== undefined) {
    if (restartPlan.service.present) await owners.launcher.restoreAfterReset!(descriptorFor(restartPlan, owners), restartPlan.service.wasLoaded);
    return executeInstallationReset({ ...owners, planDigest });
  }
  return { dataDir, recoveryDirectory, state: 'READY_FOR_FRESH_INSTALL' };
}

export async function executeInstallationReset(
  input: InstallationResetOwners & { readonly planDigest: string },
): Promise<{ readonly dataDir: string; readonly recoveryDirectory: string; readonly state: 'READY_FOR_FRESH_INSTALL' }> {
  if (!/^sha256:[0-9a-f]{64}$/u.test(input.planDigest)) throw invalid('plan digest is not canonical SHA-256');
  const dataDir = target(input, input.planDigest);
  const recoveryDirectory = savedRecoveryPath(dataDir, input.planDigest);
  const archivedRoot = join(recoveryDirectory, 'installation-root');
  const saved = directDirectory(recoveryDirectory);
  if (saved && (!directDirectory(dataDir) || lstatSync(archivedRoot, { throwIfNoEntry: false }) !== undefined)) {
    return resumeInstallationResetCleanup(input, input.planDigest, dataDir, recoveryDirectory);
  }
  const savedDirectory = saved ? nativeLockDurability.describeDirectory(recoveryDirectory, true) : undefined;
  const savedPlan = savedDirectory === undefined ? undefined : readSavedPlan(join(recoveryDirectory, 'reset-plan.json'), input.planDigest, dataDir);
  const observed = await planInstallationReset(input);
  const planned = savedPlan ?? observed;
  const observedDigest = (loaded: boolean): string => {
    const { planDigest: _digest, recoveryDirectory: _recovery, stagingDirectory: _stage, ...base } = observed;
    return digest({ ...base, service: { ...base.service, wasLoaded: loaded } });
  };
  if (
    planned.planDigest !== input.planDigest ||
    observedDigest(planned.service.wasLoaded) !== input.planDigest ||
    (!planned.service.wasLoaded && observed.service.wasLoaded)
  ) {
    throw new InstallationResetRefused('INSTALLATION_RESET_PLAN_STALE', 'filesystem or native-owner inventory changed after planning');
  }
  if (!saved && (existsSync(planned.recoveryDirectory) || existsSync(planned.stagingDirectory))) {
    throw invalid('digest-derived recovery or staging path already exists');
  }

  const descriptor = descriptorFor(planned, input);
  let lock: ReturnType<typeof acquireCoreInstanceLock> | null = null;
  let recoveryArbitration: ReturnType<typeof acquireInstallationRootArbitration> | undefined;
  const parent = nativeLockDurability.describeDirectory(dirname(planned.dataDir), false);
  const createSibling = (path: string) => nativeLockDurability.createOwnerOnlyDirectory(parent.path, parent.dev, parent.ino, basename(path), false);
  let ownedRecovery: ReturnType<typeof createSibling> | undefined;
  let unpublishedStage: ReturnType<typeof createSibling> | undefined;
  let planFile: BigIntStats | undefined;
  const restoreService = input.launcher.restoreAfterReset?.bind(input.launcher);
  if (planned.service.present && !restoreService) throw invalid('native service rollback is unavailable');
  let serviceWasLoaded: boolean | undefined;
  async function assertServiceIdleForRollback(): Promise<void> {
    if (await input.launcher.isLoaded()) throw invalid('native service registered during reset');
    const installed = input.launcher.readInstalledDefinition();
    if (installed !== null && (!planned.service.present || installed !== input.launcher.renderDefinition(descriptor))) {
      throw invalid('foreign service definition appeared during reset');
    }
  }
  let oldRootMoved = false;
  let published: ResetDirectoryIdentity | undefined;
  let progress: InstallationResetProgress | undefined;
  const cleanups = [() => lock?.release(oldRootMoved ? archivedRoot : planned.dataDir), () => recoveryArbitration?.release()];
  try {
    try {
      // Freeze the service's original registration state before the first unload.
      // A fresh process must not mistake our stopped service for its prestate.
      if (savedDirectory === undefined) {
        ownedRecovery = createSibling(planned.recoveryDirectory);
        planFile = writePlan(join(planned.recoveryDirectory, 'reset-plan.json'), planned);
        fsyncDirectory(planned.recoveryDirectory);
      }
      if (planned.service.present) {
        serviceWasLoaded = planned.service.wasLoaded;
        if (await input.launcher.isLoaded()) await input.launcher.unload(descriptor);
      }
      if (await input.launcher.isLoaded()) throw new Error('native Core service is still loaded before reset');
      lock = acquireCoreInstanceLock(planned.dataDir, { dev: BigInt(planned.rootIdentity.dev), ino: BigInt(planned.rootIdentity.ino) });
      assertResetWritersIdle(lock);
      const lockedPlan = await planInstallationReset(input);
      const { planDigest: _lockedDigest, recoveryDirectory: _lockedRecovery, stagingDirectory: _lockedStage, ...lockedBase } = lockedPlan;
      if (digest({ ...lockedBase, service: { ...lockedBase.service, wasLoaded: planned.service.wasLoaded } }) !== planned.planDigest) {
        throw new InstallationResetRefused('INSTALLATION_RESET_PLAN_STALE', 'target changed while acquiring the exclusive lock');
      }

      if (savedDirectory !== undefined) {
        const archiveArbitrationName = basename(coreInstanceLockArbitrationPath(archivedRoot));
        if (lstatSync(join(recoveryDirectory, archiveArbitrationName), { throwIfNoEntry: false }) !== undefined)
          recoveryArbitration = acquireInstallationRootArbitration(archivedRoot, 'INSTALLER', nativeLockDurability);
        const current = nativeLockDurability.describeDirectory(recoveryDirectory, true);
        const entries = [...nativeLockDurability.ownerOnlyDirectoryEntries(recoveryDirectory, 4)]
          .filter((name) => recoveryArbitration === undefined || name !== archiveArbitrationName)
          .sort();
        if (
          current.dev !== savedDirectory.dev ||
          current.ino !== savedDirectory.ino ||
          !same(entries, entries.includes('reset-progress.json') ? ['reset-plan.json', 'reset-progress.json'] : ['reset-plan.json'])
        ) {
          throw invalid('saved recovery directory changed or contains unrecognized entries');
        }
        readSavedPlan(join(recoveryDirectory, 'reset-plan.json'), planned.planDigest, dataDir);
        ownedRecovery = current;
        planFile = lstatSync(join(recoveryDirectory, 'reset-plan.json'), { bigint: true });
        if (entries.includes('reset-progress.json')) {
          progress = InstallationResetProgress.read(recoveryDirectory, planned.planDigest, planned.externalEffects.length, planned.credentialRefs.length);
          if (progress.value.forwardOnly || progress.value.effectsRemoved !== 0 || progress.value.pending !== null)
            throw invalid('native intent exists before root archival');
          unpublishedStage = nativeLockDurability.describeDirectory(planned.stagingDirectory, true);
          if (String(unpublishedStage.dev) !== progress.value.publishedRoot.dev || String(unpublishedStage.ino) !== progress.value.publishedRoot.ino)
            throw invalid('staging root differs from durable reset preparation');
          assertEmptyPublishedRoot(planned.stagingDirectory, unpublishedStage);
        } else if (lstatSync(planned.stagingDirectory, { throwIfNoEntry: false }) !== undefined) {
          assertFilesystemOnlyRecovery(planned);
          retireEmptyFilesystemOnlyStage(planned, parent);
        }
      }
      unpublishedStage ??= createSibling(planned.stagingDirectory);
      fsyncDirectory(planned.stagingDirectory);
      const recoveryBeforeProgress = nativeLockDurability.describeDirectory(planned.recoveryDirectory, true);
      if (ownedRecovery === undefined || recoveryBeforeProgress.dev !== ownedRecovery.dev || recoveryBeforeProgress.ino !== ownedRecovery.ino)
        throw invalid('recovery directory identity changed during reset preparation');
      progress ??= createResetProgress(planned, unpublishedStage);
      const recoveryBeforeMove = nativeLockDurability.describeDirectory(planned.recoveryDirectory, true);
      recoveryArbitration?.assertHeld();
      if (
        recoveryBeforeMove.dev !== ownedRecovery.dev ||
        recoveryBeforeMove.ino !== ownedRecovery.ino ||
        !same(
          [...nativeLockDurability.ownerOnlyDirectoryEntries(planned.recoveryDirectory, 4)]
            .filter((name) => recoveryArbitration === undefined || name !== basename(recoveryArbitration.path))
            .sort(),
          ['reset-plan.json', 'reset-progress.json'],
        )
      )
        throw invalid('recovery directory changed before root archival');

      if (!lock.isHeld() || lstatSync(archivedRoot, { throwIfNoEntry: false }) !== undefined)
        throw invalid('installation root or archive changed before rename');
      renameSync(planned.dataDir, archivedRoot);
      oldRootMoved = true;
      fsyncDirectory(planned.recoveryDirectory);
      renameSync(planned.stagingDirectory, planned.dataDir);
      published = unpublishedStage;
      unpublishedStage = undefined;
      fsyncDirectory(dirname(planned.dataDir));
      // The token moved with the archive; its arbitration key still protects the published name.
      lock.relocate(archivedRoot);

      assertEmptyPublishedRoot(planned.dataDir, published);
      await finishResetNativeCleanup(planned, input, published, progress);
      runAllCleanups('reset lock release failed', cleanups);
      return { dataDir: planned.dataDir, recoveryDirectory: planned.recoveryDirectory, state: 'READY_FOR_FRESH_INSTALL' };
    } catch (error) {
      if (progress?.value.forwardOnly || lifecycleMutationSettlement(error) !== null) {
        throw new InstallationResetRefused(
          'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
          `irreversible reset intent was recorded; only forward cleanup may be retried: ${failureDetail(error)}`,
          error,
        );
      }
      if (oldRootMoved) {
        try {
          await assertServiceIdleForRollback();
          if (published !== undefined) assertEmptyPublishedRoot(planned.dataDir, published);
        } catch (conflict) {
          throw new InstallationResetRefused(
            'INSTALLATION_RESET_EXECUTION_FAILED',
            `reset failed: ${failureDetail(error)}; archived root retained: ${failureDetail(conflict)}`,
          );
        }
      }
      const rollbackErrors: unknown[] = [];
      try {
        if (published !== undefined) {
          const root = nativeLockDurability.describeDirectory(planned.dataDir, true);
          if (root.dev !== published.dev || root.ino !== published.ino) throw invalid('fresh-install root replaced during effect rollback');
          rmSync(planned.dataDir, { recursive: true });
          published = undefined;
        }
        if (oldRootMoved && !existsSync(planned.dataDir) && existsSync(archivedRoot)) {
          renameSync(archivedRoot, planned.dataDir);
          oldRootMoved = false;
          fsyncDirectory(dirname(planned.dataDir));
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
      if (serviceWasLoaded !== undefined && restoreService && !oldRootMoved) {
        try {
          // A restored service must be able to acquire the original root before it starts.
          lock?.release(planned.dataDir);
          lock = null;
          await restoreService(descriptor, serviceWasLoaded);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (unpublishedStage !== undefined) {
        try {
          nativeLockDurability.removeOwnerOnlyDirectory(unpublishedStage.path, unpublishedStage.dev, unpublishedStage.ino, parent.dev, parent.ino);
        } catch (cleanupError) {
          rollbackErrors.push(cleanupError);
        }
      }
      if (!oldRootMoved && ownedRecovery !== undefined) {
        try {
          progress?.removeBeforeBoundary();
          // OS arbitration files are persistent keys. Never unlink one and let a
          // waiter and a later opener acquire different inodes for the same root.
          if (recoveryArbitration === undefined) {
            const directory = nativeLockDurability.describeDirectory(ownedRecovery.path, true);
            if (directory.dev !== ownedRecovery.dev || directory.ino !== ownedRecovery.ino)
              throw invalid('recovery directory identity changed during rollback');
            if (planFile !== undefined) {
              const entries = nativeLockDurability.ownerOnlyDirectoryEntries(directory.path, 2);
              if (entries.length !== 1 || entries[0] !== 'reset-plan.json') throw invalid('unrecognized recovery contents during rollback');
              nativeLockDurability.removeOwnerOnlyArtifactRegularFile(
                join(directory.path, 'reset-plan.json'),
                planFile.dev,
                planFile.ino,
                Number(planFile.size),
                planFile.mtimeNs,
                planFile.ctimeNs,
                false,
              );
            }
            nativeLockDurability.removeOwnerOnlyDirectory(directory.path, directory.dev, directory.ino, parent.dev, parent.ino);
          }
        } catch (cleanupError) {
          rollbackErrors.push(cleanupError);
        }
      }
      if (rollbackErrors.length > 0) {
        throw new InstallationResetRefused(
          'INSTALLATION_RESET_EXECUTION_FAILED',
          `reset failed: ${failureDetail(error)}; rollback was incomplete: ${rollbackErrors.map(failureDetail).join(' | ')}`,
        );
      }
      throw error;
    }
  } catch (error) {
    releaseResetAfterFailure(error, planned, input, cleanups);
  }
}
