import { isAbsolute, win32 } from 'node:path';
import { z } from 'zod';
import { parseArtifactPathV1 } from './artifact-path-v1.js';
import { LIFECYCLE_EXTERNAL_EFFECT_KINDS as EXTERNAL_EFFECT_KINDS } from './installation-external-effect-kinds.js';
import { InstallContainerStateSchema, InstallOwnedPreparationSchema } from './installation-owned-preparation-contract.js';
import { INSTALLATION_PROVENANCES } from './installation-provenance.js';
import { LegacyDataPreparationSchema } from './legacy-data-preparation-contract.js';
import { isSupportedNodeVersion } from './node-runtime-policy.js';
import { ActivePackageIdentityV1Schema, PackageHighwaterV1Schema, TrustHighwaterV1Schema } from './package-trust-policy.js';
import { type PortableArchiveFileIdentityV1, parsePortableArchiveFileIdentity } from './portable-archive-file-identity.js';
import { RootIdentityV1Schema } from './root-identity-v1-schema.js';

export {
  INSTALLATION_LIFECYCLE_MAX_COORDINATOR_BYTES,
  INSTALLATION_LIFECYCLE_MAX_FILE_BYTES,
  INSTALLATION_LIFECYCLE_MAX_LAUNCHER_BYTES,
  INSTALLATION_LIFECYCLE_MAX_OPERATION_BYTES,
} from './installation-lifecycle-limits.js';

const utf8 = (maximumBytes: number) =>
  z
    .string()
    .min(1)
    .refine((value) => Buffer.byteLength(value, 'utf8') <= maximumBytes, `string exceeds ${maximumBytes} UTF-8 bytes`);
const boundedString = utf8(4096);
const canonicalAbsolutePath = utf8(8192).refine((value) => isAbsolute(value) || win32.isAbsolute(value), 'path is not absolute');
export const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const definitionDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const uuid = z.string().uuid();
const nonnegativeInteger = z.number().int().nonnegative().safe();

const ApplicationBarrierSchema = z
  .object({
    mode: z.enum(['OPEN', 'DRAINING', 'CLOSED']),
    revision: nonnegativeInteger,
    reason: boundedString,
    sinceMs: nonnegativeInteger,
  })
  .strict()
  .readonly();

const StableRuntimeSchema = z
  .object({
    root: canonicalAbsolutePath,
    entrypointRelative: boundedString,
    inventoryDigest: sha256,
    nodeVersion: z.string().refine(isSupportedNodeVersion),
    platform: z.enum(['darwin', 'win32']),
    arch: z.enum(['x64', 'arm64']),
  })
  .strict()
  .readonly();

const StableLauncherSchema = z
  .object({
    path: canonicalAbsolutePath,
    digest: sha256,
    contractVersion: z.literal(1),
  })
  .strict()
  .readonly();

export const ActivePairSchema = z
  .object({
    pairId: uuid,
    executableGenerationId: uuid,
    dataGenerationId: uuid,
    activePairBindingId: boundedString,
    executableRoot: canonicalAbsolutePath,
    executableRootIdentity: RootIdentityV1Schema,
    dataDir: canonicalAbsolutePath,
    dataDirIdentity: RootIdentityV1Schema,
    entrypointRelative: boundedString,
    entrypointDigest: sha256,
    uiRootRelative: boundedString,
    executableInventoryDigest: sha256,
    buildIdentity: boundedString,
    provenance: z.enum(INSTALLATION_PROVENANCES),
    platform: z.enum(['darwin', 'win32']),
    arch: z.enum(['x64', 'arm64']),
    schemaFamily: boundedString,
    schemaVersion: nonnegativeInteger,
    restoreEpoch: nonnegativeInteger,
  })
  .strict()
  .readonly();

const RetainedDataGenerationSchema = z
  .object({
    dataGenerationId: uuid,
    activePairBindingId: boundedString,
    dataDir: canonicalAbsolutePath,
    dataDirIdentity: RootIdentityV1Schema,
    lastBuildIdentity: boundedString,
    provenance: z.enum(INSTALLATION_PROVENANCES),
    platform: z.enum(['darwin', 'win32']),
    arch: z.enum(['x64', 'arm64']),
    schemaFamily: boundedString,
    schemaVersion: nonnegativeInteger,
    restoreEpoch: nonnegativeInteger,
  })
  .strict()
  .readonly();

