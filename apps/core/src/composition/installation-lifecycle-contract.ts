import { isAbsolute, win32 } from 'node:path';
import { z } from 'zod';
import {
  ActivePackageIdentityV1Schema,
  PackageHighwaterV1Schema,
  TrustHighwaterV1Schema,
} from './package-trust-policy.js';
import {
  parsePortableArchiveFileIdentity,
  type PortableArchiveFileIdentityV1,
} from './portable-archive-file-identity.js';
import { parseArtifactPathV1 } from './artifact-path-v1.js';
export {
  INSTALLATION_LIFECYCLE_MAX_COORDINATOR_BYTES,
  INSTALLATION_LIFECYCLE_MAX_FILE_BYTES,
  INSTALLATION_LIFECYCLE_MAX_LAUNCHER_BYTES,
  INSTALLATION_LIFECYCLE_MAX_OPERATION_BYTES,
} from './installation-lifecycle-limits.js';

const utf8 = (maximumBytes: number) => z.string().min(1).refine(
  (value) => Buffer.byteLength(value, 'utf8') <= maximumBytes,
  `string exceeds ${maximumBytes} UTF-8 bytes`,
);
const boundedString = utf8(4096);
const canonicalAbsolutePath = utf8(8192).refine(
  (value) => isAbsolute(value) || win32.isAbsolute(value),
  'path is not absolute',
);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const definitionDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const uuid = z.string().uuid();
const unsignedDecimal = z.string().regex(/^[1-9][0-9]*$/u);
const nonnegativeInteger = z.number().int().nonnegative().safe();

export const RootIdentityV1Schema = z.object({
  schema: z.literal('ROOT_IDENTITY_V1'),
  platform: z.enum(['darwin', 'win32']),
  canonicalPathSha256: sha256,
  deviceIdDecimal: unsignedDecimal,
  inodeDecimal: unsignedDecimal,
}).strict().readonly();

const ApplicationBarrierSchema = z.object({
  mode: z.enum(['OPEN', 'DRAINING', 'CLOSED']),
  revision: nonnegativeInteger,
  reason: boundedString,
  sinceMs: nonnegativeInteger,
}).strict().readonly();

const StableRuntimeSchema = z.object({
  root: canonicalAbsolutePath,
  entrypointRelative: boundedString,
  inventoryDigest: sha256,
  nodeVersion: z.string().regex(/^24\.[0-9]+\.[0-9]+$/u),
  platform: z.enum(['darwin', 'win32']),
  arch: z.enum(['x64', 'arm64']),
}).strict().readonly();

const StableLauncherSchema = z.object({
  path: canonicalAbsolutePath,
  digest: sha256,
  contractVersion: z.literal(1),
}).strict().readonly();

export const ActivePairSchema = z.object({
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
  provenance: z.enum(['DEVELOPMENT_LOCAL', 'TEST_SIGNED_ISOLATED']),
  platform: z.enum(['darwin', 'win32']),
  arch: z.enum(['x64', 'arm64']),
  schemaFamily: boundedString,
  schemaVersion: nonnegativeInteger,
  restoreEpoch: nonnegativeInteger,
}).strict().readonly();

const RetainedDataGenerationSchema = z.object({
  dataGenerationId: uuid,
  activePairBindingId: boundedString,
  dataDir: canonicalAbsolutePath,
  dataDirIdentity: RootIdentityV1Schema,
  lastBuildIdentity: boundedString,
  provenance: z.enum(['DEVELOPMENT_LOCAL', 'TEST_SIGNED_ISOLATED']),
  platform: z.enum(['darwin', 'win32']),
  arch: z.enum(['x64', 'arm64']),
  schemaFamily: boundedString,
  schemaVersion: nonnegativeInteger,
  restoreEpoch: nonnegativeInteger,
}).strict().readonly();

export const InstallationStateSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('LIFECYCLE_PREPARING'), activePair: z.null(), retainedDataGeneration: z.null() }).strict(),
  z.object({ mode: z.literal('ACTIVE'), activePair: ActivePairSchema, retainedDataGeneration: z.null() }).strict(),
  z.object({ mode: z.literal('UNINSTALLED_DATA_RETAINED'), activePair: z.null(), retainedDataGeneration: RetainedDataGenerationSchema }).strict(),
  z.object({ mode: z.literal('UNINSTALLED_DATA_DELETED'), activePair: z.null(), retainedDataGeneration: z.null() }).strict(),
]).readonly();

const LaunchAttemptSchema = z.object({
  attemptId: uuid,
  pairId: uuid,
  phase: z.enum(['TARGET', 'ROLLBACK_PREVIOUS']),
  state: z.literal('INTENT'),
  startedAtMs: nonnegativeInteger,
}).strict().readonly();

const LauncherViewSchema = z.object({
  targetPair: ActivePairSchema,
  previousPair: ActivePairSchema.nullable(),
  activationPhase: z.enum(['PREPARED', 'ACTIVATING', 'RESTART_VERIFYING', 'ROLLING_BACK']),
  operationId: uuid,
  baseActivePairRevision: nonnegativeInteger,
  launchAttempt: LaunchAttemptSchema.nullable(),
}).strict().readonly();

