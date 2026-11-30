import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  createUtf8RegularFileIfMissingOrExact,
  readUtf8RegularFileNoFollow,
  replaceOwnerOnlyUtf8RegularFileNoFollow,
} from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { ResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { removeOwnedArtifactTree } from './artifact-materializer.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import type { DatabasePhysicalFiles } from './backup-restore.js';
import { databasePlatformPolicyFor } from './database-platform-policy.js';
import { databaseSwitchPlatformPolicyFor } from './database-switch-platform-policy.js';
import { developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';
import { directoryIdentity, fsyncDirectory, ownerOnlyDirectoryIdentity, verifyRootIdentityV1 } from './fs-target-discipline.js';
import {
  type ActivationReceipt,
  ActivationReceiptSchema,
  type ActivePair,
  type InstallationLifecyclePayloadV3,
  InstallationLifecyclePayloadV3Schema,
  PackageUpgradeFactsSchema,
  PackageUpgradeFactsV4Schema,
} from './installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import {
  discoverLifecycleOperationArtifact,
  lifecycleOperationArtifactState,
  readLifecycleOperationEntry,
  readLifecycleOperationFacts,
  removeLifecycleOperationArtifact,
} from './lifecycle-operation-artifact.js';
import { removeLifecycleDataGeneration, removeLifecycleExecutable } from './lifecycle-owned-artifact-cleanup.js';
import { appendLifecycleTerminalReceipt } from './lifecycle-terminal-receipts.js';
import { packageUpgradeDerivedUuid } from './package-upgrade-identity.js';
import { inspectPortableArchiveFile } from './portable-archive-file-identity.js';
import { coreAllocationPolicy } from './stable-core-allocation-policy.js';

const invalid = (detail: string): Error => new Error(`PACKAGE_UPGRADE_ACTIVATION_INVALID: ${detail}`);
const digest = (value: unknown): string =>
  createHash('sha256')
    .update(Buffer.from(canonicalJsonScj1(value, invalid), 'utf8'))
    .digest('hex');

const STABLE_LAUNCHER_ARTIFACT = 'core/stable-launcher.cjs';
const utf8Digest = (content: string): string => createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');

/**
 * Publishes the launcher pinned by the attested package generation inventory.
 * Rejects foreign bytes and accepts the exact target on reentry after publication.
 */
export function replaceStableLauncherForPackagePair(
  active: ActivePair,
  stored: { readonly path: string; readonly digest: string; readonly contractVersion: 1 },
  expectedTargetDigest?: string,
): { readonly path: string; readonly digest: string; readonly contractVersion: 1 } {
  const inventory = walkArtifactFilesV1({ root: active.executableRoot, invalid, executablePaths: developmentExecutablePaths() });
  const contract = developmentExecutableContract({ platform: active.platform, arch: active.arch, files: inventory });
  if (contract.executableInventoryDigest !== active.executableInventoryDigest) {
    throw invalid('package executable inventory diverged before stable launcher replacement');
  }
  // Historical macOS generations keep their frozen launcher. New generations
  // advertise the policy in the same authenticated inventory as its launcher.
  if (active.platform === 'darwin' && coreAllocationPolicy(inventory, active.platform) === 'INHERITED' && expectedTargetDigest === undefined) return stored;
  const artifact = inventory.find(({ path }) => path === STABLE_LAUNCHER_ARTIFACT);
  if (artifact === undefined) throw invalid('package generation does not carry the stable launcher artifact');
  if (expectedTargetDigest !== undefined && artifact.sha256 !== expectedTargetDigest) throw invalid('candidate stable launcher differs from package facts');
  return replaceOwnedStableLauncherBytes(stored, {
    path: join(active.executableRoot, 'core', 'stable-launcher.cjs'),
    digest: artifact.sha256,
  });
}

/** Internal crash-recovery seam for the installation-scoped launcher owner. */
export function replaceOwnedStableLauncherBytes(
  stored: { readonly path: string; readonly digest: string; readonly contractVersion: 1 },
  targetArtifact: { readonly path: string; readonly digest: string },
): { readonly path: string; readonly digest: string; readonly contractVersion: 1 } {
  const target = readUtf8RegularFileNoFollow(targetArtifact.path, 192 * 1024);
  if (utf8Digest(target.content) !== targetArtifact.digest) {
    throw invalid('stable launcher artifact content diverged from the activated inventory');
  }
  let current: ReturnType<typeof readUtf8RegularFileNoFollow>;
  try {
    current = readUtf8RegularFileNoFollow(stored.path, 192 * 1024);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    createUtf8RegularFileIfMissingOrExact(stored.path, target.content);
    fsyncDirectory(dirname(stored.path));
    return { path: stored.path, digest: targetArtifact.digest, contractVersion: 1 };
  }
  const currentDigest = utf8Digest(current.content);
  if (currentDigest === targetArtifact.digest) {
    return { path: stored.path, digest: targetArtifact.digest, contractVersion: 1 };
  }
  if (currentDigest !== stored.digest) throw invalid('stable launcher drifted from the lifecycle owner before replacement');
  replaceOwnerOnlyUtf8RegularFileNoFollow(stored.path, target.content);
  fsyncDirectory(dirname(stored.path));
  return { path: stored.path, digest: targetArtifact.digest, contractVersion: 1 };
}

type PackageOperation = Extract<NonNullable<InstallationLifecyclePayloadV3['coordinatorPayload']['currentOperation']>, { kind: 'PACKAGE_UPGRADE' }>;

function operation(current: InstallationLifecyclePayloadV3, operationId: string): PackageOperation {
  const value = current.coordinatorPayload.currentOperation;
  if (value?.kind !== 'PACKAGE_UPGRADE' || value.operationId !== operationId) throw invalid('operation is absent or foreign');
  return value;
}

function facts(current: InstallationLifecyclePayloadV3, value: PackageOperation) {
  if (value.phasePayload.operationArtifact === null) throw invalid('operation artifact is absent');
  const parsed = PackageUpgradeFactsSchema.parse(
    readLifecycleOperationFacts({
      descriptor: value.phasePayload.operationArtifact,
      operationId: value.operationId,
      kind: value.kind,
      operationsRoot: current.coordinatorPayload.roots.operationsRoot,
    }),
  );
  if (
    digest(parsed.previousPair) !== value.phasePayload.previousPairRef.pairSha256 ||
    digest(parsed.targetPair) !== value.phasePayload.targetPairRef?.pairSha256 ||
    digest(parsed.packageIdentity) !== digest(value.phasePayload.packageIdentity) ||
    digest(parsed.trustIdentity) !== digest(value.phasePayload.trustIdentity)
  ) {
    throw invalid('artifact facts do not match the lifecycle operation');
  }
  return parsed;
}

function packageHighwaters(current: InstallationLifecyclePayloadV3, value: PackageOperation) {
  const identity = value.phasePayload.packageIdentity;
  const next = {
    channel: identity.channel,
    packageId: identity.packageId,
    packageDigest: identity.packageDigest,
    buildIdentity: identity.buildIdentity,
    buildSequence: identity.buildSequence,
    platform: identity.platform,
    arch: identity.arch,
  };
  return [...current.coordinatorPayload.packageHighwaters.filter(({ channel }) => channel !== next.channel), next].sort((left, right) =>
    Buffer.compare(Buffer.from(left.channel, 'utf8'), Buffer.from(right.channel, 'utf8')),
  );
}

async function removeRollbackBackup(backupRoot: string, receipt: NonNullable<PackageOperation['phasePayload']['backupReceipt']>): Promise<void> {
  if (!/^[A-Za-z0-9._-]{1,255}$/u.test(receipt.backupRelative)) throw invalid('backup path is not one managed leaf');
  const path = join(backupRoot, receipt.backupRelative);
  if (!existsSync(path)) return;
  const inspected = await inspectPortableArchiveFile({
    requestedPath: path,
    consume: async (chunks) => {
      for await (const _chunk of chunks) {
        /* hash complete bytes */
      }
    },
  });
  if (Number(inspected.identity.sizeBytesDecimal) !== receipt.backupBytes || inspected.identity.archiveSha256 !== receipt.backupSha256)
    throw invalid('rollback backup changed before cleanup');
  const metadata = lstatSync(path, { bigint: true });
  secureNativeFiles.removeOwnerOnlyRegularFile(path, metadata.dev, metadata.ino, Number(metadata.size), metadata.mtimeNs, metadata.ctimeNs);
}

function removeUncommittedRollbackBackup(backupRoot: string, operationId: string, physicalFiles: DatabasePhysicalFiles, cleanup: ResourceCleanupPolicy): void {
  const snapshotPath = join(backupRoot, `.sapilume-package-snapshot-${operationId}.db`);
  const paths = [join(backupRoot, `package-upgrade-${operationId}.sapbk`), ...physicalFiles.fileSetPaths(snapshotPath)];
  cleanup.run(
    'uncommitted rollback artifact cleanup failed',
    paths.map((path) => () => {
      if (!existsSync(path)) return;
      const metadata = lstatSync(path, { bigint: true });
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n) {
        throw invalid('uncommitted rollback artifact is not one direct regular file');
      }
      secureNativeFiles.removeOwnerOnlyRegularFile(path, metadata.dev, metadata.ino, Number(metadata.size), metadata.mtimeNs, metadata.ctimeNs);
    }),
  );
}

