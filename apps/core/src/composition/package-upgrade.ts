import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { pendingDatabaseChildren } from '../adapters/sqlite/database-integrity.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { canonicalArtifactSecurityPlatformPolicy } from './artifact-security-platform-policy.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import { restoreBackupArchiveToFile } from './backup-archive.js';
import { createAuthenticatedRollbackBackup } from './backup-restore.js';
import { databasePlatformPolicyFor } from './database-platform-policy.js';
import { databaseSwitchPlatformPolicyFor } from './database-switch-platform-policy.js';
import { developmentExecutableContract, developmentExecutablePaths } from './development-executable-contract.js';
import { directoryIdentity, rootIdentityV1 } from './fs-target-discipline.js';
import {
  type ActivePair,
  ActivePairSchema,
  type CurrentInstallationLifecyclePayload,
  type InstallationLifecyclePayloadV3,
  InstallationLifecyclePayloadV3Schema,
  PackageUpgradeFactsSchema,
  Sapbk02RollbackReceiptV1Schema,
} from './installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import type { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { publishLifecycleOperationArtifact, readLifecycleOperationFacts } from './lifecycle-operation-artifact.js';
import { materializeVerifiedSapkg01, PackageCandidateInvalid, runPackageCandidateAttestation } from './package-candidate.js';
import { readVerifiedSapkg01 } from './package-format.js';
import { acceptPackageTrustPolicyV1, packageTrustPolicySignerV1, parsePackageTrustPolicyV1 } from './package-trust-policy.js';
import {
  abortPackageUpgradeBeforeActivation,
  finalizePackageUpgradeRollback,
  markPackageUpgradeRepairRequired,
  replaceStableLauncherForPackagePair,
} from './package-upgrade-activation.js';
import { packageUpgradeBindingId, packageUpgradeDerivedUuid } from './package-upgrade-identity.js';
import { inspectPortableArchiveFile } from './portable-archive-file-identity.js';
import { coreAllocationPolicy } from './stable-core-allocation-policy.js';

const invalid = (detail: string): Error => new Error(`PACKAGE_UPGRADE_INVALID: ${detail}`);
const digest = (value: unknown): string =>
  createHash('sha256')
    .update(Buffer.from(canonicalJsonScj1(value, invalid), 'utf8'))
    .digest('hex');
const pairRef = (pair: ActivePair): { readonly pairId: string; readonly pairSha256: string } => ({
  pairId: pair.pairId,
  pairSha256: digest(pair),
});

type PackageOperation = Extract<NonNullable<InstallationLifecyclePayloadV3['coordinatorPayload']['currentOperation']>, { kind: 'PACKAGE_UPGRADE' }>;

export interface PreparedPackageUpgrade {
  readonly operationId: string;
  readonly previousPair: ActivePair;
  readonly targetPair: ActivePair;
  readonly packageIdentity: PackageOperation['phasePayload']['packageIdentity'];
  readonly trustIdentity: PackageOperation['phasePayload']['trustIdentity'];
}

interface UpgradeInput {
  readonly store: InstallationLifecycleStore;
  readonly baton: InstallationLifecycleLockBaton;
  readonly packagePath: string;
  readonly exactPolicyBytes: string;
  readonly operationsRoot: string;
  readonly executableGenerationsRoot: string;
  readonly dataGenerationsRoot: string;
  readonly backupRoot: string;
  readonly backupKey: Buffer;
  readonly liveDatabase: SqliteDatabase;
  readonly stableRuntimeNodePath: string;
  readonly isolatedTempRoot: string;
  readonly nowMs?: number | undefined;
}

function packageOperation(payload: InstallationLifecyclePayloadV3, operationId: string): PackageOperation {
  const operation = payload.coordinatorPayload.currentOperation;
  if (operation?.kind !== 'PACKAGE_UPGRADE' || operation.operationId !== operationId) throw invalid('package operation is absent or foreign');
  return operation;
}

function updateOperation(
  current: InstallationLifecyclePayloadV3,
  operationId: string,
  patch: (operation: PackageOperation) => PackageOperation,
  nowMs: number,
  launcherPatch: Partial<InstallationLifecyclePayloadV3['launcherControl']> = {},
): InstallationLifecyclePayloadV3 {
  if (current.launcherControl.operationControl?.status !== 'RUNNING' || current.launcherControl.operationalHealth === 'REPAIR_REQUIRED') {
    throw invalid('package operation cannot advance after failure');
  }
  const operation = patch(packageOperation(current, operationId));
  return InstallationLifecyclePayloadV3Schema.parse({
    ...current,
    launcherControl: {
      ...current.launcherControl,
      ...launcherPatch,
      storeRevision: current.launcherControl.storeRevision + 1,
      operationControl: {
        ...current.launcherControl.operationControl,
        operationId,
        kindToken: 'PACKAGE_UPGRADE',
        status: 'RUNNING',
        updatedAtMs: nowMs,
      },
    },
    coordinatorPayload: { ...current.coordinatorPayload, currentOperation: operation },
  });
}

