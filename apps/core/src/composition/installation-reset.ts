import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import { openReadonlyDatabase } from '../adapters/sqlite/database.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import { fsyncDirectory } from './fs-target-discipline.js';
import type { InstallLayout } from './install-layout.js';
import { stableCoreServiceDescriptor } from './install-layout.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { legacyServiceDescriptor } from './installation-lifecycle-baseline-support.js';
import { inventoryLegacyCredentialRefs } from './legacy-credential-census.js';
import { snapshotLegacyExternalEffects } from './legacy-external-effect-snapshot.js';
import type { LifecycleExternalEffect, LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';

export type InstallationResetErrorCode =
  | 'INSTALLATION_RESET_TARGET_REFUSED'
  | 'INSTALLATION_RESET_TARGET_BUSY'
  | 'INSTALLATION_RESET_PLAN_STALE'
  | 'INSTALLATION_RESET_EXECUTION_FAILED'
  | 'INSTALLATION_RESET_CLEANUP_INCOMPLETE';

export class InstallationResetRefused extends Error {
  constructor(
    readonly code: InstallationResetErrorCode,
    detail: string,
  ) {
    super(`installation reset refused: ${detail}`);
    this.name = 'InstallationResetRefused';
  }
}

export interface InstallationResetOwners {
  readonly layout: InstallLayout;
  readonly defaultDataDir: string;
  readonly launcher: CoreServiceController;
  readonly credentials: SecureCredentialStore;
  readonly legacyExternalEffects: LifecycleExternalEffectRegistry;
  readonly managedExternalEffects: LifecycleExternalEffectRegistry;
}

export interface InstallationResetFile {
  readonly path: string;
  readonly bytes: number;
  readonly mode: number;
  readonly sha256: string;
}

interface InstallationResetService {
  readonly kind: 'macos-launch-agent';
  readonly serviceId: string;
  readonly definitionPath: string;
  readonly definitionDigest: `sha256:${string}`;
  readonly programExecutable: string;
  readonly present: boolean;
}

interface InstallationResetCredentialRef {
  readonly service: string;
  readonly account: string;
}

export interface InstallationResetPlan {
  readonly schema: 'INSTALLATION_RESET_PLAN_V1';
  readonly dataDir: string;
  readonly rootIdentity: { readonly dev: string; readonly ino: string };
  readonly sourceFamily: 'retired-project-family' | 'sapilume-global-v1';
  readonly installationId: string;
  readonly files: readonly InstallationResetFile[];
  readonly totalBytes: number;
  readonly service: InstallationResetService;
  readonly externalEffects: readonly LifecycleExternalEffect[];
  readonly credentialRefs: readonly InstallationResetCredentialRef[];
  readonly nextState: 'READY_FOR_FRESH_INSTALL';
  readonly planDigest: `sha256:${string}`;
  readonly recoveryDirectory: string;
  readonly stagingDirectory: string;
}

const invalid = (detail: string): InstallationResetRefused => new InstallationResetRefused('INSTALLATION_RESET_TARGET_REFUSED', detail);
const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const same = (left: unknown, right: unknown): boolean => canonicalJsonScj1(left, invalid) === canonicalJsonScj1(right, invalid);
const failureDetail = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));
const compareRefs = (left: InstallationResetCredentialRef, right: InstallationResetCredentialRef): number =>
  Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)) || Buffer.compare(Buffer.from(left.account), Buffer.from(right.account));