const OperationControlSchema = z.object({
  operationId: uuid,
  kindToken: z.string().regex(/^[\x21-\x7e]{1,64}$/u),
  status: z.enum(['RUNNING', 'ROLLED_BACK', 'FAILED']),
  updatedAtMs: nonnegativeInteger,
}).strict().readonly();

export const StableLauncherControlV1Schema = z.object({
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
}).strict().readonly();

const RootsSchema = z.object({
  installationRoot: canonicalAbsolutePath,
  controlRoot: canonicalAbsolutePath,
  managedOutputRoot: canonicalAbsolutePath,
  generationsRoot: canonicalAbsolutePath,
  operationsRoot: canonicalAbsolutePath,
}).strict().readonly();

const ServiceRefSchema = z.object({
  serviceKind: z.enum(['macos-launch-agent', 'windows-task']),
  serviceId: boundedString,
  definitionPath: canonicalAbsolutePath,
  definitionDigest: sha256,
}).strict().readonly();

export const CredentialRefSchema = z.object({ service: utf8(512), account: utf8(512) }).strict().readonly();

export const ExternalAssetsSchema = z.object({
  root: canonicalAbsolutePath,
  rootIdentity: RootIdentityV1Schema,
  inventoryPath: canonicalAbsolutePath,
  inventoryBytes: nonnegativeInteger,
  inventoryDigest: sha256,
}).strict().readonly();

const EXTERNAL_EFFECT_KINDS = [
  'codex-marketplace', 'codex-plugin', 'claude-code-hooks', 'claude-code-installation-identity',
  'opencode-plugin', 'opencode-installation-identity', 'hermes-plugin', 'hermes-installation-identity',
  'cline-plugin', 'cline-session-shutdown-hook', 'cline-installation-identity',
  'openclaw-plugin-root', 'openclaw-plugin-registration', 'openclaw-installation-identity',
] as const;

export const ExternalEffectSchema = z.object({
  kind: z.enum(EXTERNAL_EFFECT_KINDS),
  objectRef: boundedString,
  definitionDigest,
}).strict().readonly();

export const PairRefSchema = z.object({ pairId: uuid, pairSha256: sha256 }).strict().readonly();
const InstallationStateRefSchema = z.object({ storeRevision: nonnegativeInteger, stateSha256: sha256 }).strict().readonly();
export const OperationArtifactSchema = z.object({
  root: canonicalAbsolutePath,
  rootIdentity: RootIdentityV1Schema,
  manifestPath: canonicalAbsolutePath,
  manifestBytes: nonnegativeInteger.max(1024 * 1024 * 1024),
  manifestSha256: sha256,
}).strict().readonly();

export const LifecycleArtifactEntryRefV1Schema = z.object({
  path: boundedString,
  contentSchema: boundedString,
  bytes: nonnegativeInteger.max(512 * 1024 ** 2),
  sha256,
}).strict().readonly();

export const ActivationReceiptSchema = z.object({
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
}).strict().readonly();
export type ActivationReceipt = z.infer<typeof ActivationReceiptSchema>;

const BaselinePhaseSchema = z.object({
  schema: z.literal('BASELINE_ADOPT_PHASE_V1'),
  phase: z.enum(['PREPARING', 'STORE_PREPARED', 'DB_BOUND', 'SERVICE_SWITCH_INTENT', 'SERVICE_SWITCHED', 'RESTART_VERIFYING', 'TARGET_ATTESTED', 'LEGACY_RETIRING', 'FINALIZING']),
  baseStoreRevision: nonnegativeInteger,
  operationArtifact: OperationArtifactSchema.nullable(),
  targetPairRef: PairRefSchema.nullable(),
  activationReceipt: ActivationReceiptSchema.nullable(),
}).strict().readonly();

const InstallPhaseSchema = z.object({
  schema: z.literal('INSTALL_PHASE_V1'),
  phase: z.enum(['PREPARING', 'MATERIALIZED', 'QUARANTINE_READY', 'RESTART_VERIFYING', 'FINALIZING']),
  installMode: z.enum(['FRESH', 'RETAINED_REINSTALL', 'FRESH_REINSTALL']),
  baseStoreRevision: nonnegativeInteger,
  operationArtifact: OperationArtifactSchema.nullable(),
  sourceStateRef: InstallationStateRefSchema.nullable(),
  targetPairRef: PairRefSchema.nullable(),
  serviceDefinitionDigest: sha256.nullable(),
  activationReceipt: ActivationReceiptSchema.nullable(),
  plannedIdentities: z.object({
    pairId: uuid,
    executableGenerationId: uuid,
    dataGenerationId: uuid,
    activePairBindingId: boundedString,
  }).strict().readonly(),
}).strict().readonly();

const RepairPhaseSchema = z.object({
  schema: z.literal('REPAIR_PHASE_V1'),
  phase: z.enum(['PREPARING', 'DIAGNOSED', 'APPLYING', 'VERIFYING', 'FINALIZING']),
  baseStoreRevision: nonnegativeInteger,
  operationArtifact: OperationArtifactSchema.nullable(),
  repairScope: z.array(z.enum(['SERVICE', 'EXTERNAL_EFFECTS', 'CREDENTIAL_REFS'])).min(1).max(3),
  expectedPairRef: PairRefSchema,
}).strict().readonly();