function withPhase(operation: PackageOperation, phase: PackageOperation['phasePayload']['phase']): PackageOperation {
  return { ...operation, phasePayload: { ...operation.phasePayload, phase } };
}

function authenticateUpgradePackage(input: Pick<UpgradeInput, 'packagePath' | 'exactPolicyBytes'>, current: CurrentInstallationLifecyclePayload) {
  const parsedPolicy = parsePackageTrustPolicyV1(input.exactPolicyBytes);
  const verifiedPackage = readVerifiedSapkg01({
    packagePath: input.packagePath,
    signerPublicKey: (manifest) => packageTrustPolicySignerV1(parsedPolicy, manifest),
  });
  const accepted = acceptPackageTrustPolicyV1({
    exactPolicyBytes: input.exactPolicyBytes,
    verifiedPackage,
    packageHighwaters: current.storeVersion === 3 ? current.coordinatorPayload.packageHighwaters : [],
    trustHighwater: current.storeVersion === 3 ? current.coordinatorPayload.trustHighwater : null,
  });
  return { verifiedPackage, accepted };
}

type AuthenticatedUpgradePackage = ReturnType<typeof authenticateUpgradePackage>;
type PackageFacts = ReturnType<typeof PackageUpgradeFactsSchema.parse>;

function publishPackageLauncherView(input: UpgradeInput, current: InstallationLifecyclePayloadV3, facts: PackageFacts, nowMs: number) {
  if (
    packageOperation(current, facts.operationId).phasePayload.phase !== 'QUARANTINE_READY' ||
    current.launcherControl.launcherView !== null ||
    current.launcherControl.applicationBarrier.mode !== 'CLOSED'
  ) {
    throw invalid('package launcher publication requires the closed quarantine');
  }
  const stored = current.launcherControl.stableLauncher;
  if (facts.schema === 'PACKAGE_UPGRADE_FACTS_V5' && stored.digest !== facts.previousLauncherRef.sha256) {
    throw invalid('previous launcher differs from the authenticated operation');
  }
  // The barrier is closed with no launcher view until both the replacement
  // and its digest are durable. Restart can repeat the same publication.
  const stableLauncher =
    facts.schema === 'PACKAGE_UPGRADE_FACTS_V5' ? replaceStableLauncherForPackagePair(facts.targetPair, stored, facts.targetLauncherDigest) : stored;
  return input.store.compareAndSwapV3(current.launcherControl.storeRevision, input.baton, (live) =>
    updateOperation(live, facts.operationId, (operation) => withPhase(operation, 'ACTIVATING'), nowMs, {
      stableLauncher,
      launcherView: {
        targetPair: facts.targetPair,
        previousPair: facts.previousPair,
        activationPhase: 'PREPARED',
        operationId: facts.operationId,
        baseActivePairRevision: live.launcherControl.activePairRevision,
        launchAttempt: null,
      },
    }),
  );
}