export const InstallationStateSchema = z
  .discriminatedUnion('mode', [
    z.object({ mode: z.literal('LIFECYCLE_PREPARING'), activePair: z.null(), retainedDataGeneration: z.null() }).strict(),
    z.object({ mode: z.literal('ACTIVE'), activePair: ActivePairSchema, retainedDataGeneration: z.null() }).strict(),
    z
      .object({
        mode: z.literal('UNINSTALLED_DATA_RETAINED'),
        activePair: z.null(),
        retainedDataGeneration: RetainedDataGenerationSchema,
      })
      .strict(),
    z.object({ mode: z.literal('UNINSTALLED_DATA_DELETED'), activePair: z.null(), retainedDataGeneration: z.null() }).strict(),
  ])
  .readonly();

const LaunchAttemptSchema = z
  .object({
    attemptId: uuid,
    pairId: uuid,
    phase: z.enum(['TARGET', 'ROLLBACK_PREVIOUS']),
    state: z.literal('INTENT'),
    startedAtMs: nonnegativeInteger,
  })
  .strict()
  .readonly();

const LauncherViewSchema = z
  .object({
    targetPair: ActivePairSchema,
    previousPair: ActivePairSchema.nullable(),
    activationPhase: z.enum(['PREPARED', 'ACTIVATING', 'RESTART_VERIFYING', 'ROLLING_BACK']),
    operationId: uuid,
    baseActivePairRevision: nonnegativeInteger,
    launchAttempt: LaunchAttemptSchema.nullable(),
  })
  .strict()
  .readonly();

const OperationControlSchema = z
  .object({
    operationId: uuid,
    kindToken: z.string().regex(/^[\x21-\x7e]{1,64}$/u),
    status: z.enum(['RUNNING', 'ROLLED_BACK', 'FAILED']),
    updatedAtMs: nonnegativeInteger,
  })
  .strict()
  .readonly();

export const StableLauncherControlV1Schema = z
  .object({
    schema: z.literal('STABLE_LAUNCHER_STORE_PROJECTION_V1'),
    storeRevision: nonnegativeInteger,
    installationId: uuid,
    operationalHealth: z.enum(['HEALTHY', 'REPAIR_REQUIRED']),
    applicationBarrier: ApplicationBarrierSchema,
    activePairRevision: nonnegativeInteger,
    controlCenterPort: z.number().int().min(1).max(65535),
    stableRuntime: StableRuntimeSchema,
    stableLauncher: StableLauncherSchema,
    installationState: InstallationStateSchema,
    launcherView: LauncherViewSchema.nullable(),
    operationControl: OperationControlSchema.nullable(),
  })
  .strict()
  .readonly();

const RootsSchema = z
  .object({
    installationRoot: canonicalAbsolutePath,
    controlRoot: canonicalAbsolutePath,
    managedOutputRoot: canonicalAbsolutePath,
    generationsRoot: canonicalAbsolutePath,
    operationsRoot: canonicalAbsolutePath,
  })
  .strict()
  .readonly();

const ServiceRefSchema = z
  .object({
    serviceKind: z.enum(['macos-launch-agent', 'windows-task']),
    serviceId: boundedString,
    definitionPath: canonicalAbsolutePath,
    definitionDigest: sha256,
  })
  .strict()
  .readonly();

export const CredentialRefSchema = z
  .object({ service: utf8(512), account: utf8(512) })
  .strict()
  .readonly();

export const ExternalAssetsSchema = z
  .object({
    root: canonicalAbsolutePath,
    rootIdentity: RootIdentityV1Schema,
    inventoryPath: canonicalAbsolutePath,
    inventoryBytes: nonnegativeInteger,
    inventoryDigest: sha256,
  })
  .strict()
  .readonly();

export const ExternalEffectSchema = z
  .object({
    kind: z.enum(EXTERNAL_EFFECT_KINDS),
    objectRef: boundedString,
    definitionDigest,
  })
  .strict()
  .readonly();