const UninstallPhaseSchema = z.object({
  schema: z.literal('UNINSTALL_PHASE_V1'),
  phase: z.enum(['PREPARING', 'DELETE_AUTHORIZED', 'DB_REVOKED', 'EFFECTS_CLEANED', 'SERVICE_REMOVED', 'DATA_RETAINED', 'DATA_DELETED', 'FINALIZING']),
  uninstallMode: z.enum(['RETAIN_DATA', 'DELETE_DATA']),
  baseStoreRevision: nonnegativeInteger,
  operationArtifact: OperationArtifactSchema.nullable(),
  sourceStateRef: InstallationStateRefSchema,
  retainedSnapshotRef: InstallationStateRefSchema.nullable(),
  deletionAuthorizationDigest: sha256.nullable(),
}).strict().readonly();

const CurrentOperationV1Options = [
  z.object({ operationId: uuid, kind: z.literal('BASELINE_ADOPT'), phasePayload: BaselinePhaseSchema }).strict(),
  z.object({ operationId: uuid, kind: z.literal('INSTALL'), phasePayload: InstallPhaseSchema }).strict(),
  z.object({ operationId: uuid, kind: z.literal('REPAIR'), phasePayload: RepairPhaseSchema }).strict(),
  z.object({ operationId: uuid, kind: z.literal('UNINSTALL'), phasePayload: UninstallPhaseSchema }).strict(),
] as const;
const CurrentOperationV1Schema = z.discriminatedUnion('kind', CurrentOperationV1Options).readonly();

const PortableArchiveFileIdentitySchema = z.custom<PortableArchiveFileIdentityV1>((value) => {
  try {
    parsePortableArchiveFileIdentity(value);
    return true;
  } catch {
    return false;
  }
}, 'portable archive file identity is invalid').readonly();

export const PortableStagingValidationReceiptSchema = z.object({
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
  checks: z.object({
    quickCheck: z.literal('PASSED'),
    foreignKeyCheck: z.literal('PASSED'),
    ownerReferentialCheck: z.literal('PASSED'),
    portableRoundTripCheck: z.literal('PASSED'),
    dbBindingCheck: z.literal('PASSED'),
  }).strict().readonly(),
  validatedAtMs: nonnegativeInteger,
}).strict().readonly();

export const PortableRestoreFactsV2Schema = z.object({
  schema: z.literal('PORTABLE_RESTORE_FACTS_V2'),
  operationId: uuid,
  archiveFileIdentity: PortableArchiveFileIdentitySchema,
  emptyTargetDigest: sha256,
  handoffDigest: sha256,
  previousPair: ActivePairSchema,
  targetPair: ActivePairSchema,
  stagingValidationReceipt: PortableStagingValidationReceiptSchema,
}).strict().readonly();

const PortableRestorePhaseV2Schema = z.object({
  schema: z.literal('PORTABLE_RESTORE_ACTIVATION_PHASE_V2'),
  phase: z.enum(['PREPARED', 'ACTIVATING', 'RESTART_VERIFYING', 'FINALIZING']),
  baseStoreRevision: nonnegativeInteger,
  operationArtifact: OperationArtifactSchema,
  previousPairRef: PairRefSchema,
  targetPairRef: PairRefSchema,
  handoffDigest: sha256,
  activationReceipt: ActivationReceiptSchema.nullable(),
}).strict().readonly();

export const CurrentOperationV2Schema = z.discriminatedUnion('kind', [
  ...CurrentOperationV1Options,
  z.object({
    operationId: uuid,
    kind: z.literal('PORTABLE_RESTORE_ACTIVATION'),
    phasePayload: PortableRestorePhaseV2Schema,
  }).strict(),
]).readonly();

export const Sapbk02RollbackReceiptV1Schema = z.object({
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
}).strict().readonly().superRefine((receipt, context) => {
  if (receipt.verifiedAtMs < receipt.createdAtMs) context.addIssue({ code: 'custom', message: 'rollback receipt predates backup' });
  try {
    if (parseArtifactPathV1(receipt.backupRelative, (detail) => new Error(detail)).components.length !== 1) {
      context.addIssue({ code: 'custom', message: 'rollback backup path is not one managed leaf' });
    }
  } catch {
    context.addIssue({ code: 'custom', message: 'rollback backup path is invalid' });
  }
});

const CandidateMigrationReceiptV1Schema = z.object({
  fromSchema: nonnegativeInteger,
  toSchema: nonnegativeInteger,
  appliedMigrationDigest: sha256,
}).strict().readonly();

const CandidateUiSmokeV1Schema = z.object({
  indexSha256: sha256,
  health: z.literal('PASSED'),
  ui: z.literal('PASSED'),
}).strict().readonly();

export const CandidateAttestationV1Schema = z.object({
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
}).strict().readonly().superRefine((receipt, context) => {
  if ((receipt.phase === 'MIGRATE') !== (receipt.migration !== null)
    || (receipt.phase === 'ATTEST') !== (receipt.uiSmoke !== null)) {
    context.addIssue({ code: 'custom', message: 'candidate receipt phase payload is inconsistent' });
  }
});