/** Old-build coordinator path: prepares one verified quarantined pair and hands only PREPARED to the stable launcher. */
async function prepareTrustedPackageUpgradeOnce(
  input: UpgradeInput,
  boundary: CurrentInstallationLifecyclePayload,
  { verifiedPackage, accepted }: AuthenticatedUpgradePackage,
): Promise<PreparedPackageUpgrade> {
  if (
    boundary.launcherControl.installationState.mode !== 'ACTIVE' ||
    boundary.coordinatorPayload.currentOperation !== null ||
    boundary.launcherControl.operationControl !== null ||
    boundary.launcherControl.applicationBarrier.mode !== 'OPEN'
  )
    throw invalid('package upgrade requires one idle active installation');
  const previousPair = boundary.launcherControl.installationState.activePair;
  const physicalFiles = databaseSwitchPlatformPolicyFor(previousPair.platform).physicalFiles;
  const manifest = verifiedPackage.manifest;
  if (
    manifest.platform !== previousPair.platform ||
    manifest.arch !== previousPair.arch ||
    manifest.databaseSchema.family !== previousPair.schemaFamily ||
    previousPair.schemaVersion < manifest.databaseSchema.inputMin ||
    previousPair.schemaVersion > manifest.databaseSchema.inputMax ||
    manifest.lifecycleStoreSchema.min > 3 ||
    manifest.lifecycleStoreSchema.max < 3 ||
    manifest.stableLauncherContract.min > boundary.launcherControl.stableLauncher.contractVersion ||
    manifest.stableLauncherContract.max < boundary.launcherControl.stableLauncher.contractVersion
  ) {
    throw invalid('authenticated package is incompatible with the active pair');
  }
  const launcher = boundary.launcherControl.stableLauncher;
  const convertsLauncher = manifest.platform === 'darwin' && coreAllocationPolicy(verifiedPackage.entries, 'darwin') !== 'INHERITED';
  const targetLauncher = convertsLauncher ? verifiedPackage.entries.find(({ path }) => path === 'core/stable-launcher.cjs') : undefined;
  if (convertsLauncher && targetLauncher === undefined) throw invalid('candidate stable launcher is absent');
  const launcherBytes = targetLauncher === undefined ? null : Buffer.from(readUtf8RegularFileNoFollow(launcher.path, 192 * 1024).content, 'utf8');
  if (launcherBytes !== null && createHash('sha256').update(launcherBytes).digest('hex') !== launcher.digest) {
    throw invalid('previous launcher bytes differ from the lifecycle owner');
  }
  const previousLauncher = targetLauncher?.sha256 === launcher.digest ? null : launcherBytes;
  let current = boundary.storeVersion === 2 ? input.store.migrateV2ToV3(boundary.launcherControl.storeRevision, input.baton) : boundary;
  const operationId = randomUUID();
  const baseStoreRevision = current.launcherControl.storeRevision;
  const previousPairRef = pairRef(previousPair);
  const startedAtMs = input.nowMs ?? Date.now();
  current = input.store.compareAndSwapV3(baseStoreRevision, input.baton, (value) =>
    InstallationLifecyclePayloadV3Schema.parse({
      ...value,
      launcherControl: {
        ...value.launcherControl,
        storeRevision: baseStoreRevision + 1,
        operationControl: { operationId, kindToken: 'PACKAGE_UPGRADE', status: 'RUNNING', updatedAtMs: startedAtMs },
      },
      coordinatorPayload: {
        ...value.coordinatorPayload,
        currentOperation: {
          operationId,
          kind: 'PACKAGE_UPGRADE',
          phasePayload: {
            schema: 'PACKAGE_UPGRADE_PHASE_V3',
            phase: 'PREFLIGHT',
            baseStoreRevision,
            operationArtifact: null,
            previousPairRef,
            targetPairRef: null,
            packageIdentity: accepted.packageIdentity,
            trustIdentity: accepted.trustHighwater,
            backupReceipt: null,
            candidateReceipts: { migrate: null, attest: null },
            activationReceipt: null,
          },
        },
      },
    }),
  );
  const cas = (update: (value: InstallationLifecyclePayloadV3) => InstallationLifecyclePayloadV3): void => {
    current = input.store.compareAndSwapV3(current.launcherControl.storeRevision, input.baton, update);
  };
  cas((value) => updateOperation(value, operationId, (operation) => withPhase(operation, 'PACKAGE_VERIFYING'), startedAtMs));
  cas((value) =>
    updateOperation(value, operationId, (operation) => withPhase(operation, 'BARRIER_DRAINING'), startedAtMs, {
      applicationBarrier: {
        mode: 'DRAINING',
        revision: value.launcherControl.applicationBarrier.revision + 1,
        reason: 'PACKAGE_UPGRADE',
        sinceMs: startedAtMs,
      },
    }),
  );
  cas((value) =>
    updateOperation(value, operationId, (operation) => withPhase(operation, 'BACKUP_VERIFYING'), startedAtMs, {
      applicationBarrier: {
        mode: 'CLOSED',
        revision: value.launcherControl.applicationBarrier.revision + 1,
        reason: 'PACKAGE_UPGRADE',
        sinceMs: startedAtMs,
      },
    }),
  );

  secureNativeFiles.ensureOwnerOnlyDirectory(input.backupRoot);
  const backupRelative = `package-upgrade-${operationId}.sapbk`;
  const archivePath = join(input.backupRoot, backupRelative);
  const { manifest: backupManifest } = await createAuthenticatedRollbackBackup({
    liveDatabase: input.liveDatabase,
    snapshotSecurity: canonicalArtifactSecurityPlatformPolicy.rollbackSnapshot,
    physicalFiles,
    databasePolicy: databasePlatformPolicyFor(previousPair.platform),
    scratchRoot: input.backupRoot,
    snapshotLeaf: `.sapilume-package-snapshot-${operationId}.db`,
    key: input.backupKey,
    archivePath,
    installationId: current.launcherControl.installationId,
    createdAtMs: startedAtMs,
  });
  if (backupManifest.schemaVersion !== previousPair.schemaVersion) throw invalid('rollback backup schema differs from the active pair');
  const archive = await inspectPortableArchiveFile({
    requestedPath: archivePath,
    consume: async (chunks) => {
      for await (const _chunk of chunks) {
        /* complete identity hash */
      }
    },
  });
  const backupReceipt = Sapbk02RollbackReceiptV1Schema.parse({
    schema: 'SAPBK02_ROLLBACK_RECEIPT_V1',
    backupRelative,
    backupBytes: Number(archive.identity.sizeBytesDecimal),
    backupSha256: archive.identity.archiveSha256,
    manifestSha256: createHash('sha256')
      .update(Buffer.from(canonicalJsonScj1(backupManifest, invalid), 'utf8'))
      .digest('hex'),
    sourcePairRef: previousPairRef,
    schemaFamily: backupManifest.schemaFamily,
    schemaVersion: backupManifest.schemaVersion,
    createdAtMs: backupManifest.createdAtMs,
    verifiedAtMs: startedAtMs,
  });
  cas((value) =>
    updateOperation(
      value,
      operationId,
      (operation) => ({
        ...operation,
        phasePayload: { ...operation.phasePayload, backupReceipt },
      }),
      startedAtMs,
    ),
  );
  cas((value) => updateOperation(value, operationId, (operation) => withPhase(operation, 'CANDIDATE_MATERIALIZING'), startedAtMs));

  const executableGenerationId = packageUpgradeDerivedUuid(operationId, 'executable');
  const executable = await materializeVerifiedSapkg01({
    packagePath: input.packagePath,
    verifiedPackage,
    executableGenerationsRoot: input.executableGenerationsRoot,
    executableGenerationId,
    stagingLeaf: `staging-${executableGenerationId}`,
  });
  secureNativeFiles.ensureOwnerOnlyDirectory(input.dataGenerationsRoot);
  const dataParent = directoryIdentity(input.dataGenerationsRoot, invalid);
  const dataGenerationId = packageUpgradeDerivedUuid(operationId, 'data');
  const dataCreated = secureNativeFiles.createOwnerOnlyDirectory(dataParent.path, BigInt(dataParent.dev), BigInt(dataParent.ino), dataGenerationId);
  const dataDir = dataCreated.path;
  await restoreBackupArchiveToFile({
    key: input.backupKey,
    archivePath,
    databasePath: join(dataDir, 'sapilume.db'),
    maxSchemaVersion: manifest.databaseSchema.output,
  });
  const targetPair = ActivePairSchema.parse({
    pairId: packageUpgradeDerivedUuid(operationId, 'pair'),
    executableGenerationId,
    dataGenerationId,
    activePairBindingId: packageUpgradeBindingId(operationId),
    executableRoot: executable.root,
    executableRootIdentity: executable.rootIdentity,
    dataDir,
    dataDirIdentity: rootIdentityV1(dataDir, invalid, manifest.platform),
    entrypointRelative: manifest.entrypointRelative,
    entrypointDigest: executable.entrypointDigest,
    uiRootRelative: manifest.uiRootRelative,
    executableInventoryDigest: executable.inventoryDigest,
    buildIdentity: manifest.buildIdentity,
    provenance: 'TEST_SIGNED_ISOLATED',
    platform: manifest.platform,
    arch: manifest.arch,
    schemaFamily: manifest.databaseSchema.family,
    schemaVersion: manifest.databaseSchema.output,
    restoreEpoch: previousPair.restoreEpoch,
  });
  const targetPairRef = pairRef(targetPair);
  cas((value) =>
    updateOperation(
      value,
      operationId,
      (operation) => ({
        ...operation,
        phasePayload: { ...operation.phasePayload, targetPairRef },
      }),
      startedAtMs,
    ),
  );
  const migrationPlanDigest = digest(manifest.migrationPlan);
  const previousInventoryBytes = developmentExecutableContract({
    platform: previousPair.platform,
    arch: previousPair.arch,
    files: walkArtifactFilesV1({
      root: previousPair.executableRoot,
      invalid,
      executablePaths: developmentExecutablePaths(),
    }),
  }).inventoryBytes;
  const previousExecutableInventoryRef = {
    path: 'executable-inventory.scj1' as const,
    contentSchema: 'SAPILUME_EXECUTABLE_GENERATION_V1' as const,
    bytes: previousInventoryBytes.length,
    sha256: createHash('sha256').update(previousInventoryBytes).digest('hex'),
  };
  if (previousExecutableInventoryRef.sha256 !== previousPair.executableInventoryDigest) {
    throw invalid('previous executable inventory does not match the active pair');
  }
  const targetExecutableInventoryRef =
    manifest.platform === 'win32'
      ? {
          path: 'target-executable-inventory.scj1' as const,
          contentSchema: 'SAPILUME_EXECUTABLE_GENERATION_V1' as const,
          bytes: executable.inventoryBytes.length,
          sha256: createHash('sha256').update(executable.inventoryBytes).digest('hex'),
        }
      : null;
  const facts = PackageUpgradeFactsSchema.parse({
    schema: previousLauncher !== null ? 'PACKAGE_UPGRADE_FACTS_V5' : manifest.platform === 'win32' ? 'PACKAGE_UPGRADE_FACTS_V4' : 'PACKAGE_UPGRADE_FACTS_V3',
    operationId,
    packageIdentity: accepted.packageIdentity,
    trustIdentity: accepted.trustHighwater,
    previousPair,
    targetPair,
    previousExecutableInventoryRef,
    ...(targetExecutableInventoryRef === null ? {} : { targetExecutableInventoryRef, migrationSourceArtifact: null }),
    ...(previousLauncher === null
      ? {}
      : {
          previousLauncherRef: {
            path: 'previous-stable-launcher.cjs',
            contentSchema: 'STABLE_LAUNCHER_BYTES_V1',
            bytes: previousLauncher.length,
            sha256: launcher.digest,
          },
          targetLauncherDigest: targetLauncher!.sha256,
        }),
    migrationPlanDigest,
  });
  const operationArtifact = publishLifecycleOperationArtifact({
    operationId,
    kind: 'PACKAGE_UPGRADE',
    operationsRoot: input.operationsRoot,
    entries: [
      {
        path: 'facts.scj1',
        contentSchema: facts.schema,
        content: Buffer.from(canonicalJsonScj1(facts, invalid), 'utf8'),
      },
      {
        path: previousExecutableInventoryRef.path,
        contentSchema: previousExecutableInventoryRef.contentSchema,
        content: previousInventoryBytes,
      },
      ...(facts.schema === 'PACKAGE_UPGRADE_FACTS_V4'
        ? [
            {
              path: facts.targetExecutableInventoryRef.path,
              contentSchema: facts.targetExecutableInventoryRef.contentSchema,
              content: executable.inventoryBytes,
            },
          ]
        : []),
      ...(facts.schema === 'PACKAGE_UPGRADE_FACTS_V5' ? [{ ...facts.previousLauncherRef, content: previousLauncher! }] : []),
    ],
    platform: manifest.platform,
  });
  cas((value) =>
    updateOperation(
      value,
      operationId,
      (operation) => ({
        ...operation,
        phasePayload: { ...operation.phasePayload, phase: 'CANDIDATE_MIGRATING', operationArtifact },
      }),
      startedAtMs,
    ),
  );
  const candidateCommon = {
    stableRuntimeNodePath: input.stableRuntimeNodePath,
    isolatedTempRoot: input.isolatedTempRoot,
    operationId,
    pair: targetPair,
    packageDigest: verifiedPackage.packageDigest,
    migrationPlanDigest,
    candidateAttestationEntrypointRelative: manifest.candidateAttestationEntrypointRelative,
    candidateAttestationEntrypointDigest: executable.candidateAttestationEntrypointDigest,
  };
  const migrate = await runPackageCandidateAttestation({
    ...candidateCommon,
    phase: 'MIGRATE',
    challenge: randomBytes(32).toString('base64url'),
  });
  cas((value) =>
    updateOperation(
      value,
      operationId,
      (operation) => ({
        ...operation,
        phasePayload: {
          ...operation.phasePayload,
          candidateReceipts: { ...operation.phasePayload.candidateReceipts, migrate },
        },
      }),
      startedAtMs,
    ),
  );
  cas((value) => updateOperation(value, operationId, (operation) => withPhase(operation, 'CANDIDATE_ATTESTING'), startedAtMs));
  const attest = await runPackageCandidateAttestation({
    ...candidateCommon,
    phase: 'ATTEST',
    challenge: randomBytes(32).toString('base64url'),
  });
  cas((value) =>
    updateOperation(
      value,
      operationId,
      (operation) => ({
        ...operation,
        phasePayload: {
          ...operation.phasePayload,
          candidateReceipts: { ...operation.phasePayload.candidateReceipts, attest },
        },
      }),
      startedAtMs,
    ),
  );
  cas((value) => updateOperation(value, operationId, (operation) => withPhase(operation, 'QUARANTINE_READY'), startedAtMs));
  publishPackageLauncherView(input, current, facts, startedAtMs);
  return Object.freeze({
    operationId,
    previousPair,
    targetPair,
    packageIdentity: accepted.packageIdentity,
    trustIdentity: accepted.trustHighwater,
  });
}