export const PairRefSchema = z.object({ pairId: uuid, pairSha256: sha256 }).strict().readonly();
const InstallationStateRefSchema = z.object({ storeRevision: nonnegativeInteger, stateSha256: sha256 }).strict().readonly();
export const OperationArtifactSchema = z
  .object({
    root: canonicalAbsolutePath,
    rootIdentity: RootIdentityV1Schema,
    manifestPath: canonicalAbsolutePath,
    manifestBytes: nonnegativeInteger.max(1024 * 1024 * 1024),
    manifestSha256: sha256,
  })
  .strict()
  .readonly();

export const LifecycleArtifactEntryRefV1Schema = z
  .object({
    path: boundedString,
    contentSchema: boundedString,
    bytes: nonnegativeInteger.max(512 * 1024 ** 2),
    sha256,
  })
  .strict()
  .readonly();

export const ActivationReceiptSchema = z
  .object({
    schema: z.literal('LIFECYCLE_ACTIVATION_RECEIPT_V1'),
    operationId: uuid,
    pairRef: PairRefSchema,
    activePairBindingId: boundedString,
    serviceDefinitionDigest: sha256,
    buildIdentity: boundedString,
    schemaFamily: boundedString,
    schemaVersion: nonnegativeInteger,
    restoreEpoch: nonnegativeInteger,
    health: z.literal('PASSED'),
    ui: z.literal('PASSED'),
    observedAtMs: nonnegativeInteger,
  })
  .strict()
  .readonly();
export type ActivationReceipt = z.infer<typeof ActivationReceiptSchema>;

const ArtifactDeletionProgressSchema = z
  .object({
    schema: z.literal('LIFECYCLE_ARTIFACT_DELETION_PROGRESS_V1'),
    items: z
      .array(
        z
          .object({
            objectRef: canonicalAbsolutePath,
            inventorySha256: sha256,
            nextOrdinal: nonnegativeInteger,
          })
          .strict()
          .readonly(),
      )
      .max(16)
      .refine(
        (items) => strictAscending(items, (left, right) => compareUtf8(left.objectRef, right.objectRef)),
        'artifact deletion progress is not strictly sorted and unique',
      ),
  })
  .strict()
  .readonly();

const BaselinePhaseSchema = z
  .object({
    schema: z.literal('BASELINE_ADOPT_PHASE_V1'),
    phase: z.enum([
      'PREPARING',
      'STORE_PREPARED',
      'DB_BOUND',
      'SERVICE_SWITCH_INTENT',
      'SERVICE_SWITCHED',
      'RESTART_VERIFYING',
      'TARGET_ATTESTED',
      'LEGACY_RETIRING',
      'FINALIZING',
    ]),
    baseStoreRevision: nonnegativeInteger,
    operationArtifact: OperationArtifactSchema.nullable(),
    targetPairRef: PairRefSchema.nullable(),
    activationReceipt: ActivationReceiptSchema.nullable(),
  })
  .strict()
  .readonly();