export const PackageUpgradeFactsV3Schema = z.object({
  schema: z.literal('PACKAGE_UPGRADE_FACTS_V3'),
  operationId: uuid,
  packageIdentity: ActivePackageIdentityV1Schema,
  trustIdentity: TrustHighwaterV1Schema,
  previousPair: ActivePairSchema,
  targetPair: ActivePairSchema,
  previousExecutableInventoryRef: LifecycleArtifactEntryRefV1Schema,
  migrationPlanDigest: sha256,
}).strict().readonly().superRefine((facts, context) => {
  if (facts.previousPair.pairId === facts.targetPair.pairId
    || facts.packageIdentity.buildIdentity !== facts.targetPair.buildIdentity
    || facts.packageIdentity.platform !== facts.targetPair.platform
    || facts.packageIdentity.arch !== facts.targetPair.arch
    || facts.trustIdentity.policyId !== facts.packageIdentity.policyId
    || facts.trustIdentity.policyEpoch !== facts.packageIdentity.policyEpoch
    || facts.trustIdentity.policyFingerprint !== facts.packageIdentity.policyFingerprint
    || facts.previousExecutableInventoryRef.path !== 'executable-inventory.scj1'
    || facts.previousExecutableInventoryRef.contentSchema !== 'SAPILUME_EXECUTABLE_GENERATION_V1') {
    context.addIssue({ code: 'custom', message: 'package upgrade facts identities disagree' });
  }
});

const PackageUpgradePhaseV3Schema = z.object({
  schema: z.literal('PACKAGE_UPGRADE_PHASE_V3'),
  phase: z.enum([
    'PREFLIGHT', 'PACKAGE_VERIFYING', 'BARRIER_DRAINING', 'BACKUP_VERIFYING', 'CANDIDATE_MATERIALIZING',
    'CANDIDATE_MIGRATING', 'CANDIDATE_ATTESTING', 'QUARANTINE_READY', 'ACTIVATING', 'RESTART_VERIFYING', 'FINALIZING',
  ]),
  baseStoreRevision: nonnegativeInteger,
  operationArtifact: OperationArtifactSchema.nullable(),
  previousPairRef: PairRefSchema,
  targetPairRef: PairRefSchema.nullable(),
  packageIdentity: ActivePackageIdentityV1Schema,
  trustIdentity: TrustHighwaterV1Schema,
  backupReceipt: Sapbk02RollbackReceiptV1Schema.nullable(),
  candidateReceipts: z.object({
    migrate: CandidateAttestationV1Schema.nullable(),
    attest: CandidateAttestationV1Schema.nullable(),
  }).strict().readonly(),
  activationReceipt: ActivationReceiptSchema.nullable(),
}).strict().readonly();

export const CurrentOperationV3Schema = z.discriminatedUnion('kind', [
  ...CurrentOperationV1Options,
  z.object({
    operationId: uuid,
    kind: z.literal('PORTABLE_RESTORE_ACTIVATION'),
    phasePayload: PortableRestorePhaseV2Schema,
  }).strict(),
  z.object({
    operationId: uuid,
    kind: z.literal('PACKAGE_UPGRADE'),
    phasePayload: PackageUpgradePhaseV3Schema,
  }).strict(),
]).readonly();

const TerminalReceiptBaseSchema = z.object({
  schema: z.literal('LIFECYCLE_TERMINAL_RECEIPT_V1'),
  operationId: uuid,
  kind: z.enum(['BASELINE_ADOPT', 'INSTALL', 'REPAIR', 'UNINSTALL']),
  outcome: z.enum(['COMPLETED', 'ROLLED_BACK', 'FAILED']),
  completedAtMs: nonnegativeInteger,
  finalStoreRevision: nonnegativeInteger,
  summaryCode: z.string().regex(/^[\x21-\x7e]{1,128}$/u),
}).strict();
const TerminalReceiptSchema = TerminalReceiptBaseSchema.readonly();

const TerminalReceiptV2Schema = TerminalReceiptBaseSchema.extend({
  kind: z.enum(['BASELINE_ADOPT', 'INSTALL', 'REPAIR', 'UNINSTALL', 'PORTABLE_RESTORE_ACTIVATION']),
}).strict().readonly();

const TerminalReceiptV3Schema = TerminalReceiptBaseSchema.extend({
  kind: z.enum(['BASELINE_ADOPT', 'INSTALL', 'REPAIR', 'UNINSTALL', 'PORTABLE_RESTORE_ACTIVATION', 'PACKAGE_UPGRADE']),
}).strict().readonly();

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function strictAscending<T>(items: readonly T[], compare: (left: T, right: T) => number): boolean {
  return items.every((item, index) => index === 0 || compare(items[index - 1]!, item) < 0);
}