function assertPendingPackage({ accepted }: AuthenticatedUpgradePackage, value: PackageOperation): void {
  if (
    digest(accepted.packageIdentity) !== digest(value.phasePayload.packageIdentity) ||
    digest(accepted.trustHighwater) !== digest(value.phasePayload.trustIdentity)
  )
    throw invalid('pending package operation differs from authenticated input');
}

function readAuthenticatedOperationFacts({ verifiedPackage }: AuthenticatedUpgradePackage, current: InstallationLifecyclePayloadV3, value: PackageOperation) {
  if (value.phasePayload.operationArtifact === null || value.phasePayload.targetPairRef === null) {
    throw invalid('resumable package operation has no immutable target facts');
  }
  const operationFacts = PackageUpgradeFactsSchema.parse(
    readLifecycleOperationFacts({
      descriptor: value.phasePayload.operationArtifact,
      operationId: value.operationId,
      kind: value.kind,
      operationsRoot: current.coordinatorPayload.roots.operationsRoot,
    }),
  );
  if (
    operationFacts.operationId !== value.operationId ||
    digest(operationFacts.previousPair) !== value.phasePayload.previousPairRef.pairSha256 ||
    digest(operationFacts.targetPair) !== value.phasePayload.targetPairRef.pairSha256 ||
    digest(operationFacts.packageIdentity) !== digest(value.phasePayload.packageIdentity) ||
    digest(operationFacts.trustIdentity) !== digest(value.phasePayload.trustIdentity) ||
    operationFacts.migrationPlanDigest !== digest(verifiedPackage.manifest.migrationPlan)
  ) {
    throw invalid('resumable package operation differs from authenticated input or artifact facts');
  }
  return operationFacts;
}