function hashFile(path: string, expected: BigIntStats): string {
  const digest = createHash('sha256');
  const descriptor = openSync(path, 'r');
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (opened.dev !== expected.dev || opened.ino !== expected.ino || opened.size !== expected.size || opened.mtimeNs !== expected.mtimeNs) {
      throw new InstallationResetRefused('INSTALLATION_RESET_TARGET_BUSY', `file identity changed before hashing: ${path}`);
    }
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (let position = 0; position < Number(opened.size); ) {
      const bytesRead = readSync(descriptor, chunk, 0, Math.min(chunk.length, Number(opened.size) - position), position);
      if (bytesRead <= 0) throw new InstallationResetRefused('INSTALLATION_RESET_TARGET_BUSY', `file hashing made no progress: ${path}`);
      digest.update(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    closeSync(descriptor);
  }
  const after = lstatSync(path, { bigint: true });
  if (after.dev !== expected.dev || after.ino !== expected.ino || after.size !== expected.size || after.mtimeNs !== expected.mtimeNs) {
    throw new InstallationResetRefused('INSTALLATION_RESET_TARGET_BUSY', `file identity changed during hashing: ${path}`);
  }
  return digest.digest('hex');
}

function inventory(root: string): readonly InstallationResetFile[] {
  const files: InstallationResetFile[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const name of readdirSync(directory).sort((left, right) => Buffer.compare(Buffer.from(right), Buffer.from(left)))) {
      if (directory === root && name === '.sapilume-core.lock') continue;
      const path = join(directory, name);
      const metadata = lstatSync(path, { bigint: true });
      if (metadata.isSymbolicLink()) throw invalid(`symlink is not allowed: ${path}`);
      if (metadata.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (!metadata.isFile() || metadata.nlink !== 1n || metadata.size > 2n * 1024n ** 3n) {
        throw invalid(`unsupported, linked or oversized object: ${path}`);
      }
      const normalized = relative(root, path).split(sep).join('/');
      if (normalized.length === 0 || normalized.startsWith('../') || isAbsolute(normalized)) throw invalid(`path escaped the installation root: ${path}`);
      files.push({ path: normalized, bytes: Number(metadata.size), mode: Number(metadata.mode & 0o7777n), sha256: hashFile(path, metadata) });
    }
  }
  return Object.freeze(files.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path))).map((file) => Object.freeze(file)));
}

function target(owners: InstallationResetOwners): string {
  const { dataDir, installationRoot } = owners.layout;
  if (owners.launcher.serviceKind !== 'macos-launch-agent') throw invalid('production reset is supported only by the macOS native owner');
  if (!isAbsolute(dataDir) || !existsSync(dataDir)) throw invalid('target must be one existing absolute directory');
  const metadata = lstatSync(dataDir);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw invalid('target must be one direct directory');
  const canonical = realpathSync.native(dataDir);
  const expected = existsSync(owners.defaultDataDir) ? realpathSync.native(owners.defaultDataDir) : resolve(owners.defaultDataDir);
  if (canonical !== expected || resolve(installationRoot) !== resolve(dataDir) || canonical === '/' || basename(canonical).length === 0) {
    throw invalid('target is not the current-user default installation root');
  }
  return canonical;
}