const InstallationLifecycleCoordinatorV1BaseSchema = z.object({
  schema: z.literal('INSTALLATION_LIFECYCLE_COORDINATOR_V1'),
  createdAtMs: nonnegativeInteger,
  roots: RootsSchema,
  serviceRef: ServiceRefSchema.nullable(),
  credentialRefs: z.array(CredentialRefSchema).max(64).refine(
    (items) => strictAscending(items, (left, right) => compareUtf8(left.service, right.service) || compareUtf8(left.account, right.account)),
    'credential refs are not strictly sorted and unique',
  ),
  externalAssets: ExternalAssetsSchema.nullable(),
  externalEffects: z.array(ExternalEffectSchema).max(14).refine(
    (items) => strictAscending(items, (left, right) => EXTERNAL_EFFECT_KINDS.indexOf(left.kind) - EXTERNAL_EFFECT_KINDS.indexOf(right.kind)),
    'external effects are not in canonical ordinal order',
  ),
  currentOperation: CurrentOperationV1Schema.nullable(),
  terminalReceipts: z.array(TerminalReceiptSchema).max(32).refine(
    (items) => strictAscending(items, (left, right) => left.completedAtMs - right.completedAtMs || compareUtf8(left.operationId, right.operationId)),
    'terminal receipts are not strictly sorted and unique',
  ),
}).strict();
export const InstallationLifecycleCoordinatorV1Schema = InstallationLifecycleCoordinatorV1BaseSchema.readonly();

export const InstallationLifecycleCoordinatorV2Schema = InstallationLifecycleCoordinatorV1BaseSchema.extend({
  schema: z.literal('INSTALLATION_LIFECYCLE_COORDINATOR_V2'),
  currentOperation: CurrentOperationV2Schema.nullable(),
  terminalReceipts: z.array(TerminalReceiptV2Schema).max(32).refine(
    (items) => strictAscending(items, (left, right) => left.completedAtMs - right.completedAtMs || compareUtf8(left.operationId, right.operationId)),
    'terminal receipts are not strictly sorted and unique',
  ),
}).strict().readonly();

export const InstallationLifecycleCoordinatorV3Schema = InstallationLifecycleCoordinatorV1BaseSchema.extend({
  schema: z.literal('INSTALLATION_LIFECYCLE_COORDINATOR_V3'),
  activePackageIdentity: ActivePackageIdentityV1Schema.nullable(),
  packageHighwaters: z.array(PackageHighwaterV1Schema).max(16).refine(
    (items) => strictAscending(items, (left, right) => compareUtf8(left.channel, right.channel)),
    'package highwaters are not strictly sorted and unique',
  ),
  trustHighwater: TrustHighwaterV1Schema.nullable(),
  currentOperation: CurrentOperationV3Schema.nullable(),
  terminalReceipts: z.array(TerminalReceiptV3Schema).max(32).refine(
    (items) => strictAscending(items, (left, right) => left.completedAtMs - right.completedAtMs || compareUtf8(left.operationId, right.operationId)),
    'terminal receipts are not strictly sorted and unique',
  ),
}).strict().readonly();

const InstallationLifecyclePayloadV1BaseSchema = z.object({
  schema: z.literal('INSTALLATION_LIFECYCLE_STORE'),
  storeVersion: z.literal(1),
  launcherControl: StableLauncherControlV1Schema,
  coordinatorPayload: InstallationLifecycleCoordinatorV1Schema,
}).strict().readonly();

const InstallationLifecyclePayloadV2BaseSchema = z.object({
  schema: z.literal('INSTALLATION_LIFECYCLE_STORE'),
  storeVersion: z.literal(2),
  launcherControl: StableLauncherControlV1Schema,
  coordinatorPayload: InstallationLifecycleCoordinatorV2Schema,
}).strict().readonly();

const InstallationLifecyclePayloadV3BaseSchema = z.object({
  schema: z.literal('INSTALLATION_LIFECYCLE_STORE'),
  storeVersion: z.literal(3),
  launcherControl: StableLauncherControlV1Schema,
  coordinatorPayload: InstallationLifecycleCoordinatorV3Schema,
}).strict().readonly();