/** Resumes a rollback acknowledged by the previous Core with the original signed package. */
export async function resumeTrustedPackageUpgradeRollback(
  input: Pick<UpgradeInput, 'store' | 'baton' | 'packagePath' | 'exactPolicyBytes' | 'dataGenerationsRoot' | 'backupRoot' | 'nowMs'>,
): Promise<void> {
  if (!input.baton.isHeld()) throw invalid('rollback resume requires the lifecycle baton');
  const current = input.store.readV3();
  const value = current?.coordinatorPayload.currentOperation;
  if (
    current === null ||
    value?.kind !== 'PACKAGE_UPGRADE' ||
    current.launcherControl.installationState.mode !== 'ACTIVE' ||
    current.launcherControl.launcherView !== null ||
    current.launcherControl.operationControl?.status !== 'ROLLED_BACK' ||
    current.launcherControl.applicationBarrier.mode !== 'CLOSED' ||
    (current.launcherControl.installationState.activePair.platform === 'win32' && value.phasePayload.phase !== 'FINALIZING')
  ) {
    throw invalid('rollback resume requires the existing rollback FINALIZING operation');
  }
  const authenticated = authenticateUpgradePackage(input, current);
  assertPendingPackage(authenticated, value);
  if (current.launcherControl.installationState.activePair.platform === 'win32') {
    const operationFacts = readAuthenticatedOperationFacts(authenticated, current, value);
    if (operationFacts.schema === 'PACKAGE_UPGRADE_FACTS_V3') {
      const { manifest, entries } = authenticated.verifiedPackage;
      const targetInventory = developmentExecutableContract({ platform: manifest.platform, arch: manifest.arch, files: entries }).inventoryBytes;
      input.store.migratePackageUpgradeFactsV3ToV4(current.launcherControl.storeRevision, input.baton, {
        expectedArtifact: value.phasePayload.operationArtifact!,
        targetInventory,
      });
    }
  }
  await finalizePackageUpgradeRollback({
    storePath: input.store.path,
    generationsRoot: dirname(input.dataGenerationsRoot),
    backupRoot: input.backupRoot,
    baton: input.baton,
    operationId: value.operationId,
    nowMs: input.nowMs ?? Date.now(),
  });
}