function attestedExecutableInventory(pair: ActivePair): Buffer {
  const inventory = developmentExecutableContract({
    platform: pair.platform,
    arch: pair.arch,
    files: walkArtifactFilesV1({ root: pair.executableRoot, invalid, executablePaths: developmentExecutablePaths() }),
  }).inventoryBytes;
  if (createHash('sha256').update(inventory).digest('hex') !== pair.executableInventoryDigest) {
    throw invalid('executable inventory does not match its pair');
  }
  return inventory;
}

function assertActivationReceipt(
  receiptInput: ActivationReceipt,
  current: InstallationLifecyclePayloadV3,
  value: PackageOperation,
  active: ActivePair,
): ActivationReceipt {
  const receipt = ActivationReceiptSchema.parse(receiptInput);
  const service = current.coordinatorPayload.serviceRef;
  if (
    service === null ||
    receipt.operationId !== value.operationId ||
    receipt.pairRef.pairId !== active.pairId ||
    receipt.pairRef.pairSha256 !== digest(active) ||
    receipt.activePairBindingId !== active.activePairBindingId ||
    receipt.serviceDefinitionDigest !== service.definitionDigest ||
    receipt.buildIdentity !== active.buildIdentity ||
    receipt.schemaFamily !== active.schemaFamily ||
    receipt.schemaVersion !== active.schemaVersion ||
    receipt.restoreEpoch !== active.restoreEpoch
  ) {
    throw invalid('target activation receipt is invalid');
  }
  return receipt;
}