function validateLifecyclePayload(
  payload: z.infer<typeof InstallationLifecyclePayloadV1BaseSchema>
    | z.infer<typeof InstallationLifecyclePayloadV2BaseSchema>
    | z.infer<typeof InstallationLifecyclePayloadV3BaseSchema>,
  context: z.RefinementCtx,
): void {
  const issue = (message: string): void => context.addIssue({ code: 'custom', message });
  const control = payload.launcherControl.operationControl;
  const operation = payload.coordinatorPayload.currentOperation;
  if ((control === null) !== (operation === null)
    || (control !== null && operation !== null && (control.operationId !== operation.operationId || control.kindToken !== operation.kind))) {
    issue('operation control and coordinator operation disagree');
  }
  if (control !== null && payload.coordinatorPayload.terminalReceipts.some(({ operationId }) => operationId === control.operationId)) {
    issue('current operation already has a terminal receipt');
  }
  if ((payload.launcherControl.installationState.mode === 'UNINSTALLED_DATA_RETAINED'
    || payload.launcherControl.installationState.mode === 'UNINSTALLED_DATA_DELETED')
    && payload.launcherControl.launcherView !== null) {
    issue('uninstalled installation has a launcher view');
  }
  const state = payload.launcherControl.installationState;
  const view = payload.launcherControl.launcherView;
  if (state.mode === 'ACTIVE') {
    const pair = state.activePair;
    if (pair.pairId === pair.executableGenerationId || pair.pairId === pair.dataGenerationId
      || pair.executableGenerationId === pair.dataGenerationId) issue('active pair identities are not independent');
    if (!pair.executableRoot.endsWith(`/${pair.executableGenerationId}`) && !pair.executableRoot.endsWith(`\\${pair.executableGenerationId}`)) issue('executable generation root does not match its identity');
    if (!pair.dataDir.endsWith(`/${pair.dataGenerationId}`) && !pair.dataDir.endsWith(`\\${pair.dataGenerationId}`)) issue('data generation root does not match its identity');
    if (pair.platform !== pair.executableRootIdentity.platform || pair.platform !== pair.dataDirIdentity.platform) issue('active pair root platforms disagree');
  } else if (state.mode === 'UNINSTALLED_DATA_RETAINED') {
    const retained = state.retainedDataGeneration;
    if (!retained.dataDir.endsWith(`/${retained.dataGenerationId}`) && !retained.dataDir.endsWith(`\\${retained.dataGenerationId}`)) issue('retained data root does not match its identity');
    if (retained.platform !== retained.dataDirIdentity.platform) issue('retained data root platform disagrees');
    if (payload.coordinatorPayload.credentialRefs.length !== 0 || payload.coordinatorPayload.externalAssets !== null
      || payload.coordinatorPayload.externalEffects.length !== 0) issue('retained installation still owns runtime credentials or external effects');
  } else if (state.mode === 'UNINSTALLED_DATA_DELETED') {
    if (payload.coordinatorPayload.serviceRef !== null || payload.coordinatorPayload.credentialRefs.length !== 0
      || payload.coordinatorPayload.externalAssets !== null || payload.coordinatorPayload.externalEffects.length !== 0) {
      issue('deleted-data installation still owns service, credentials or external effects');
    }
  } else if ((operation?.kind !== 'BASELINE_ADOPT'
    && !(operation?.kind === 'INSTALL' && operation.phasePayload.installMode === 'FRESH'
      && operation.phasePayload.phase === 'PREPARING')) || view !== null
    || payload.launcherControl.applicationBarrier.mode !== 'CLOSED') {
    issue('baseline preparation state is outside its closed baseline operation');
  }
  if (view !== null) {
    if (state.mode !== 'ACTIVE' || control === null || operation === null || payload.launcherControl.applicationBarrier.mode !== 'CLOSED'
      || view.operationId !== operation.operationId || view.operationId !== control.operationId) issue('launcher view is not bound to one closed active operation');
    if (state.mode === 'ACTIVE') {
      const active = state.activePair;
      const base = view.baseActivePairRevision;
      const revision = payload.launcherControl.activePairRevision;
      const beforeSwitch = view.activationPhase === 'PREPARED' || view.activationPhase === 'ACTIVATING';
      const switchedTarget = view.activationPhase === 'RESTART_VERIFYING'
        || (view.activationPhase === 'ROLLING_BACK' && active.pairId === view.targetPair.pairId);
      const switchedPrevious = view.activationPhase === 'ROLLING_BACK' && view.previousPair !== null && active.pairId === view.previousPair.pairId;
      if (beforeSwitch && (view.previousPair === null || active.pairId !== view.previousPair.pairId || revision !== base || view.launchAttempt !== null)) issue('pre-switch launcher view is inconsistent');
      if (switchedTarget && (active.pairId !== view.targetPair.pairId || revision !== base + 1)) issue('target launcher view is inconsistent');
      if (switchedPrevious && revision !== base + 2) issue('rollback launcher view is inconsistent');
      if (!beforeSwitch && !switchedTarget && !switchedPrevious) issue('launcher view is outside the transition table');
      if (view.launchAttempt !== null) {
        const expectedPair = view.launchAttempt.phase === 'TARGET' ? view.targetPair : view.previousPair;
        if (expectedPair === null || view.launchAttempt.pairId !== expectedPair.pairId
          || (view.launchAttempt.phase === 'TARGET' && view.activationPhase !== 'RESTART_VERIFYING')
          || (view.launchAttempt.phase === 'ROLLBACK_PREVIOUS' && view.activationPhase !== 'ROLLING_BACK')) issue('launch attempt is not bound to the current transition');
      }
    }
  }
  if (operation?.kind === 'BASELINE_ADOPT') {
    const phases = ['PREPARING', 'STORE_PREPARED', 'DB_BOUND', 'SERVICE_SWITCH_INTENT', 'SERVICE_SWITCHED', 'RESTART_VERIFYING', 'TARGET_ATTESTED', 'LEGACY_RETIRING', 'FINALIZING'];
    const phase = phases.indexOf(operation.phasePayload.phase);
    if ((phase < 1) !== (operation.phasePayload.targetPairRef === null)
      || (phase < 3) !== (operation.phasePayload.operationArtifact === null)
      || (phase < 6) !== (operation.phasePayload.activationReceipt === null)) issue('baseline phase payload is inconsistent');
  }
  if (operation?.kind === 'INSTALL') {
    const phase = ['PREPARING', 'MATERIALIZED', 'QUARANTINE_READY', 'RESTART_VERIFYING', 'FINALIZING'].indexOf(operation.phasePayload.phase);
    if ((phase < 1) !== (operation.phasePayload.targetPairRef === null)
      || (phase < 2) !== (operation.phasePayload.operationArtifact === null)
      || (phase < 4) !== (operation.phasePayload.activationReceipt === null)
      || (operation.phasePayload.installMode === 'FRESH') !== (operation.phasePayload.sourceStateRef === null)
      || operation.phasePayload.plannedIdentities.pairId === operation.phasePayload.plannedIdentities.executableGenerationId
      || operation.phasePayload.plannedIdentities.pairId === operation.phasePayload.plannedIdentities.dataGenerationId
      || operation.phasePayload.plannedIdentities.executableGenerationId === operation.phasePayload.plannedIdentities.dataGenerationId) issue('install phase payload is inconsistent');
  }
  if (operation?.kind === 'REPAIR') {
    const scopes = ['SERVICE', 'EXTERNAL_EFFECTS', 'CREDENTIAL_REFS'];
    if (!strictAscending(operation.phasePayload.repairScope, (left, right) => scopes.indexOf(left) - scopes.indexOf(right))) issue('repair scopes are not sorted and unique');
    const phase = ['PREPARING', 'DIAGNOSED', 'APPLYING', 'VERIFYING', 'FINALIZING'].indexOf(operation.phasePayload.phase);
    if ((phase < 2) !== (operation.phasePayload.operationArtifact === null)) issue('repair phase payload is inconsistent');
  }
  if (operation?.kind === 'UNINSTALL') {
    const phase = operation.phasePayload;
    const retainedPhases = ['PREPARING', 'DB_REVOKED', 'EFFECTS_CLEANED', 'SERVICE_REMOVED', 'DATA_RETAINED', 'FINALIZING'];
    const deletePhases = ['PREPARING', 'DELETE_AUTHORIZED', 'DATA_DELETED', 'FINALIZING'];
    if ((phase.uninstallMode === 'RETAIN_DATA' && (phase.deletionAuthorizationDigest !== null
      || phase.retainedSnapshotRef === null || !retainedPhases.includes(phase.phase)))
      || (phase.uninstallMode === 'DELETE_DATA' && (phase.deletionAuthorizationDigest === null
        || phase.retainedSnapshotRef !== null || !deletePhases.includes(phase.phase)))
      || (phase.phase !== 'PREPARING' && phase.operationArtifact === null)) {
      issue('uninstall phase payload is inconsistent');
    }
  }
  if (operation?.kind === 'PORTABLE_RESTORE_ACTIVATION') {
    const phase = operation.phasePayload;
    const state = payload.launcherControl.installationState;
    const active = state.mode === 'ACTIVE' ? state.activePair : null;
    const rolledBack = control?.status === 'ROLLED_BACK';
    const finalizingTarget = phase.phase === 'FINALIZING' && !rolledBack
      && phase.activationReceipt !== null && active?.pairId === phase.targetPairRef.pairId;
    const finalizingRollback = phase.phase === 'FINALIZING' && rolledBack
      && phase.activationReceipt === null && active?.pairId === phase.previousPairRef.pairId;
    if (phase.previousPairRef.pairId === phase.targetPairRef.pairId
      || (phase.phase !== 'FINALIZING' && phase.activationReceipt !== null)
      || (phase.phase === 'FINALIZING' && (!finalizingTarget && !finalizingRollback))
      || (phase.phase === 'FINALIZING' && view !== null)) {
      issue('portable restore activation phase payload is inconsistent');
    }
  }
  if (operation?.kind === 'PACKAGE_UPGRADE') {
    const phase = operation.phasePayload;
    const phases = [
      'PREFLIGHT', 'PACKAGE_VERIFYING', 'BARRIER_DRAINING', 'BACKUP_VERIFYING', 'CANDIDATE_MATERIALIZING',
      'CANDIDATE_MIGRATING', 'CANDIDATE_ATTESTING', 'QUARANTINE_READY', 'ACTIVATING', 'RESTART_VERIFYING', 'FINALIZING',
    ];
    const index = phases.indexOf(phase.phase);
    const rolledBack = control?.status === 'ROLLED_BACK';
    const activePair = state.mode === 'ACTIVE' ? state.activePair : null;
    const finalizingTarget = phase.phase === 'FINALIZING' && !rolledBack && phase.activationReceipt !== null
      && activePair?.pairId === phase.targetPairRef?.pairId;
    const finalizingRollback = phase.phase === 'FINALIZING' && rolledBack && phase.activationReceipt === null
      && activePair?.pairId === phase.previousPairRef.pairId;
    if ((index < 4 && phase.targetPairRef !== null) || (index > 4 && phase.targetPairRef === null)
      || (index < 3 && phase.backupReceipt !== null) || (index > 3 && phase.backupReceipt === null)
      || (index < 5) !== (phase.operationArtifact === null)
      || (index < 5 && phase.candidateReceipts.migrate !== null) || (index > 5 && phase.candidateReceipts.migrate === null)
      || (index < 6 && phase.candidateReceipts.attest !== null) || (index > 6 && phase.candidateReceipts.attest === null)
      || (phase.phase !== 'FINALIZING' && phase.activationReceipt !== null)
      || (phase.phase === 'FINALIZING' && !finalizingTarget && !finalizingRollback)
      || (phase.phase === 'FINALIZING' && view !== null)) issue('package upgrade phase payload is inconsistent');
    if (phase.targetPairRef?.pairId === phase.previousPairRef.pairId
      || phase.trustIdentity.policyId !== phase.packageIdentity.policyId
      || phase.trustIdentity.policyEpoch !== phase.packageIdentity.policyEpoch
      || phase.trustIdentity.policyFingerprint !== phase.packageIdentity.policyFingerprint
      || (phase.backupReceipt !== null && (phase.backupReceipt.sourcePairRef.pairId !== phase.previousPairRef.pairId
        || phase.backupReceipt.sourcePairRef.pairSha256 !== phase.previousPairRef.pairSha256))) {
      issue('package upgrade identities disagree');
    }
    for (const [expectedPhase, receipt] of [
      ['MIGRATE', phase.candidateReceipts.migrate],
      ['ATTEST', phase.candidateReceipts.attest],
    ] as const) {
      if (receipt !== null && (receipt.operationId !== operation.operationId
        || receipt.phase !== expectedPhase
        || receipt.packageDigest !== phase.packageIdentity.packageDigest
        || receipt.buildIdentity !== phase.packageIdentity.buildIdentity
        || (phase.targetPairRef !== null && receipt.pairId !== phase.targetPairRef.pairId))) {
        issue('candidate receipt is not bound to the package upgrade');
      }
    }
    if (phase.activationReceipt !== null && (phase.activationReceipt.operationId !== operation.operationId
      || phase.activationReceipt.pairRef.pairId !== phase.targetPairRef?.pairId
      || phase.activationReceipt.pairRef.pairSha256 !== phase.targetPairRef?.pairSha256
      || phase.activationReceipt.buildIdentity !== phase.packageIdentity.buildIdentity)) {
      issue('activation receipt is not bound to the package upgrade');
    }
  }
  if (payload.storeVersion === 3) {
    const coordinator = payload.coordinatorPayload;
    const active = coordinator.activePackageIdentity;
    const packageHighwater = active === null ? undefined : coordinator.packageHighwaters.find(({ channel }) => channel === active.channel);
    if ((active === null) !== (coordinator.trustHighwater === null)
      || (active === null) !== (coordinator.packageHighwaters.length === 0)) issue('active package and highwaters are not initialized together');
    if (active !== null && (packageHighwater === undefined
      || packageHighwater.packageId !== active.packageId
      || packageHighwater.packageDigest !== active.packageDigest
      || packageHighwater.buildIdentity !== active.buildIdentity
      || packageHighwater.buildSequence !== active.buildSequence
      || packageHighwater.platform !== active.platform
      || packageHighwater.arch !== active.arch
      || coordinator.trustHighwater?.policyId !== active.policyId
      || coordinator.trustHighwater.policyEpoch !== active.policyEpoch
      || coordinator.trustHighwater.policyFingerprint !== active.policyFingerprint)) issue('active package does not match package and trust highwaters');
  }
}