function assertStoredCandidateReceipt(
  receipt: NonNullable<PackageOperation['phasePayload']['candidateReceipts']['migrate']>,
  phase: 'MIGRATE' | 'ATTEST',
  value: PackageOperation,
  factsValue: ReturnType<typeof readAuthenticatedOperationFacts>,
): void {
  const target = factsValue.targetPair;
  if (
    receipt.phase !== phase ||
    receipt.operationId !== value.operationId ||
    receipt.pairId !== target.pairId ||
    receipt.executableGenerationId !== target.executableGenerationId ||
    receipt.dataGenerationId !== target.dataGenerationId ||
    receipt.activePairBindingId !== target.activePairBindingId ||
    digest(receipt.executableRootIdentity) !== digest(target.executableRootIdentity) ||
    digest(receipt.dataDirIdentity) !== digest(target.dataDirIdentity) ||
    receipt.packageDigest !== value.phasePayload.packageIdentity.packageDigest ||
    receipt.buildIdentity !== target.buildIdentity ||
    receipt.migrationPlanDigest !== factsValue.migrationPlanDigest ||
    receipt.platform !== target.platform ||
    receipt.arch !== target.arch ||
    receipt.entrypointRelative !== target.entrypointRelative ||
    receipt.entrypointDigest !== target.entrypointDigest ||
    receipt.uiRootRelative !== target.uiRootRelative ||
    receipt.executableInventoryDigest !== target.executableInventoryDigest ||
    receipt.schemaFamily !== target.schemaFamily ||
    receipt.schemaVersion !== target.schemaVersion ||
    receipt.restoreEpoch !== target.restoreEpoch
  ) {
    throw invalid(`stored ${phase} receipt differs from immutable target facts`);
  }
}