const InstallPhaseSchema = z
  .object({
    schema: z.literal('INSTALL_PHASE_V1'),
    phase: z.enum(['PREPARING', 'MATERIALIZED', 'QUARANTINE_READY', 'RESTART_VERIFYING', 'FINALIZING']),
    installMode: z.enum(['FRESH', 'RETAINED_REINSTALL', 'FRESH_REINSTALL']),
    baseStoreRevision: nonnegativeInteger,
    operationArtifact: OperationArtifactSchema.nullable(),
    sourceStateRef: InstallationStateRefSchema.nullable(),
    targetPairRef: PairRefSchema.nullable(),
    serviceDefinitionDigest: sha256.nullable(),
    activationReceipt: ActivationReceiptSchema.nullable(),
    artifactDeletionProgress: ArtifactDeletionProgressSchema.optional(),
    ownedPreparation: InstallOwnedPreparationSchema.optional(),
    rollbackOperationsParent: InstallContainerStateSchema.nullable().optional(),
    plannedIdentities: z
      .object({
        pairId: uuid,
        executableGenerationId: uuid,
        dataGenerationId: uuid,
        activePairBindingId: boundedString,
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly();

const RepairPhaseSchema = z
  .object({
    schema: z.literal('REPAIR_PHASE_V1'),
    phase: z.enum(['PREPARING', 'DIAGNOSED', 'APPLYING', 'VERIFYING', 'FINALIZING']),
    baseStoreRevision: nonnegativeInteger,
    operationArtifact: OperationArtifactSchema.nullable(),
    repairScope: z
      .array(z.enum(['SERVICE', 'EXTERNAL_EFFECTS', 'CREDENTIAL_REFS']))
      .min(1)
      .max(3),
    expectedPairRef: PairRefSchema,
  })
  .strict()
  .readonly();

const UninstallPhaseSchema = z
  .object({
    schema: z.literal('UNINSTALL_PHASE_V1'),
    phase: z.enum(['PREPARING', 'DELETE_AUTHORIZED', 'DB_REVOKED', 'EFFECTS_CLEANED', 'SERVICE_REMOVED', 'DATA_RETAINED', 'DATA_DELETED', 'FINALIZING']),
    uninstallMode: z.enum(['RETAIN_DATA', 'DELETE_DATA']),
    baseStoreRevision: nonnegativeInteger,
    operationArtifact: OperationArtifactSchema.nullable(),
    sourceStateRef: InstallationStateRefSchema,
    retainedSnapshotRef: InstallationStateRefSchema.nullable(),
    deletionAuthorizationDigest: sha256.nullable(),
    artifactDeletionProgress: ArtifactDeletionProgressSchema.optional(),
  })
  .strict()
  .readonly();

const CurrentOperationV1Options = [
  z.object({ operationId: uuid, kind: z.literal('BASELINE_ADOPT'), phasePayload: BaselinePhaseSchema }).strict(),
  z.object({ operationId: uuid, kind: z.literal('INSTALL'), phasePayload: InstallPhaseSchema }).strict(),
  z.object({ operationId: uuid, kind: z.literal('REPAIR'), phasePayload: RepairPhaseSchema }).strict(),
  z.object({ operationId: uuid, kind: z.literal('UNINSTALL'), phasePayload: UninstallPhaseSchema }).strict(),
] as const;
const CurrentOperationV1Schema = z.discriminatedUnion('kind', CurrentOperationV1Options).readonly();
const [BaselineOperationV1Schema, ...OtherCurrentOperationSchemas] = CurrentOperationV1Options;
const CurrentOperationOptions = [
  BaselineOperationV1Schema.extend({
    phasePayload: BaselinePhaseSchema.unwrap()
      .extend({
        dataStaging: LegacyDataPreparationSchema.nullable().optional(),
      })
      .strict()
      .readonly(),
  }).strict(),
  ...OtherCurrentOperationSchemas,
] as const;

const PortableArchiveFileIdentitySchema = z
  .custom<PortableArchiveFileIdentityV1>((value) => {
    try {
      parsePortableArchiveFileIdentity(value);
      return true;
    } catch {
      return false;
    }
  }, 'portable archive file identity is invalid')
  .readonly();

export const PortableStagingValidationReceiptSchema = z
  .object({
    schema: z.literal('PORTABLE_STAGING_VALIDATION_RECEIPT_V1'),
    dataGenerationId: uuid,
    dataRootIdentity: RootIdentityV1Schema,
    databaseRelative: z.literal('sapilume.db'),
    databaseBytes: nonnegativeInteger,
    databaseSha256: sha256,
    activePairBindingId: boundedString,
    schemaFamily: boundedString,
    schemaVersion: nonnegativeInteger,
    restoreEpoch: nonnegativeInteger,
    checks: z
      .object({
        quickCheck: z.literal('PASSED'),
        foreignKeyCheck: z.literal('PASSED'),
        ownerReferentialCheck: z.literal('PASSED'),
        portableRoundTripCheck: z.literal('PASSED'),
        dbBindingCheck: z.literal('PASSED'),
      })
      .strict()
      .readonly(),
    validatedAtMs: nonnegativeInteger,
  })
  .strict()
  .readonly();

export const PortableRestoreFactsV2Schema = z
  .object({
    schema: z.literal('PORTABLE_RESTORE_FACTS_V2'),
    operationId: uuid,
    archiveFileIdentity: PortableArchiveFileIdentitySchema,
    emptyTargetDigest: sha256,
    handoffDigest: sha256,
    previousPair: ActivePairSchema,
    targetPair: ActivePairSchema,
    stagingValidationReceipt: PortableStagingValidationReceiptSchema,
  })
  .strict()
  .readonly();

const PortableRestorePhaseV2Schema = z
  .object({
    schema: z.literal('PORTABLE_RESTORE_ACTIVATION_PHASE_V2'),
    phase: z.enum(['PREPARED', 'ACTIVATING', 'RESTART_VERIFYING', 'FINALIZING']),
    baseStoreRevision: nonnegativeInteger,
    operationArtifact: OperationArtifactSchema,
    previousPairRef: PairRefSchema,
    targetPairRef: PairRefSchema,
    handoffDigest: sha256,
    activationReceipt: ActivationReceiptSchema.nullable(),
  })
  .strict()
  .readonly();

export const CurrentOperationV2Schema = z
  .discriminatedUnion('kind', [
    ...CurrentOperationOptions,
    z
      .object({
        operationId: uuid,
        kind: z.literal('PORTABLE_RESTORE_ACTIVATION'),
        phasePayload: PortableRestorePhaseV2Schema,
      })
      .strict(),
  ])
  .readonly();

export const Sapbk02RollbackReceiptV1Schema = z
  .object({
    schema: z.literal('SAPBK02_ROLLBACK_RECEIPT_V1'),
    backupRelative: boundedString,
    backupBytes: nonnegativeInteger,
    backupSha256: sha256,
    manifestSha256: sha256,
    sourcePairRef: PairRefSchema,
    schemaFamily: boundedString,
    schemaVersion: nonnegativeInteger,
    createdAtMs: nonnegativeInteger,
    verifiedAtMs: nonnegativeInteger,
  })
  .strict()
  .readonly()
  .superRefine((receipt, context) => {
    if (receipt.verifiedAtMs < receipt.createdAtMs) context.addIssue({ code: 'custom', message: 'rollback receipt predates backup' });
    try {
      if (parseArtifactPathV1(receipt.backupRelative, (detail) => new Error(detail)).components.length !== 1) {
        context.addIssue({ code: 'custom', message: 'rollback backup path is not one managed leaf' });
      }
    } catch {
      context.addIssue({ code: 'custom', message: 'rollback backup path is invalid' });
    }
  });

const CandidateMigrationReceiptV1Schema = z
  .object({
    fromSchema: nonnegativeInteger,
    toSchema: nonnegativeInteger,
    appliedMigrationDigest: sha256,
  })
  .strict()
  .readonly();

const CandidateUiSmokeV1Schema = z
  .object({
    indexSha256: sha256,
    health: z.literal('PASSED'),
    ui: z.literal('PASSED'),
  })
  .strict()
  .readonly();

export const CandidateAttestationV1Schema = z
  .object({
    schema: z.literal('CANDIDATE_ATTESTATION_V1'),
    challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
    phase: z.enum(['MIGRATE', 'ATTEST']),
    operationId: uuid,
    pairId: uuid,
    executableGenerationId: uuid,
    dataGenerationId: uuid,
    activePairBindingId: boundedString,
    executableRootIdentity: RootIdentityV1Schema,
    dataDirIdentity: RootIdentityV1Schema,
    packageDigest: sha256,
    buildIdentity: boundedString,
    migrationPlanDigest: sha256,
    platform: z.enum(['darwin', 'win32']),
    arch: z.enum(['x64', 'arm64']),
    entrypointRelative: boundedString,
    entrypointDigest: sha256,
    candidateAttestationEntrypointRelative: boundedString,
    candidateAttestationEntrypointDigest: sha256,
    uiRootRelative: boundedString,
    executableInventoryDigest: sha256,
    stableLauncherContractVersion: z.literal(1),
    schemaFamily: boundedString,
    schemaVersion: nonnegativeInteger,
    restoreEpoch: nonnegativeInteger,
    migration: CandidateMigrationReceiptV1Schema.nullable(),
    uiSmoke: CandidateUiSmokeV1Schema.nullable(),
  })
  .strict()
  .readonly()
  .superRefine((receipt, context) => {
    if ((receipt.phase === 'MIGRATE') !== (receipt.migration !== null) || (receipt.phase === 'ATTEST') !== (receipt.uiSmoke !== null)) {
      context.addIssue({ code: 'custom', message: 'candidate receipt phase payload is inconsistent' });
    }
  });

const PackageUpgradeFactsV3Fields = z
  .object({
    schema: z.literal('PACKAGE_UPGRADE_FACTS_V3'),
    operationId: uuid,
    packageIdentity: ActivePackageIdentityV1Schema,
    trustIdentity: TrustHighwaterV1Schema,
    previousPair: ActivePairSchema,
    targetPair: ActivePairSchema,
    previousExecutableInventoryRef: LifecycleArtifactEntryRefV1Schema,
    migrationPlanDigest: sha256,
  })
  .strict();

function validatePackageUpgradeFactIdentities(facts: Omit<z.infer<typeof PackageUpgradeFactsV3Fields>, 'schema'>, context: z.RefinementCtx): void {
  if (
    facts.previousPair.pairId === facts.targetPair.pairId ||
    facts.packageIdentity.buildIdentity !== facts.targetPair.buildIdentity ||
    facts.packageIdentity.platform !== facts.targetPair.platform ||
    facts.packageIdentity.arch !== facts.targetPair.arch ||
    facts.trustIdentity.policyId !== facts.packageIdentity.policyId ||
    facts.trustIdentity.policyEpoch !== facts.packageIdentity.policyEpoch ||
    facts.trustIdentity.policyFingerprint !== facts.packageIdentity.policyFingerprint ||
    facts.previousExecutableInventoryRef.path !== 'executable-inventory.scj1' ||
    facts.previousExecutableInventoryRef.contentSchema !== 'SAPILUME_EXECUTABLE_GENERATION_V1'
  ) {
    context.addIssue({ code: 'custom', message: 'package upgrade facts identities disagree' });
  }
}

export const PackageUpgradeFactsV3Schema = PackageUpgradeFactsV3Fields.readonly().superRefine(validatePackageUpgradeFactIdentities);

export const PackageUpgradeFactsV4Schema = PackageUpgradeFactsV3Fields.extend({
  schema: z.literal('PACKAGE_UPGRADE_FACTS_V4'),
  targetExecutableInventoryRef: LifecycleArtifactEntryRefV1Schema,
  migrationSourceArtifact: OperationArtifactSchema.nullable(),
})
  .readonly()
  .superRefine((facts, context) => {
    validatePackageUpgradeFactIdentities(facts, context);
    if (
      facts.targetPair.platform !== 'win32' ||
      (facts.migrationSourceArtifact !== null && facts.migrationSourceArtifact.rootIdentity.platform !== 'win32') ||
      facts.targetExecutableInventoryRef.path !== 'target-executable-inventory.scj1' ||
      facts.targetExecutableInventoryRef.contentSchema !== 'SAPILUME_EXECUTABLE_GENERATION_V1' ||
      facts.targetExecutableInventoryRef.sha256 !== facts.targetPair.executableInventoryDigest ||
      facts.previousExecutableInventoryRef.sha256 !== facts.previousPair.executableInventoryDigest
    )
      context.addIssue({ code: 'custom', message: 'Windows package upgrade inventories are not bound to both pairs' });
  });

const PackageUpgradeFactsV5Schema = PackageUpgradeFactsV3Fields.extend({
  schema: z.literal('PACKAGE_UPGRADE_FACTS_V5'),
  previousLauncherRef: LifecycleArtifactEntryRefV1Schema,
  targetLauncherDigest: sha256,
})
  .readonly()
  .superRefine((facts, context) => {
    validatePackageUpgradeFactIdentities(facts, context);
    if (
      facts.targetPair.platform !== 'darwin' ||
      facts.previousLauncherRef.path !== 'previous-stable-launcher.cjs' ||
      facts.previousLauncherRef.contentSchema !== 'STABLE_LAUNCHER_BYTES_V1' ||
      facts.previousLauncherRef.bytes > 192 * 1024 ||
      facts.previousLauncherRef.sha256 === facts.targetLauncherDigest
    ) {
      context.addIssue({ code: 'custom', message: 'macOS package launcher transition is not bound to exact launcher bytes' });
    }
  });

export const PackageUpgradeFactsSchema = z.union([PackageUpgradeFactsV3Schema, PackageUpgradeFactsV4Schema, PackageUpgradeFactsV5Schema]);

const PackageUpgradePhaseV3Schema = z
  .object({
    schema: z.literal('PACKAGE_UPGRADE_PHASE_V3'),
    phase: z.enum([
      'PREFLIGHT',
      'PACKAGE_VERIFYING',
      'BARRIER_DRAINING',
      'BACKUP_VERIFYING',
      'CANDIDATE_MATERIALIZING',
      'CANDIDATE_MIGRATING',
      'CANDIDATE_ATTESTING',
      'QUARANTINE_READY',
      'ACTIVATING',
      'RESTART_VERIFYING',
      'FINALIZING',
    ]),
    baseStoreRevision: nonnegativeInteger,
    operationArtifact: OperationArtifactSchema.nullable(),
    previousPairRef: PairRefSchema,
    targetPairRef: PairRefSchema.nullable(),
    packageIdentity: ActivePackageIdentityV1Schema,
    trustIdentity: TrustHighwaterV1Schema,
    backupReceipt: Sapbk02RollbackReceiptV1Schema.nullable(),
    candidateReceipts: z
      .object({
        migrate: CandidateAttestationV1Schema.nullable(),
        attest: CandidateAttestationV1Schema.nullable(),
      })
      .strict()
      .readonly(),
    activationReceipt: ActivationReceiptSchema.nullable(),
  })
  .strict()
  .readonly();

export const CurrentOperationV3Schema = z
  .discriminatedUnion('kind', [
    ...CurrentOperationOptions,
    z
      .object({
        operationId: uuid,
        kind: z.literal('PORTABLE_RESTORE_ACTIVATION'),
        phasePayload: PortableRestorePhaseV2Schema,
      })
      .strict(),
    z
      .object({
        operationId: uuid,
        kind: z.literal('PACKAGE_UPGRADE'),
        phasePayload: PackageUpgradePhaseV3Schema,
      })
      .strict(),
  ])
  .readonly();

const TerminalReceiptBaseSchema = z
  .object({
    schema: z.literal('LIFECYCLE_TERMINAL_RECEIPT_V1'),
    operationId: uuid,
    kind: z.enum(['BASELINE_ADOPT', 'INSTALL', 'REPAIR', 'UNINSTALL']),
    outcome: z.enum(['COMPLETED', 'ROLLED_BACK', 'FAILED']),
    completedAtMs: nonnegativeInteger,
    finalStoreRevision: nonnegativeInteger,
    summaryCode: z.string().regex(/^[\x21-\x7e]{1,128}$/u),
  })
  .strict();
const TerminalReceiptSchema = TerminalReceiptBaseSchema.readonly();

const TerminalReceiptV2Schema = TerminalReceiptBaseSchema.extend({
  kind: z.enum(['BASELINE_ADOPT', 'INSTALL', 'REPAIR', 'UNINSTALL', 'PORTABLE_RESTORE_ACTIVATION']),
})
  .strict()
  .readonly();

const TerminalReceiptV3Schema = TerminalReceiptBaseSchema.extend({
  kind: z.enum(['BASELINE_ADOPT', 'INSTALL', 'REPAIR', 'UNINSTALL', 'PORTABLE_RESTORE_ACTIVATION', 'PACKAGE_UPGRADE']),
})
  .strict()
  .readonly();

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

export function strictAscending<T>(items: readonly T[], compare: (left: T, right: T) => number): boolean {
  return items.every((item, index) => index === 0 || compare(items[index - 1]!, item) < 0);
}

const InstallationLifecycleCoordinatorV1BaseSchema = z
  .object({
    schema: z.literal('INSTALLATION_LIFECYCLE_COORDINATOR_V1'),
    createdAtMs: nonnegativeInteger,
    roots: RootsSchema,
    serviceRef: ServiceRefSchema.nullable(),
    credentialRefs: z
      .array(CredentialRefSchema)
      .max(64)
      .refine(
        (items) => strictAscending(items, (left, right) => compareUtf8(left.service, right.service) || compareUtf8(left.account, right.account)),
        'credential refs are not strictly sorted and unique',
      ),
    externalAssets: ExternalAssetsSchema.nullable(),
    externalEffects: z
      .array(ExternalEffectSchema)
      .max(EXTERNAL_EFFECT_KINDS.length)
      .refine(
        (items) => strictAscending(items, (left, right) => EXTERNAL_EFFECT_KINDS.indexOf(left.kind) - EXTERNAL_EFFECT_KINDS.indexOf(right.kind)),
        'external effects are not in canonical ordinal order',
      ),
    currentOperation: CurrentOperationV1Schema.nullable(),
    terminalReceipts: z
      .array(TerminalReceiptSchema)
      .max(32)
      .refine(
        (items) => strictAscending(items, (left, right) => left.completedAtMs - right.completedAtMs || compareUtf8(left.operationId, right.operationId)),
        'terminal receipts are not strictly sorted and unique',
      ),
  })
  .strict();
export const InstallationLifecycleCoordinatorV1Schema = InstallationLifecycleCoordinatorV1BaseSchema.readonly();

export const InstallationLifecycleCoordinatorV2Schema = InstallationLifecycleCoordinatorV1BaseSchema.extend({
  schema: z.literal('INSTALLATION_LIFECYCLE_COORDINATOR_V2'),
  currentOperation: CurrentOperationV2Schema.nullable(),
  terminalReceipts: z
    .array(TerminalReceiptV2Schema)
    .max(32)
    .refine(
      (items) => strictAscending(items, (left, right) => left.completedAtMs - right.completedAtMs || compareUtf8(left.operationId, right.operationId)),
      'terminal receipts are not strictly sorted and unique',
    ),
})
  .strict()
  .readonly();

export const InstallationLifecycleCoordinatorV3Schema = InstallationLifecycleCoordinatorV1BaseSchema.extend({
  schema: z.literal('INSTALLATION_LIFECYCLE_COORDINATOR_V3'),
  activePackageIdentity: ActivePackageIdentityV1Schema.nullable(),
  packageHighwaters: z
    .array(PackageHighwaterV1Schema)
    .max(16)
    .refine(
      (items) => strictAscending(items, (left, right) => compareUtf8(left.channel, right.channel)),
      'package highwaters are not strictly sorted and unique',
    ),
  trustHighwater: TrustHighwaterV1Schema.nullable(),
  currentOperation: CurrentOperationV3Schema.nullable(),
  terminalReceipts: z
    .array(TerminalReceiptV3Schema)
    .max(32)
    .refine(
      (items) => strictAscending(items, (left, right) => left.completedAtMs - right.completedAtMs || compareUtf8(left.operationId, right.operationId)),
      'terminal receipts are not strictly sorted and unique',
    ),
})
  .strict()
  .readonly();

export const InstallationLifecyclePayloadV1BaseSchema = z
  .object({
    schema: z.literal('INSTALLATION_LIFECYCLE_STORE'),
    storeVersion: z.literal(1),
    launcherControl: StableLauncherControlV1Schema,
    coordinatorPayload: InstallationLifecycleCoordinatorV1Schema,
  })
  .strict()
  .readonly();

export const InstallationLifecyclePayloadV2BaseSchema = z
  .object({
    schema: z.literal('INSTALLATION_LIFECYCLE_STORE'),
    storeVersion: z.literal(2),
    launcherControl: StableLauncherControlV1Schema,
    coordinatorPayload: InstallationLifecycleCoordinatorV2Schema,
  })
  .strict()
  .readonly();

export const InstallationLifecyclePayloadV3BaseSchema = z
  .object({
    schema: z.literal('INSTALLATION_LIFECYCLE_STORE'),
    storeVersion: z.literal(3),
    launcherControl: StableLauncherControlV1Schema,
    coordinatorPayload: InstallationLifecycleCoordinatorV3Schema,
  })
  .strict()
  .readonly();