function directFile(path: string): boolean {
  try {
    const metadata = lstatSync(path);
    return metadata.isFile() && !metadata.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function directDirectory(path: string): boolean {
  try {
    const metadata = lstatSync(path);
    return metadata.isDirectory() && !metadata.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function servicePlan(owners: InstallationResetOwners, descriptor: CoreServiceDescriptor, allowed: boolean): InstallationResetService {
  if (owners.launcher.serviceId !== owners.layout.coreServiceId || owners.launcher.definitionPath !== owners.layout.coreServiceDefinitionPath) {
    throw invalid('native service owner differs from the resolved installation layout');
  }
  const expected = owners.launcher.renderDefinition(descriptor);
  const installed = owners.launcher.readInstalledDefinition();
  if (installed !== null && (!allowed || installed !== expected)) throw invalid('installed native service definition is foreign or changed');
  const programExecutable = descriptor.programArguments[0];
  if (programExecutable === undefined || !isAbsolute(programExecutable)) throw invalid('native service program executable is absent or relative');
  return Object.freeze({
    kind: 'macos-launch-agent',
    serviceId: owners.launcher.serviceId,
    definitionPath: owners.launcher.definitionPath,
    definitionDigest: `sha256:${sha256(expected)}`,
    programExecutable,
    present: installed !== null,
  });
}

function retiredServiceDescriptor(owners: InstallationResetOwners): CoreServiceDescriptor {
  const descriptor = legacyServiceDescriptor(owners.layout);
  const installed = owners.launcher.readInstalledDefinition();
  if (installed === null || installed === owners.launcher.renderDefinition(descriptor)) return descriptor;

  const marker = '/__sapilume_installation_reset_node__';
  const renderedMarker = owners.launcher.renderDefinition({
    ...descriptor,
    programArguments: [marker, ...descriptor.programArguments.slice(1)],
  });
  const markerOffset = renderedMarker.indexOf(marker);
  if (markerOffset < 0 || markerOffset !== renderedMarker.lastIndexOf(marker)) {
    throw invalid('native service renderer cannot isolate the historical program executable');
  }
  const prefix = renderedMarker.slice(0, markerOffset);
  const suffix = renderedMarker.slice(markerOffset + marker.length);
  if (!installed.startsWith(prefix) || !installed.endsWith(suffix) || installed.length <= prefix.length + suffix.length) {
    throw invalid('installed native service definition is foreign or changed');
  }
  const programExecutable = installed.slice(prefix.length, installed.length - suffix.length);
  if (
    Buffer.byteLength(programExecutable) > 4096 ||
    !isAbsolute(programExecutable) ||
    resolve(programExecutable) !== programExecutable ||
    basename(programExecutable) !== 'node' ||
    /[\0\r\n]/u.test(programExecutable)
  ) {
    throw invalid('installed native service program executable is invalid');
  }
  const historical = { ...descriptor, programArguments: [programExecutable, ...descriptor.programArguments.slice(1)] };
  if (owners.launcher.renderDefinition(historical) !== installed) {
    throw invalid('installed native service definition is foreign or changed');
  }
  return historical;
}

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
      service: servicePlan(owners, descriptor, ref !== null),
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
      service: servicePlan(owners, descriptor, true),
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
    schema: 'INSTALLATION_RESET_PLAN_V1' as const,
    dataDir,
    rootIdentity: { dev: before.dev.toString(), ino: before.ino.toString() },
    sourceFamily: source.sourceFamily,
    installationId: source.installationId,
    files: firstFiles,
    totalBytes: firstFiles.reduce((sum, file) => sum + file.bytes, 0),
    service: source.service,
    externalEffects: source.externalEffects,
    credentialRefs: source.credentialRefs,
    nextState: 'READY_FOR_FRESH_INSTALL' as const,
  };
  const planDigest = digest(base);
  const suffix = planDigest.slice('sha256:'.length);
  return Object.freeze({
    ...base,
    planDigest,
    recoveryDirectory: join(dirname(dataDir), `${basename(dataDir)}.reset-recovery-${suffix}`),
    stagingDirectory: join(dirname(dataDir), `.${basename(dataDir)}.reset-staging-${suffix}`),
  });
}

function writePlan(path: string, plan: InstallationResetPlan): void {
  const bytes = Buffer.from(canonicalJsonScj1(plan, invalid), 'utf8');
  const descriptor = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  if (!readFileSync(path).equals(bytes)) throw new InstallationResetRefused('INSTALLATION_RESET_EXECUTION_FAILED', 'recovery plan readback differed');
}

function readSavedPlan(path: string, expectedDigest: string, dataDir: string): InstallationResetPlan {
  const metadata = lstatSync(path, { bigint: true });
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n || metadata.size > 8n * 1024n * 1024n) {
    throw invalid('saved reset plan is not one bounded regular file');
  }
  const parsed = parseCanonicalJsonScj1(readFileSync(path, 'utf8'), invalid);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('saved reset plan is not an object');
  const plan = parsed as InstallationResetPlan;
  if (
    plan.schema !== 'INSTALLATION_RESET_PLAN_V1' ||
    plan.dataDir !== dataDir ||
    plan.planDigest !== expectedDigest ||
    plan.nextState !== 'READY_FOR_FRESH_INSTALL' ||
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
    recoveryDirectory !== join(dirname(dataDir), `${basename(dataDir)}.reset-recovery-${suffix}`) ||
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

async function resumeInstallationResetCleanup(
  owners: InstallationResetOwners,
  planDigest: string,
  dataDir: string,
  recoveryDirectory: string,
): Promise<{ readonly dataDir: string; readonly recoveryDirectory: string; readonly state: 'READY_FOR_FRESH_INSTALL' }> {
  const plan = readSavedPlan(join(recoveryDirectory, 'reset-plan.json'), planDigest, dataDir);
  if (plan.recoveryDirectory !== recoveryDirectory || !directDirectory(dataDir) || readdirSync(dataDir).length !== 0) {
    throw invalid('published fresh-install root is absent or no longer empty');
  }
  const archivedRoot = join(recoveryDirectory, 'installation-root');
  if (!directDirectory(archivedRoot)) throw invalid('archived installation root is absent');
  const archivedIdentity = statSync(archivedRoot, { bigint: true });
  if (
    archivedIdentity.dev.toString() !== plan.rootIdentity.dev ||
    archivedIdentity.ino.toString() !== plan.rootIdentity.ino ||
    !same(inventory(archivedRoot), plan.files)
  ) {
    throw invalid('archived installation root differs from the authorized plan');
  }
  if (owners.launcher.readInstalledDefinition() !== null || (await owners.launcher.loadedPid()) !== null) {
    throw invalid('native Core service reappeared before cleanup retry');
  }
  await effectsFor(plan, owners).remove(plan.externalEffects, { installationId: plan.installationId });
  for (const ref of plan.credentialRefs) {
    try {
      await owners.credentials.delete(ref.service, ref.account);
    } catch (error) {
      throw new InstallationResetRefused('INSTALLATION_RESET_CLEANUP_INCOMPLETE', `credential cleanup retry remains incomplete: ${String(error)}`);
    }
  }
  return { dataDir, recoveryDirectory, state: 'READY_FOR_FRESH_INSTALL' };
}

export async function executeInstallationReset(
  input: InstallationResetOwners & { readonly planDigest: string },
): Promise<{ readonly dataDir: string; readonly recoveryDirectory: string; readonly state: 'READY_FOR_FRESH_INSTALL' }> {
  if (!/^sha256:[0-9a-f]{64}$/u.test(input.planDigest)) throw invalid('plan digest is not canonical SHA-256');
  const dataDir = target(input);
  const recoveryDirectory = join(dirname(dataDir), `${basename(dataDir)}.reset-recovery-${input.planDigest.slice('sha256:'.length)}`);
  if (directDirectory(recoveryDirectory)) return resumeInstallationResetCleanup(input, input.planDigest, dataDir, recoveryDirectory);
  const planned = await planInstallationReset(input);
  if (planned.planDigest !== input.planDigest) {
    throw new InstallationResetRefused('INSTALLATION_RESET_PLAN_STALE', 'filesystem or native-owner inventory changed after planning');
  }
  if (existsSync(planned.recoveryDirectory) || existsSync(planned.stagingDirectory)) {
    throw invalid('digest-derived recovery or staging path already exists');
  }

  const descriptor = descriptorFor(planned, input);
  const effects = effectsFor(planned, input);
  let lock: ReturnType<typeof acquireCoreInstanceLock> | null = null;
  let serviceMutationStarted = false;
  let effectsMutationStarted = false;
  let oldRootMoved = false;
  let freshRootPublished = false;
  let credentialBoundaryCrossed = false;
  try {
    if (planned.service.present) {
      serviceMutationStarted = true;
      await input.launcher.unload(descriptor);
      if ((await input.launcher.loadedPid()) !== null) throw new Error('native Core service remained loaded after unload');
    }
    lock = acquireCoreInstanceLock(planned.dataDir);
    const lockedPlan = await planInstallationReset(input);
    if (lockedPlan.planDigest !== planned.planDigest) {
      throw new InstallationResetRefused('INSTALLATION_RESET_PLAN_STALE', 'target changed while acquiring the exclusive lock');
    }

    mkdirSync(planned.recoveryDirectory, { mode: 0o700 });
    writePlan(join(planned.recoveryDirectory, 'reset-plan.json'), planned);
    fsyncDirectory(planned.recoveryDirectory);
    mkdirSync(planned.stagingDirectory, { mode: 0o700 });
    fsyncDirectory(planned.stagingDirectory);

    const archivedRoot = join(planned.recoveryDirectory, 'installation-root');
    renameSync(planned.dataDir, archivedRoot);
    oldRootMoved = true;
    fsyncDirectory(planned.recoveryDirectory);
    renameSync(planned.stagingDirectory, planned.dataDir);
    freshRootPublished = true;
    fsyncDirectory(dirname(planned.dataDir));
    lock.release(archivedRoot);
    fsyncDirectory(archivedRoot);

    effectsMutationStarted = planned.externalEffects.length > 0;
    if (planned.sourceFamily === 'retired-project-family') {
      await effects.removeRetired(planned.externalEffects, { installationId: planned.installationId });
    } else {
      await effects.remove(planned.externalEffects, { installationId: planned.installationId });
    }
    if (planned.service.present) {
      await input.launcher.uninstall(descriptor);
      if (input.launcher.readInstalledDefinition() !== null || (await input.launcher.loadedPid()) !== null) {
        throw new Error('native Core service remained after uninstall');
      }
    }

    for (const ref of planned.credentialRefs) {
      credentialBoundaryCrossed = true;
      await input.credentials.delete(ref.service, ref.account);
    }
    return { dataDir: planned.dataDir, recoveryDirectory: planned.recoveryDirectory, state: 'READY_FOR_FRESH_INSTALL' };
  } catch (error) {
    if (credentialBoundaryCrossed) {
      throw new InstallationResetRefused(
        'INSTALLATION_RESET_CLEANUP_INCOMPLETE',
        `reset root was published but credential cleanup must be retried: ${String(error)}`,
      );
    }
    const rollbackErrors: unknown[] = [];
    const archivedRoot = join(planned.recoveryDirectory, 'installation-root');
    if (effectsMutationStarted) {
      try {
        await effects.applySubset(planned.externalEffects, { installationId: planned.installationId });
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    try {
      if (freshRootPublished && existsSync(planned.dataDir)) {
        rmSync(planned.dataDir, { recursive: true });
        freshRootPublished = false;
      }
      if (oldRootMoved && !existsSync(planned.dataDir) && existsSync(archivedRoot)) {
        renameSync(archivedRoot, planned.dataDir);
        oldRootMoved = false;
        fsyncDirectory(dirname(planned.dataDir));
      }
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    if (serviceMutationStarted && planned.service.present) {
      try {
        await input.launcher.install(descriptor);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (!oldRootMoved && existsSync(planned.recoveryDirectory)) rmSync(planned.recoveryDirectory, { recursive: true });
    if (rollbackErrors.length > 0) {
      throw new InstallationResetRefused(
        'INSTALLATION_RESET_EXECUTION_FAILED',
        `reset failed: ${failureDetail(error)}; rollback was incomplete: ${rollbackErrors.map(failureDetail).join(' | ')}`,
      );
    }
    throw error;
  } finally {
    if (!freshRootPublished && existsSync(planned.stagingDirectory)) rmSync(planned.stagingDirectory, { recursive: true });
    lock?.release();
  }
}