async function resumePackageCandidateAfterMigrate(
  input: UpgradeInput,
  initial: InstallationLifecyclePayloadV3,
  initialOperation: PackageOperation,
  authenticated: AuthenticatedUpgradePackage,
): Promise<PreparedPackageUpgrade> {
  const factsValue = readAuthenticatedOperationFacts(authenticated, initial, initialOperation);
  const candidateEntry = authenticated.verifiedPackage.entries.find(
    ({ path }) => path === authenticated.verifiedPackage.manifest.candidateAttestationEntrypointRelative,
  );
  if (candidateEntry === undefined) throw invalid('authenticated candidate entry is absent');
  const nowMs = input.nowMs ?? Date.now();
  let current = initial;
  const cas = (update: (value: InstallationLifecyclePayloadV3) => InstallationLifecyclePayloadV3): void => {
    current = input.store.compareAndSwapV3(current.launcherControl.storeRevision, input.baton, update);
  };
  let value = initialOperation;
  if (value.phasePayload.phase === 'CANDIDATE_MIGRATING') {
    if (value.phasePayload.candidateReceipts.migrate === null) throw invalid('uncertain migration cannot be resumed');
    assertStoredCandidateReceipt(value.phasePayload.candidateReceipts.migrate, 'MIGRATE', value, factsValue);
    cas((live) => updateOperation(live, value.operationId, (operation) => withPhase(operation, 'CANDIDATE_ATTESTING'), nowMs));
    value = packageOperation(current, value.operationId);
  }
  if (value.phasePayload.phase === 'CANDIDATE_ATTESTING') {
    assertStoredCandidateReceipt(value.phasePayload.candidateReceipts.migrate!, 'MIGRATE', value, factsValue);
    if (value.phasePayload.candidateReceipts.attest === null) {
      const attest = await runPackageCandidateAttestation({
        stableRuntimeNodePath: input.stableRuntimeNodePath,
        isolatedTempRoot: input.isolatedTempRoot,
        operationId: value.operationId,
        pair: factsValue.targetPair,
        packageDigest: value.phasePayload.packageIdentity.packageDigest,
        migrationPlanDigest: factsValue.migrationPlanDigest,
        candidateAttestationEntrypointRelative: authenticated.verifiedPackage.manifest.candidateAttestationEntrypointRelative,
        candidateAttestationEntrypointDigest: candidateEntry.sha256,
        phase: 'ATTEST',
        challenge: randomBytes(32).toString('base64url'),
      });
      cas((live) =>
        updateOperation(
          live,
          value.operationId,
          (operation) => ({
            ...operation,
            phasePayload: {
              ...operation.phasePayload,
              candidateReceipts: { ...operation.phasePayload.candidateReceipts, attest },
            },
          }),
          nowMs,
        ),
      );
      value = packageOperation(current, value.operationId);
    }
    assertStoredCandidateReceipt(value.phasePayload.candidateReceipts.attest!, 'ATTEST', value, factsValue);
    cas((live) => updateOperation(live, value.operationId, (operation) => withPhase(operation, 'QUARANTINE_READY'), nowMs));
    value = packageOperation(current, value.operationId);
  }
  if (value.phasePayload.phase === 'QUARANTINE_READY') {
    current = publishPackageLauncherView(input, current, factsValue, nowMs);
    value = packageOperation(current, value.operationId);
  }
  if (
    value.phasePayload.phase !== 'ACTIVATING' ||
    current.launcherControl.launcherView?.activationPhase !== 'PREPARED' ||
    digest(current.launcherControl.launcherView.targetPair) !== digest(factsValue.targetPair) ||
    digest(current.launcherControl.launcherView.previousPair) !== digest(factsValue.previousPair)
  ) {
    throw invalid('resumed package operation did not reach the exact PREPARED view');
  }
  return Object.freeze({
    operationId: value.operationId,
    previousPair: factsValue.previousPair,
    targetPair: factsValue.targetPair,
    packageIdentity: value.phasePayload.packageIdentity,
    trustIdentity: value.phasePayload.trustIdentity,
  });
}