export const InstallationLifecyclePayloadV1Schema = InstallationLifecyclePayloadV1BaseSchema.superRefine(validateLifecyclePayload);
export const InstallationLifecyclePayloadSchema = InstallationLifecyclePayloadV2BaseSchema.superRefine(validateLifecyclePayload);
export const InstallationLifecyclePayloadV3Schema = InstallationLifecyclePayloadV3BaseSchema.superRefine(validateLifecyclePayload);

export type InstallationLifecyclePayloadV1 = z.infer<typeof InstallationLifecyclePayloadV1Schema>;
export type InstallationLifecyclePayload = z.infer<typeof InstallationLifecyclePayloadSchema>;
export type InstallationLifecyclePayloadV3 = z.infer<typeof InstallationLifecyclePayloadV3Schema>;
export type CurrentInstallationLifecyclePayload = InstallationLifecyclePayload | InstallationLifecyclePayloadV3;

export function parseCurrentInstallationLifecyclePayload(input: unknown): CurrentInstallationLifecyclePayload {
  return typeof input === 'object' && input !== null && 'storeVersion' in input && input.storeVersion === 3
    ? InstallationLifecyclePayloadV3Schema.parse(input)
    : InstallationLifecyclePayloadSchema.parse(input);
}
export type ActivePair = Extract<
  InstallationLifecyclePayload['launcherControl']['installationState'],
  { mode: 'ACTIVE' }
>['activePair'];

export const InstallationLifecycleFileV1Schema = z.object({
  schema: z.literal('INSTALLATION_LIFECYCLE_FILE_V1'),
  schemaVersion: z.literal(1),
  payload: InstallationLifecyclePayloadV1Schema,
  payloadSha256: sha256,
}).strict().readonly();

export const InstallationLifecycleFileV2Schema = z.object({
  schema: z.literal('INSTALLATION_LIFECYCLE_FILE_V1'),
  schemaVersion: z.literal(1),
  payload: InstallationLifecyclePayloadSchema,
  payloadSha256: sha256,
}).strict().readonly();

export const InstallationLifecycleFileV3Schema = z.object({
  schema: z.literal('INSTALLATION_LIFECYCLE_FILE_V1'),
  schemaVersion: z.literal(1),
  payload: InstallationLifecyclePayloadV3Schema,
  payloadSha256: sha256,
}).strict().readonly();