function assertAbsent(path: string): void {
  if (existsSync(path)) throw invalid('operation artifact remains present');
}

function removeExactOwnedTree(parentRoot: string, leaf: string): void {
  const path = join(parentRoot, leaf);
  if (!existsSync(path)) return;
  removeOwnedArtifactTree(ownerOnlyDirectoryIdentity(path, invalid), directoryIdentity(parentRoot, invalid));
}

/** Exact pre-activation abort owner. Every possible candidate path is derived from the durable operation id. */
export async function abortPackageUpgradeBeforeActivation(input: {
  readonly storePath: string;
  readonly generationsRoot: string;
  readonly backupRoot: string;
  readonly baton: InstallationLifecycleLockBaton;
  readonly nowMs: number;
  readonly summaryCode?: string | undefined;
}): Promise<boolean> {
  if (!input.baton.isHeld()) throw invalid('lifecycle baton is not held');
  const store = new InstallationLifecycleStore(input.storePath);
  const current = store.readV3();
  const value = current?.coordinatorPayload.currentOperation;
  if (current === null || value?.kind !== 'PACKAGE_UPGRADE') return false;
  if (current.launcherControl.operationControl?.status !== 'RUNNING' || current.launcherControl.operationalHealth === 'REPAIR_REQUIRED') {
    throw invalid('failed package operation cannot remove candidate artifacts');
  }
  if (
    current.launcherControl.installationState.mode !== 'ACTIVE' ||
    digest(current.launcherControl.installationState.activePair) !== value.phasePayload.previousPairRef.pairSha256 ||
    current.launcherControl.launcherView !== null ||
    ['ACTIVATING', 'RESTART_VERIFYING', 'FINALIZING'].includes(value.phasePayload.phase)
  ) {
    throw invalid('package operation has crossed the pre-activation abort boundary');
  }
  if (value.phasePayload.phase === 'QUARANTINE_READY') {
    const launcher = current.launcherControl.stableLauncher;
    if (utf8Digest(readUtf8RegularFileNoFollow(launcher.path, 192 * 1024).content) !== launcher.digest) {
      throw invalid('uncommitted stable launcher replacement requires the original package to resume');
    }
  }
  const executableLeaf = packageUpgradeDerivedUuid(value.operationId, 'executable');
  const dataLeaf = packageUpgradeDerivedUuid(value.operationId, 'data');
  removeExactOwnedTree(join(input.generationsRoot, 'executable'), `staging-${executableLeaf}`);
  removeExactOwnedTree(join(input.generationsRoot, 'executable'), executableLeaf);
  removeExactOwnedTree(join(input.generationsRoot, 'data'), dataLeaf);
  if (value.phasePayload.backupReceipt !== null) {
    await removeRollbackBackup(input.backupRoot, value.phasePayload.backupReceipt);
  } else {
    const platform = current.launcherControl.installationState.activePair.platform;
    const physicalFiles = databaseSwitchPlatformPolicyFor(platform).physicalFiles;
    removeUncommittedRollbackBackup(input.backupRoot, value.operationId, physicalFiles, databasePlatformPolicyFor(platform).cleanup);
  }
  let descriptor = value.phasePayload.operationArtifact;
  if (descriptor === null) {
    try {
      descriptor = discoverLifecycleOperationArtifact({
        operationId: value.operationId,
        kind: value.kind,
        operationsRoot: current.coordinatorPayload.roots.operationsRoot,
        platform: current.launcherControl.installationState.activePair.platform,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      descriptor = null;
    }
  }
  if (descriptor !== null) {
    removeLifecycleOperationArtifact({
      descriptor,
      operationId: value.operationId,
      kind: value.kind,
      operationsRoot: current.coordinatorPayload.roots.operationsRoot,
    });
  } else {
    removeExactOwnedTree(current.coordinatorPayload.roots.operationsRoot, value.operationId);
  }
  store.compareAndSwapV3(current.launcherControl.storeRevision, input.baton, (live) => {
    const liveOperation = operation(live, value.operationId);
    if (
      live.launcherControl.installationState.mode !== 'ACTIVE' ||
      digest(live.launcherControl.installationState.activePair) !== liveOperation.phasePayload.previousPairRef.pairSha256 ||
      live.launcherControl.launcherView !== null
    )
      throw invalid('pre-activation abort context changed');
    const finalStoreRevision = live.launcherControl.storeRevision + 1;
    return InstallationLifecyclePayloadV3Schema.parse({
      ...live,
      launcherControl: {
        ...live.launcherControl,
        storeRevision: finalStoreRevision,
        operationalHealth: 'HEALTHY',
        applicationBarrier: {
          mode: 'OPEN',
          revision: live.launcherControl.applicationBarrier.revision + 1,
          reason: 'PACKAGE_UPGRADE_ABORTED',
          sinceMs: input.nowMs,
        },
        operationControl: null,
      },
      coordinatorPayload: {
        ...live.coordinatorPayload,
        currentOperation: null,
        terminalReceipts: appendLifecycleTerminalReceipt(live.coordinatorPayload.terminalReceipts, {
          schema: 'LIFECYCLE_TERMINAL_RECEIPT_V1',
          operationId: liveOperation.operationId,
          kind: 'PACKAGE_UPGRADE',
          outcome: 'FAILED',
          completedAtMs: input.nowMs,
          finalStoreRevision,
          summaryCode: input.summaryCode ?? 'PACKAGE_UPGRADE_PRE_ACTIVATION_FAILED',
        }),
      },
    });
  });
  return true;
}

/** Fail-closed owner for a candidate PID whose forceful termination could not be confirmed. */
export function markPackageUpgradeRepairRequired(input: {
  readonly storePath: string;
  readonly baton: InstallationLifecycleLockBaton;
  readonly nowMs: number;
}): void {
  const store = new InstallationLifecycleStore(input.storePath);
  const current = store.readV3();
  const value = current?.coordinatorPayload.currentOperation;
  if (
    current === null ||
    value?.kind !== 'PACKAGE_UPGRADE' ||
    current.launcherControl.applicationBarrier.mode !== 'CLOSED' ||
    !['CANDIDATE_MIGRATING', 'CANDIDATE_ATTESTING'].includes(value.phasePayload.phase) ||
    current.launcherControl.operationControl?.status !== 'RUNNING'
  ) {
    throw invalid('unconfirmed candidate termination has no closed package operation');
  }
  store.compareAndSwapV3(current.launcherControl.storeRevision, input.baton, (live) => ({
    ...live,
    launcherControl: {
      ...live.launcherControl,
      storeRevision: live.launcherControl.storeRevision + 1,
      operationalHealth: 'REPAIR_REQUIRED',
      operationControl: {
        operationId: value.operationId,
        kindToken: value.kind,
        status: 'FAILED',
        updatedAtMs: input.nowMs,
      },
    },
  }));
}

/** Commits target attestation before manifest-last cleanup and the terminal package activation CAS. */
export async function finalizePackageUpgradeActivation(input: {
  readonly storePath: string;
  readonly generationsRoot: string;
  readonly backupRoot: string;
  readonly baton: InstallationLifecycleLockBaton;
  readonly operationId: string;
  readonly activationReceipt?: ActivationReceipt | undefined;
  readonly launchAttemptToken?: string | undefined;
  readonly nowMs: number;
}): Promise<void> {
  if (!input.baton.isHeld()) throw invalid('lifecycle baton is not held');
  const store = new InstallationLifecycleStore(input.storePath);
  let current = store.readV3();
  if (current === null) throw invalid('v3 lifecycle store is absent');
  let value = operation(current, input.operationId);
  const active = current.launcherControl.installationState.mode === 'ACTIVE' ? current.launcherControl.installationState.activePair : null;
  if (
    active === null ||
    digest(active) !== value.phasePayload.targetPairRef?.pairSha256 ||
    current.launcherControl.applicationBarrier.mode !== 'CLOSED' ||
    current.launcherControl.operationControl?.status !== 'RUNNING'
  )
    throw invalid('target activation context is invalid');

  if (value.phasePayload.phase === 'RESTART_VERIFYING') {
    if (
      input.activationReceipt === undefined ||
      input.launchAttemptToken === undefined ||
      current.launcherControl.launcherView?.launchAttempt?.attemptId !== input.launchAttemptToken ||
      current.launcherControl.launcherView.launchAttempt.phase !== 'TARGET'
    ) {
      throw invalid('target launch attempt is invalid');
    }
    const activationReceipt = assertActivationReceipt(input.activationReceipt, current, value, active);
    facts(current, value);
    current = store.compareAndSwapV3(current.launcherControl.storeRevision, input.baton, (live) => {
      const liveOperation = operation(live, input.operationId);
      if (
        liveOperation.phasePayload.phase !== 'RESTART_VERIFYING' ||
        live.launcherControl.launcherView?.activationPhase !== 'RESTART_VERIFYING' ||
        live.launcherControl.launcherView.launchAttempt?.attemptId === undefined
      ) {
        throw invalid('target activation context changed');
      }
      return InstallationLifecyclePayloadV3Schema.parse({
        ...live,
        launcherControl: {
          ...live.launcherControl,
          storeRevision: live.launcherControl.storeRevision + 1,
          launcherView: null,
        },
        coordinatorPayload: {
          ...live.coordinatorPayload,
          activePackageIdentity: liveOperation.phasePayload.packageIdentity,
          packageHighwaters: packageHighwaters(live, liveOperation),
          trustHighwater: liveOperation.phasePayload.trustIdentity,
          currentOperation: {
            ...liveOperation,
            phasePayload: { ...liveOperation.phasePayload, phase: 'FINALIZING', activationReceipt },
          },
        },
      });
    });
    value = operation(current, input.operationId);
  }
  if (value.phasePayload.phase !== 'FINALIZING' || value.phasePayload.activationReceipt === null || current.launcherControl.launcherView !== null)
    throw invalid('target finalization context is invalid');
  const replacedStableLauncher = replaceStableLauncherForPackagePair(active, current.launcherControl.stableLauncher);
  const descriptor = value.phasePayload.operationArtifact!;
  const artifactState = lifecycleOperationArtifactState({
    descriptor,
    operationId: value.operationId,
    kind: value.kind,
    operationsRoot: current.coordinatorPayload.roots.operationsRoot,
  });
  if (artifactState === 'INTACT') {
    const exactFacts = facts(current, value);
    const previousInventory = readLifecycleOperationEntry({
      descriptor,
      operationId: value.operationId,
      kind: value.kind,
      operationsRoot: current.coordinatorPayload.roots.operationsRoot,
      entryRef: exactFacts.previousExecutableInventoryRef,
      contentSchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
    });
    removeLifecycleDataGeneration(exactFacts.previousPair, { generationsRoot: input.generationsRoot });
    removeLifecycleExecutable(exactFacts.previousPair, previousInventory, { generationsRoot: input.generationsRoot });
    await removeRollbackBackup(input.backupRoot, value.phasePayload.backupReceipt!);
  }
  removeLifecycleOperationArtifact({
    descriptor,
    operationId: value.operationId,
    kind: value.kind,
    operationsRoot: current.coordinatorPayload.roots.operationsRoot,
  });
  assertAbsent(descriptor.root);
  store.compareAndSwapV3(current.launcherControl.storeRevision, input.baton, (live) => {
    const liveOperation = operation(live, input.operationId);
    if (
      liveOperation.phasePayload.phase !== 'FINALIZING' ||
      liveOperation.phasePayload.activationReceipt === null ||
      live.launcherControl.launcherView !== null ||
      live.launcherControl.operationControl?.status !== 'RUNNING'
    ) {
      throw invalid('terminal activation context changed');
    }
    const finalStoreRevision = live.launcherControl.storeRevision + 1;
    return InstallationLifecyclePayloadV3Schema.parse({
      ...live,
      launcherControl: {
        ...live.launcherControl,
        storeRevision: finalStoreRevision,
        stableLauncher: replacedStableLauncher,
        operationalHealth: 'HEALTHY',
        applicationBarrier: {
          mode: 'OPEN',
          revision: live.launcherControl.applicationBarrier.revision + 1,
          reason: 'PACKAGE_ACTIVE',
          sinceMs: input.nowMs,
        },
        operationControl: null,
      },
      coordinatorPayload: {
        ...live.coordinatorPayload,
        currentOperation: null,
        terminalReceipts: appendLifecycleTerminalReceipt(live.coordinatorPayload.terminalReceipts, {
          schema: 'LIFECYCLE_TERMINAL_RECEIPT_V1',
          operationId: liveOperation.operationId,
          kind: 'PACKAGE_UPGRADE',
          outcome: 'COMPLETED',
          completedAtMs: input.nowMs,
          finalStoreRevision,
          summaryCode: 'PACKAGE_ACTIVE',
        }),
      },
    });
  });
}

/** Cleans the rejected target after the generic launcher has attested and restored the previous pair. */
export async function finalizePackageUpgradeRollback(input: {
  readonly storePath: string;
  readonly generationsRoot: string;
  readonly backupRoot: string;
  readonly baton: InstallationLifecycleLockBaton;
  readonly operationId: string;
  readonly nowMs: number;
}): Promise<void> {
  if (!input.baton.isHeld()) throw invalid('lifecycle baton is not held');
  const store = new InstallationLifecycleStore(input.storePath);
  let current = store.readV3();
  if (current === null) throw invalid('v3 lifecycle store is absent');
  let value = operation(current, input.operationId);
  const active = current.launcherControl.installationState.mode === 'ACTIVE' ? current.launcherControl.installationState.activePair : null;
  if (
    active === null ||
    digest(active) !== value.phasePayload.previousPairRef.pairSha256 ||
    current.launcherControl.launcherView !== null ||
    current.launcherControl.operationControl?.status !== 'ROLLED_BACK' ||
    current.launcherControl.applicationBarrier.mode !== 'CLOSED'
  )
    throw invalid('rollback context is invalid');
  if (value.phasePayload.phase === 'ACTIVATING' || value.phasePayload.phase === 'RESTART_VERIFYING') {
    current = store.compareAndSwapV3(current.launcherControl.storeRevision, input.baton, (live) => {
      const liveOperation = operation(live, input.operationId);
      return InstallationLifecyclePayloadV3Schema.parse({
        ...live,
        launcherControl: { ...live.launcherControl, storeRevision: live.launcherControl.storeRevision + 1 },
        coordinatorPayload: {
          ...live.coordinatorPayload,
          currentOperation: {
            ...liveOperation,
            phasePayload: { ...liveOperation.phasePayload, phase: 'FINALIZING' },
          },
        },
      });
    });
    value = operation(current, input.operationId);
  }
  if (value.phasePayload.phase !== 'FINALIZING' || value.phasePayload.activationReceipt !== null) {
    throw invalid('rollback finalization phase is invalid');
  }
  let descriptor = value.phasePayload.operationArtifact!;
  const artifactState = lifecycleOperationArtifactState({
    descriptor,
    operationId: value.operationId,
    kind: value.kind,
    operationsRoot: current.coordinatorPayload.roots.operationsRoot,
  });
  if (artifactState === 'INTACT') {
    let exactFacts = facts(current, value);
    if (exactFacts.schema === 'PACKAGE_UPGRADE_FACTS_V5') {
      const stored = current.launcherControl.stableLauncher;
      if (stored.digest === exactFacts.targetLauncherDigest) {
        const original = exactFacts.previousLauncherRef;
        const stableLauncher = replaceOwnedStableLauncherBytes(stored, { path: join(descriptor.root, original.path), digest: original.sha256 });
        current = store.compareAndSwapV3(current.launcherControl.storeRevision, input.baton, (live) => ({
          ...live,
          launcherControl: { ...live.launcherControl, storeRevision: live.launcherControl.storeRevision + 1, stableLauncher },
        }));
      } else if (
        stored.digest !== exactFacts.previousLauncherRef.sha256 ||
        utf8Digest(readUtf8RegularFileNoFollow(stored.path, 192 * 1024).content) !== stored.digest
      ) {
        throw invalid('rollback stable launcher is foreign');
      }
    }
    if (exactFacts.targetPair.platform === 'win32' && exactFacts.schema !== 'PACKAGE_UPGRADE_FACTS_V4') {
      let targetInventory: Buffer;
      try {
        const migration = discoverLifecycleOperationArtifact({
          operationId: value.operationId,
          kind: value.kind,
          operationsRoot: current.coordinatorPayload.roots.operationsRoot,
          platform: 'win32',
          packageFactsMigration: true,
        });
        if (migration !== null) {
          const migrationInput = {
            descriptor: migration,
            operationId: value.operationId,
            kind: value.kind,
            operationsRoot: current.coordinatorPayload.roots.operationsRoot,
          };
          const migrationFacts = PackageUpgradeFactsV4Schema.parse(readLifecycleOperationFacts(migrationInput));
          if (digest(migrationFacts.migrationSourceArtifact) !== digest(descriptor)) throw invalid('unbound migration has a different source artifact');
          targetInventory = Buffer.from(
            readLifecycleOperationEntry({
              ...migrationInput,
              entryRef: migrationFacts.targetExecutableInventoryRef,
              contentSchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
            }),
          );
        } else {
          verifyRootIdentityV1(exactFacts.targetPair.executableRoot, exactFacts.targetPair.executableRootIdentity, invalid);
          targetInventory = attestedExecutableInventory(exactFacts.targetPair);
        }
      } catch (error) {
        throw new Error(
          'PACKAGE_UPGRADE_ACTIVATION_INVALID: legacy Windows rollback requires an intact target or its exact signed package supplied to resume',
          { cause: error },
        );
      }
      current = store.migratePackageUpgradeFactsV3ToV4(current.launcherControl.storeRevision, input.baton, {
        expectedArtifact: descriptor,
        targetInventory,
      });
      value = operation(current, input.operationId);
      descriptor = value.phasePayload.operationArtifact!;
      exactFacts = facts(current, value);
    }
    const targetInventory =
      exactFacts.schema === 'PACKAGE_UPGRADE_FACTS_V4'
        ? readLifecycleOperationEntry({
            descriptor,
            operationId: value.operationId,
            kind: value.kind,
            operationsRoot: current.coordinatorPayload.roots.operationsRoot,
            entryRef: exactFacts.targetExecutableInventoryRef,
            contentSchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
          })
        : null;
    removeLifecycleDataGeneration(exactFacts.targetPair, { generationsRoot: input.generationsRoot });
    removeLifecycleExecutable(exactFacts.targetPair, targetInventory ?? attestedExecutableInventory(exactFacts.targetPair), {
      generationsRoot: input.generationsRoot,
    });
    await removeRollbackBackup(input.backupRoot, value.phasePayload.backupReceipt!);
  }
  removeLifecycleOperationArtifact({
    descriptor,
    operationId: value.operationId,
    kind: value.kind,
    operationsRoot: current.coordinatorPayload.roots.operationsRoot,
  });
  assertAbsent(descriptor.root);
  store.compareAndSwapV3(current.launcherControl.storeRevision, input.baton, (live) => {
    const liveOperation = operation(live, input.operationId);
    if (liveOperation.phasePayload.phase !== 'FINALIZING' || live.launcherControl.operationControl?.status !== 'ROLLED_BACK') {
      throw invalid('terminal rollback context changed');
    }
    const finalStoreRevision = live.launcherControl.storeRevision + 1;
    return InstallationLifecyclePayloadV3Schema.parse({
      ...live,
      launcherControl: {
        ...live.launcherControl,
        storeRevision: finalStoreRevision,
        operationalHealth: 'HEALTHY',
        applicationBarrier: {
          mode: 'OPEN',
          revision: live.launcherControl.applicationBarrier.revision + 1,
          reason: 'PACKAGE_UPGRADE_ROLLED_BACK',
          sinceMs: input.nowMs,
        },
        operationControl: null,
      },
      coordinatorPayload: {
        ...live.coordinatorPayload,
        currentOperation: null,
        terminalReceipts: appendLifecycleTerminalReceipt(live.coordinatorPayload.terminalReceipts, {
          schema: 'LIFECYCLE_TERMINAL_RECEIPT_V1',
          operationId: liveOperation.operationId,
          kind: 'PACKAGE_UPGRADE',
          outcome: 'ROLLED_BACK',
          completedAtMs: input.nowMs,
          finalStoreRevision,
          summaryCode: 'PACKAGE_UPGRADE_TARGET_CRASH_ROLLBACK',
        }),
      },
    });
  });
}