/** One recovery-aware entry: aborts only the exact pre-activation operation before attempting a fresh package transaction. */
export async function prepareTrustedPackageUpgrade(input: UpgradeInput): Promise<PreparedPackageUpgrade> {
  if (!input.baton.isHeld() || input.baton.dataDir !== realpathSync.native(dirname(input.store.path)))
    throw invalid('package upgrade requires the matching lifecycle baton');
  let boundary = input.store.read();
  if (boundary === null) throw invalid('lifecycle store is absent');
  if (
    boundary.storeVersion === 3 &&
    boundary.coordinatorPayload.currentOperation?.kind === 'PACKAGE_UPGRADE' &&
    (boundary.launcherControl.operationControl?.status !== 'RUNNING' || boundary.launcherControl.operationalHealth === 'REPAIR_REQUIRED')
  ) {
    throw invalid('failed package operation requires repair before recovery');
  }
  const authenticated = authenticateUpgradePackage(input, boundary);
  try {
    if (boundary.storeVersion === 3 && boundary.coordinatorPayload.currentOperation?.kind === 'PACKAGE_UPGRADE') {
      const existing = boundary.coordinatorPayload.currentOperation;
      assertPendingPackage(authenticated, existing);
      if (
        existing.phasePayload.phase === 'ACTIVATING' &&
        boundary.launcherControl.launcherView?.activationPhase === 'PREPARED' &&
        boundary.launcherControl.installationState.mode === 'ACTIVE'
      ) {
        const operationFacts = readAuthenticatedOperationFacts(authenticated, boundary, existing);
        const view = boundary.launcherControl.launcherView;
        if (
          digest(operationFacts.previousPair) !== digest(view.previousPair) ||
          digest(operationFacts.targetPair) !== digest(view.targetPair) ||
          boundary.launcherControl.operationControl?.status !== 'RUNNING'
        ) {
          throw invalid('prepared launcher view differs from immutable package facts');
        }
        return Object.freeze({
          operationId: existing.operationId,
          previousPair: operationFacts.previousPair,
          targetPair: operationFacts.targetPair,
          packageIdentity: existing.phasePayload.packageIdentity,
          trustIdentity: existing.phasePayload.trustIdentity,
        });
      }
      if (
        (existing.phasePayload.phase === 'CANDIDATE_MIGRATING' && existing.phasePayload.candidateReceipts.migrate !== null) ||
        existing.phasePayload.phase === 'CANDIDATE_ATTESTING' ||
        existing.phasePayload.phase === 'QUARANTINE_READY'
      ) {
        return await resumePackageCandidateAfterMigrate(input, boundary, existing, authenticated);
      }
      await abortPackageUpgradeBeforeActivation({
        storePath: input.store.path,
        generationsRoot: dirname(input.dataGenerationsRoot),
        backupRoot: input.backupRoot,
        baton: input.baton,
        nowMs: input.nowMs ?? Date.now(),
        summaryCode: 'PACKAGE_UPGRADE_RECOVERED_PRE_ACTIVATION_ABORT',
      });
      boundary = input.store.readV3();
      if (boundary === null) throw invalid('lifecycle store is absent after package recovery');
    }
    return await prepareTrustedPackageUpgradeOnce(input, boundary, authenticated);
  } catch (error) {
    if (pendingDatabaseChildren(error).length > 0 || (error instanceof Error && error.message.includes('TERMINATION_UNCONFIRMED'))) {
      try {
        markPackageUpgradeRepairRequired({
          storePath: input.store.path,
          baton: input.baton,
          nowMs: input.nowMs ?? Date.now(),
        });
      } catch (stateError) {
        throw new AggregateError([error, stateError], 'candidate termination and persisting repair-required state both failed');
      }
      throw error;
    }
    if (!(error instanceof PackageCandidateInvalid)) throw error;
    try {
      await abortPackageUpgradeBeforeActivation({
        storePath: input.store.path,
        generationsRoot: dirname(input.dataGenerationsRoot),
        backupRoot: input.backupRoot,
        baton: input.baton,
        nowMs: input.nowMs ?? Date.now(),
      });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'package upgrade and exact pre-activation rollback both failed');
    }
    throw error;
  }
}
