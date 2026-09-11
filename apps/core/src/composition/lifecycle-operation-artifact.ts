import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { openRegularFileNoFollowSync } from '../platform/open-regular-file-no-follow.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { removeOwnedArtifactTree } from './artifact-materializer.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import {
  type DirectoryIdentity,
  directoryIdentity,
  fsyncDirectory,
  ownerOnlyDirectoryIdentity,
  parseArtifactPathV1,
  publishOwnerOnlyDirectory,
  rootIdentityV1,
  validateArtifactPathSetV1,
  verifyRootIdentityV1,
} from './fs-target-discipline.js';
import {
  type InstallationLifecyclePayload,
  type InstallationLifecyclePayloadV3,
  PackageUpgradeFactsSchema,
  PortableRestoreFactsV2Schema,
} from './installation-lifecycle-contract.js';
import {
  lifecycleOperationArtifactInvalid as invalid,
  LifecycleOperationArtifactInvalid,
  type ReadLifecycleAction,
} from './lifecycle-operation-artifact-contract.js';
import { ensureLifecycleOperationArtifactParent } from './lifecycle-operation-artifact-parent.js';
import {
  exactKeys,
  type ManifestEntry,
  validateActionPlanContent,
  validateActionPlansFromDisk,
  validateCredentialObservation,
  validateEntryRef,
} from './lifecycle-operation-artifact-validation.js';
export { LifecycleOperationArtifactInvalid, type ReadLifecycleAction } from './lifecycle-operation-artifact-contract.js';
type Operation = NonNullable<
  InstallationLifecyclePayload['coordinatorPayload']['currentOperation'] | InstallationLifecyclePayloadV3['coordinatorPayload']['currentOperation']
>;
type Artifact = NonNullable<Operation['phasePayload']['operationArtifact']>;
const PACKAGE_FACTS_MIGRATION_SUFFIX = '.package-facts-v4';
function assertOperationArtifactPaths(input: {
  readonly descriptor: Artifact;
  readonly operationId: string;
  readonly kind: Operation['kind'];
  readonly operationsRoot: string;
}): void {
  const originalRoot = join(input.operationsRoot, input.operationId);
  const migrated =
    input.kind === 'PACKAGE_UPGRADE' &&
    input.descriptor.rootIdentity.platform === 'win32' &&
    input.descriptor.root === `${originalRoot}${PACKAGE_FACTS_MIGRATION_SUFFIX}`;
  if ((!migrated && input.descriptor.root !== originalRoot) || input.descriptor.manifestPath !== join(input.descriptor.root, 'manifest.scj1')) {
    throw invalid('artifact paths are not bound to the operation root');
  }
}
function assertMigrationSourceAbsent(input: Parameters<typeof assertOperationArtifactPaths>[0]): void {
  const originalRoot = join(input.operationsRoot, input.operationId);
  if (input.descriptor.root === originalRoot) return;
  assertOperationArtifactPaths(input);
  try {
    lstatSync(originalRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw invalid('migrated artifact cleanup has not removed its original source');
}
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_ENTRY_BYTES = 512 * 1024 ** 2;
const MAX_TOTAL_BYTES = 1024 ** 3;
const SHA256 = /^[0-9a-f]{64}$/u;
const ALLOWED_SCHEMAS = Object.freeze({
  BASELINE_ADOPT: new Set([
    'BASELINE_ADOPT_FACTS_V1',
    'LEGACY_MANAGED_OUTPUT_INVENTORY_V1',
    'EXTERNAL_ASSET_INVENTORY_V1',
    'SAPILUME_EXECUTABLE_GENERATION_V1',
    'SAPILUME_RUNTIME_INVENTORY_V1',
    'LIFECYCLE_ACTION_PLAN_V1',
    'LIFECYCLE_ACTION_STATE_BYTES_V1',
    'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1',
  ]),
  INSTALL: new Set([
    'INSTALL_FACTS_V1',
    'SAPILUME_EXECUTABLE_GENERATION_V1',
    'SAPILUME_RUNTIME_INVENTORY_V1',
    'LIFECYCLE_ACTION_PLAN_V1',
    'LIFECYCLE_ACTION_STATE_BYTES_V1',
    'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1',
  ]),
  REPAIR: new Set(['REPAIR_FACTS_V1', 'LIFECYCLE_ACTION_PLAN_V1', 'LIFECYCLE_ACTION_STATE_BYTES_V1', 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1']),
  UNINSTALL: new Set(['UNINSTALL_FACTS_V1', 'LIFECYCLE_ACTION_PLAN_V1', 'LIFECYCLE_ACTION_STATE_BYTES_V1', 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1']),
  PORTABLE_RESTORE_ACTIVATION: new Set(['PORTABLE_RESTORE_FACTS_V2']),
  PACKAGE_UPGRADE: new Set(['PACKAGE_UPGRADE_FACTS_V3', 'PACKAGE_UPGRADE_FACTS_V4', 'SAPILUME_EXECUTABLE_GENERATION_V1']),
});
const FACT_KEYS = Object.freeze({
  BASELINE_ADOPT: [
    'schema',
    'operationId',
    'legacyDataRootIdentity',
    'legacyDatabaseSha256',
    'legacyInstallationIdentityRef',
    'oldServiceDefinitionRef',
    'oldCredentialRefs',
    'oldExternalAssets',
    'oldExternalEffects',
    'targetPair',
    'managedInventoryRef',
    'externalAssetInventoryRef',
    'fence',
    'rollbackActionsRef',
  ],
  INSTALL: ['schema', 'operationId', 'installMode', 'targetPair', 'serviceDefinitionRef', 'createdCredentialRefs', 'cleanupPlanRef'],
  REPAIR: ['schema', 'operationId', 'repairScope', 'expectedPair', 'beforeStateRef', 'expectedStateRef', 'actionPlanRef'],
  UNINSTALL: ['schema', 'operationId', 'uninstallMode', 'deletionPlanRef', 'deletionAuthorizationDigest'],
  PORTABLE_RESTORE_ACTIVATION: [
    'schema',
    'operationId',
    'archiveFileIdentity',
    'emptyTargetDigest',
    'handoffDigest',
    'previousPair',
    'targetPair',
    'stagingValidationReceipt',
  ],
  PACKAGE_UPGRADE: [
    'schema',
    'operationId',
    'packageIdentity',
    'trustIdentity',
    'previousPair',
    'targetPair',
    'previousExecutableInventoryRef',
    'migrationPlanDigest',
  ],
} satisfies Record<Operation['kind'], readonly string[]>);

function factsSchemas(kind: Operation['kind']): readonly string[] {
  if (kind === 'PORTABLE_RESTORE_ACTIVATION') return ['PORTABLE_RESTORE_FACTS_V2'];
  if (kind === 'PACKAGE_UPGRADE') return ['PACKAGE_UPGRADE_FACTS_V3', 'PACKAGE_UPGRADE_FACTS_V4'];
  return [`${kind}_FACTS_V1`];
}

function validateFactsContent(
  content: string,
  maximumBytes: number,
  operationId: string,
  kind: Operation['kind'],
  entries: readonly ManifestEntry[],
): Readonly<Record<string, unknown>> {
  const parsed = parseCanonicalJsonScj1(content, invalid, { maximumBytes });
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('facts body is not an object');
  const value = parsed as Record<string, unknown>;
  const factKeys =
    kind === 'PACKAGE_UPGRADE' && value['schema'] === 'PACKAGE_UPGRADE_FACTS_V4'
      ? [...FACT_KEYS[kind], 'targetExecutableInventoryRef', 'migrationSourceArtifact']
      : FACT_KEYS[kind];
  if (
    !exactKeys(value, factKeys) ||
    !factsSchemas(kind).includes(String(value['schema'])) ||
    value['operationId'] !== operationId ||
    entries.find(({ path }) => path === 'facts.scj1')?.contentSchema !== value['schema']
  ) {
    throw invalid('facts body is not the exact operation contract');
  }
  if (kind === 'PORTABLE_RESTORE_ACTIVATION') {
    const facts = PortableRestoreFactsV2Schema.safeParse(value);
    if (!facts.success) throw invalid(`portable restore facts are invalid: ${facts.error.issues[0]?.message ?? 'unknown issue'}`);
    const { previousPair, targetPair, stagingValidationReceipt } = facts.data;
    const executableProjection = (pair: typeof previousPair): unknown => ({
      executableGenerationId: pair.executableGenerationId,
      executableRoot: pair.executableRoot,
      executableRootIdentity: pair.executableRootIdentity,
      entrypointRelative: pair.entrypointRelative,
      entrypointDigest: pair.entrypointDigest,
      uiRootRelative: pair.uiRootRelative,
      executableInventoryDigest: pair.executableInventoryDigest,
      buildIdentity: pair.buildIdentity,
      provenance: pair.provenance,
      platform: pair.platform,
      arch: pair.arch,
    });
    if (
      Buffer.byteLength(canonicalJsonScj1(stagingValidationReceipt, invalid), 'utf8') > 16 * 1024 ||
      previousPair.pairId === targetPair.pairId ||
      previousPair.dataGenerationId === targetPair.dataGenerationId ||
      previousPair.executableGenerationId !== targetPair.executableGenerationId ||
      canonicalJsonScj1(executableProjection(previousPair), invalid) !== canonicalJsonScj1(executableProjection(targetPair), invalid) ||
      stagingValidationReceipt.dataGenerationId !== targetPair.dataGenerationId ||
      canonicalJsonScj1(stagingValidationReceipt.dataRootIdentity, invalid) !== canonicalJsonScj1(targetPair.dataDirIdentity, invalid) ||
      stagingValidationReceipt.activePairBindingId !== targetPair.activePairBindingId ||
      stagingValidationReceipt.schemaFamily !== targetPair.schemaFamily ||
      stagingValidationReceipt.schemaVersion !== targetPair.schemaVersion ||
      stagingValidationReceipt.restoreEpoch !== targetPair.restoreEpoch
    ) {
      throw invalid('portable restore facts do not bind the previous and target pair exactly');
    }
    if (entries.length !== 1) throw invalid('portable restore artifact must contain only facts.scj1');
    return Object.freeze(facts.data);
  }
  if (kind === 'PACKAGE_UPGRADE') {
    const facts = PackageUpgradeFactsSchema.safeParse(value);
    if (!facts.success) throw invalid(`package upgrade facts are invalid: ${facts.error.issues[0]?.message ?? 'unknown issue'}`);
    const hasTargetInventory = facts.data.schema === 'PACKAGE_UPGRADE_FACTS_V4';
    if (
      entries.length > (hasTargetInventory ? 3 : 2) ||
      entries.some(
        ({ path, contentSchema }) =>
          path !== 'facts.scj1' &&
          (!['executable-inventory.scj1', ...(hasTargetInventory ? ['target-executable-inventory.scj1'] : [])].includes(path) ||
            contentSchema !== 'SAPILUME_EXECUTABLE_GENERATION_V1'),
      )
    ) {
      throw invalid('package upgrade artifact contains an unrelated entry');
    }
    validateEntryRef(facts.data.previousExecutableInventoryRef, entries, 'SAPILUME_EXECUTABLE_GENERATION_V1');
    if (facts.data.schema === 'PACKAGE_UPGRADE_FACTS_V4')
      validateEntryRef(facts.data.targetExecutableInventoryRef, entries, 'SAPILUME_EXECUTABLE_GENERATION_V1');
    if (entries.length !== (hasTargetInventory ? 3 : 2)) throw invalid('package upgrade artifact must contain facts and its exact executable inventories');
    return Object.freeze(facts.data);
  }
  if (kind === 'INSTALL' && !['FRESH', 'RETAINED_REINSTALL', 'FRESH_REINSTALL'].includes(String(value['installMode']))) {
    throw invalid('install facts mode is invalid');
  }
  if (kind === 'UNINSTALL' && !['RETAIN_DATA', 'DELETE_DATA'].includes(String(value['uninstallMode']))) {
    throw invalid('uninstall facts mode is invalid');
  }
  if (kind === 'INSTALL') {
    validateEntryRef(value['serviceDefinitionRef'], entries, 'LIFECYCLE_ACTION_STATE_BYTES_V1');
    validateEntryRef(value['cleanupPlanRef'], entries, 'LIFECYCLE_ACTION_PLAN_V1');
  } else if (kind === 'UNINSTALL') {
    validateEntryRef(value['deletionPlanRef'], entries, 'LIFECYCLE_ACTION_PLAN_V1');
  } else if (kind === 'REPAIR') {
    validateEntryRef(value['actionPlanRef'], entries, 'LIFECYCLE_ACTION_PLAN_V1');
  } else if (kind === 'BASELINE_ADOPT') {
    validateEntryRef(value['legacyInstallationIdentityRef'], entries, 'LIFECYCLE_ACTION_STATE_BYTES_V1');
    validateEntryRef(value['oldServiceDefinitionRef'], entries, 'LIFECYCLE_ACTION_STATE_BYTES_V1');
    validateEntryRef(value['managedInventoryRef'], entries, 'LEGACY_MANAGED_OUTPUT_INVENTORY_V1');
    validateEntryRef(value['externalAssetInventoryRef'], entries, 'EXTERNAL_ASSET_INVENTORY_V1');
    validateEntryRef(value['rollbackActionsRef'], entries, 'LIFECYCLE_ACTION_PLAN_V1');
  }
  return Object.freeze(value);
}

function parseFacts(root: string, entries: readonly ManifestEntry[], operationId: string, kind: Operation['kind']): Readonly<Record<string, unknown>> {
  const entry = entries.find(({ path }) => path === 'facts.scj1')!;
  const facts = readUtf8RegularFileNoFollow(join(root, 'facts.scj1'), entry.bytes);
  if (facts.identity.size !== entry.bytes || createHash('sha256').update(Buffer.from(facts.content, 'utf8')).digest('hex') !== entry.sha256) {
    throw invalid('facts bytes differ from the manifest');
  }
  return validateFactsContent(facts.content, entry.bytes, operationId, kind, entries);
}

export interface LifecycleOperationArtifactEntry {
  readonly path: string;
  readonly contentSchema: string;
  readonly content: Uint8Array;
}
function writeOwnerFile(root: DirectoryIdentity, path: string, bytes: Uint8Array): void {
  const parsed = parseArtifactPathV1(path, invalid);
  const parentComponents = parsed.components.slice(0, -1);
  const parentPath = ensureLifecycleOperationArtifactParent(root.path, parentComponents);
  const parent = directoryIdentity(parentPath, invalid);
  const descriptor = secureNativeFiles.createOwnerOnlyRegularFile(parent.path, BigInt(parent.dev), BigInt(parent.ino), parsed.components.at(-1)!);
  try {
    for (let offset = 0; offset < bytes.length; ) {
      const written = writeSync(descriptor, bytes, offset, bytes.length - offset);
      if (written <= 0) throw invalid(`write stalled for ${path}`);
      offset += written;
    }
    if (process.platform !== 'win32') fchmodSync(descriptor, 0o600);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  fsyncDirectory(parent.path);
}

function readEntryBytes(path: string, expected: ManifestEntry): Buffer {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size !== BigInt(expected.bytes)) {
    throw invalid('action state is not the expected regular file');
  }
  const descriptor = openRegularFileNoFollowSync(path);
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
      throw invalid('action state identity changed while opening');
    }
    const content = readFileSync(descriptor);
    if (createHash('sha256').update(content).digest('hex') !== expected.sha256) {
      throw invalid('action state bytes differ from the manifest');
    }
    return content;
  } finally {
    closeSync(descriptor);
  }
}
/** Publishes the one immutable, manifest-last artifact owned by an operation. */
export function publishLifecycleOperationArtifact(input: {
  readonly operationId: string;
  readonly kind: Operation['kind'];
  readonly operationsRoot: string;
  readonly entries: readonly LifecycleOperationArtifactEntry[];
  readonly platform?: 'darwin' | 'win32' | undefined;
}): Artifact {
  const operationLeaf = parseArtifactPathV1(input.operationId, invalid);
  if (operationLeaf.components.length !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(operationLeaf.path)) {
    throw invalid('operation identity is not a canonical UUID leaf');
  }
  if (input.entries.length < 1 || input.entries.length > 1024) throw invalid('entry denominator is empty or oversized');
  const sortedPaths = validateArtifactPathSetV1(
    input.entries.map(({ path }) => path),
    invalid,
  );
  const byPath = new Map(input.entries.map((entry) => [parseArtifactPathV1(entry.path, invalid).pathComparisonKey, entry]));
  let totalBytes = 0;
  const entries = sortedPaths.map(({ pathComparisonKey }) => {
    const entry = byPath.get(pathComparisonKey)!;
    if (!ALLOWED_SCHEMAS[input.kind].has(entry.contentSchema) || entry.content.length > MAX_ENTRY_BYTES) {
      throw invalid('entry schema or byte bound is invalid');
    }
    totalBytes += entry.content.length;
    if (totalBytes > MAX_TOTAL_BYTES) throw invalid('entries exceed the aggregate byte bound');
    return {
      path: entry.path,
      contentSchema: entry.contentSchema,
      bytes: entry.content.length,
      sha256: createHash('sha256').update(entry.content).digest('hex'),
    };
  });
  const expectedFactsSchemas = factsSchemas(input.kind);
  if (entries.filter(({ path, contentSchema }) => path === 'facts.scj1' && expectedFactsSchemas.includes(contentSchema)).length !== 1) {
    throw invalid('entries do not contain the one canonical facts entry');
  }
  const factsInput = byPath.get(parseArtifactPathV1('facts.scj1', invalid).pathComparisonKey)!;
  const facts = validateFactsContent(Buffer.from(factsInput.content).toString('utf8'), factsInput.content.length, input.operationId, input.kind, entries);
  if (facts['schema'] === 'PACKAGE_UPGRADE_FACTS_V4' && input.platform !== 'win32') {
    throw invalid('package facts V4 requires the Windows artifact owner');
  }
  const migrationSource =
    input.kind === 'PACKAGE_UPGRADE' && facts['schema'] === 'PACKAGE_UPGRADE_FACTS_V4' ? (facts['migrationSourceArtifact'] as Artifact | null) : null;
  if (migrationSource !== null) {
    if (input.platform !== 'win32' || migrationSource.root !== join(input.operationsRoot, input.operationId)) {
      throw invalid('package facts migration source is not the original Windows operation artifact');
    }
    assertOperationArtifactPaths({ ...input, descriptor: migrationSource });
  }
  const claimedStates = new Set<string>();
  for (const manifestEntry of entries.filter(({ contentSchema }) => contentSchema === 'LIFECYCLE_ACTION_PLAN_V1')) {
    const source = byPath.get(parseArtifactPathV1(manifestEntry.path, invalid).pathComparisonKey)!;
    for (const path of validateActionPlanContent(Buffer.from(source.content).toString('utf8'), source.content.length, entries)) claimedStates.add(path);
  }
  if (entries.some(({ path }) => path.startsWith('action-states/') && !claimedStates.has(path))) {
    throw invalid('artifact contains an unclaimed action state');
  }
  for (const manifestEntry of entries.filter(({ contentSchema }) => contentSchema === 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1')) {
    const source = byPath.get(parseArtifactPathV1(manifestEntry.path, invalid).pathComparisonKey)!;
    validateCredentialObservation(Buffer.from(source.content).toString('utf8'), source.content.length);
  }
  const manifestBytes = Buffer.from(
    canonicalJsonScj1(
      {
        schema: 'LIFECYCLE_OPERATION_ARTIFACT_MANIFEST_V1',
        operationId: input.operationId,
        kind: input.kind,
        entries,
      },
      invalid,
    ),
    'utf8',
  );
  if (manifestBytes.length > MAX_MANIFEST_BYTES) throw invalid('manifest exceeds its byte bound');
  secureNativeFiles.ensureOwnerOnlyDirectory(input.operationsRoot);
  const parent = directoryIdentity(input.operationsRoot, invalid);
  const destinationPath = join(parent.path, `${operationLeaf.path}${migrationSource === null ? '' : PACKAGE_FACTS_MIGRATION_SUFFIX}`);
  if (!secureNativeFiles.ownerOnlyLeafIsAbsent(destinationPath, BigInt(parent.dev), BigInt(parent.ino))) {
    const manifestPath = join(destinationPath, 'manifest.scj1');
    const existingManifest = readUtf8RegularFileNoFollow(manifestPath, MAX_MANIFEST_BYTES);
    const existingBytes = Buffer.from(existingManifest.content, 'utf8');
    if (!existingBytes.equals(manifestBytes)) throw invalid('operation artifact root already exists with different bytes');
    const descriptor: Artifact = {
      root: destinationPath,
      rootIdentity: rootIdentityV1(destinationPath, invalid, input.platform),
      manifestPath,
      manifestBytes: existingBytes.length,
      manifestSha256: createHash('sha256').update(existingBytes).digest('hex'),
    };
    attestLifecycleOperationArtifact({
      descriptor,
      operationId: input.operationId,
      kind: input.kind,
      operationsRoot: input.operationsRoot,
    });
    return descriptor;
  }
  const stagingLeaf = `staging-${randomUUID()}`;
  const created = secureNativeFiles.createOwnerOnlyDirectory(parent.path, BigInt(parent.dev), BigInt(parent.ino), stagingLeaf);
  const staging: DirectoryIdentity = { path: created.path, dev: created.dev, ino: created.ino };
  let published = false;
  try {
    for (const entry of entries) {
      writeOwnerFile(staging, entry.path, byPath.get(parseArtifactPathV1(entry.path, invalid).pathComparisonKey)!.content);
    }
    writeOwnerFile(staging, 'manifest.scj1', manifestBytes);
    fsyncDirectory(staging.path);
    const publishedRoot = publishOwnerOnlyDirectory({ staging, destinationPath, parent, invalid });
    published = true;
    const descriptor: Artifact = {
      root: publishedRoot.path,
      rootIdentity: rootIdentityV1(publishedRoot.path, invalid, input.platform),
      manifestPath: join(publishedRoot.path, 'manifest.scj1'),
      manifestBytes: manifestBytes.length,
      manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
    };
    attestLifecycleOperationArtifact({
      descriptor,
      operationId: input.operationId,
      kind: input.kind,
      operationsRoot: input.operationsRoot,
    });
    return descriptor;
  } catch (error) {
    if (!published) {
      try {
        removeOwnedArtifactTree(staging, parent);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'operation artifact publication and cleanup failed');
      }
    }
    throw error;
  }
}

function parseManifest(content: string, operationId: string, kind: Operation['kind']): readonly ManifestEntry[] {
  const parsed = parseCanonicalJsonScj1(content, invalid, { maximumBytes: MAX_MANIFEST_BYTES });
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('manifest is not an object');
  const manifest = parsed as Record<string, unknown>;
  if (
    Object.keys(manifest).sort().join(',') !== 'entries,kind,operationId,schema' ||
    manifest['schema'] !== 'LIFECYCLE_OPERATION_ARTIFACT_MANIFEST_V1' ||
    manifest['operationId'] !== operationId ||
    manifest['kind'] !== kind ||
    !Array.isArray(manifest['entries']) ||
    manifest['entries'].length < 1 ||
    manifest['entries'].length > 1024
  ) {
    throw invalid('manifest envelope is not exact');
  }
  let totalBytes = 0;
  const entries = manifest['entries'].map((value): ManifestEntry => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('manifest entry is not an object');
    const entry = value as Record<string, unknown>;
    if (
      Object.keys(entry).sort().join(',') !== 'bytes,contentSchema,path,sha256' ||
      typeof entry['path'] !== 'string' ||
      typeof entry['contentSchema'] !== 'string' ||
      !Number.isSafeInteger(entry['bytes']) ||
      (entry['bytes'] as number) < 0 ||
      (entry['bytes'] as number) > MAX_ENTRY_BYTES ||
      typeof entry['sha256'] !== 'string' ||
      !SHA256.test(entry['sha256']) ||
      !ALLOWED_SCHEMAS[kind].has(entry['contentSchema'])
    )
      throw invalid('manifest entry contract is invalid');
    parseArtifactPathV1(entry['path'], invalid);
    totalBytes += entry['bytes'] as number;
    if (totalBytes > MAX_TOTAL_BYTES) throw invalid('manifest entries exceed the aggregate byte bound');
    return entry as unknown as ManifestEntry;
  });
  const ordered = validateArtifactPathSetV1(
    entries.map(({ path }) => path),
    invalid,
  );
  if (ordered.some((item, index) => item.path !== entries[index]?.path)) throw invalid('manifest entries are not canonically sorted');
  const expectedFacts = factsSchemas(kind);
  if (entries.filter(({ path, contentSchema }) => path === 'facts.scj1' && expectedFacts.includes(contentSchema)).length !== 1) {
    throw invalid('manifest does not contain its one canonical facts entry');
  }
  return entries;
}

/** Reconstructs a fully published manifest-last artifact after the store-ref crash window. */
export function discoverLifecycleOperationArtifact(input: {
  readonly operationId: string;
  readonly kind: Operation['kind'];
  readonly operationsRoot: string;
  readonly platform?: 'darwin' | 'win32' | undefined;
  readonly packageFactsMigration?: true;
}): Artifact | null {
  if (input.packageFactsMigration === true && (input.kind !== 'PACKAGE_UPGRADE' || input.platform !== 'win32')) {
    throw invalid('facts migration discovery is only valid for Windows package operations');
  }
  const root = join(input.operationsRoot, `${input.operationId}${input.packageFactsMigration === true ? PACKAGE_FACTS_MIGRATION_SUFFIX : ''}`);
  try {
    const metadata = lstatSync(root);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw invalid('unbound operation root is not a direct directory');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const manifestPath = join(root, 'manifest.scj1');
  const manifest = readUtf8RegularFileNoFollow(manifestPath, MAX_MANIFEST_BYTES);
  parseManifest(manifest.content, input.operationId, input.kind);
  const descriptor: Artifact = {
    root,
    rootIdentity: rootIdentityV1(root, invalid, input.platform),
    manifestPath,
    manifestBytes: manifest.identity.size,
    manifestSha256: createHash('sha256').update(Buffer.from(manifest.content, 'utf8')).digest('hex'),
  };
  attestLifecycleOperationArtifact({ ...input, descriptor });
  return descriptor;
}

export function attestLifecycleOperationArtifact(input: {
  readonly descriptor: Artifact;
  readonly operationId: string;
  readonly kind: Operation['kind'];
  readonly operationsRoot: string;
}): readonly ManifestEntry[] {
  assertOperationArtifactPaths(input);
  const expectedRoot = input.descriptor.root;
  verifyRootIdentityV1(expectedRoot, input.descriptor.rootIdentity, invalid);
  const manifest = readUtf8RegularFileNoFollow(input.descriptor.manifestPath, MAX_MANIFEST_BYTES);
  if (
    manifest.identity.size !== input.descriptor.manifestBytes ||
    createHash('sha256').update(Buffer.from(manifest.content, 'utf8')).digest('hex') !== input.descriptor.manifestSha256
  ) {
    throw invalid('manifest bytes or digest changed');
  }
  const entries = parseManifest(manifest.content, input.operationId, input.kind);
  const actual = walkArtifactFilesV1({
    root: expectedRoot,
    invalid,
    maximumFiles: 1025,
    maximumFileBytes: MAX_ENTRY_BYTES,
    maximumTotalBytes: MAX_TOTAL_BYTES + MAX_MANIFEST_BYTES,
  });
  const expected = [
    ...entries.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256, modeClass: 'REGULAR_0644' as const })),
    {
      path: 'manifest.scj1',
      bytes: manifest.identity.size,
      sha256: input.descriptor.manifestSha256,
      modeClass: 'REGULAR_0644' as const,
    },
  ].sort((left, right) => parseArtifactPathV1(left.path, invalid).pathComparisonKey.localeCompare(parseArtifactPathV1(right.path, invalid).pathComparisonKey));
  if (canonicalJsonScj1(actual, invalid) !== canonicalJsonScj1(expected, invalid)) throw invalid('artifact tree differs from its manifest denominator');
  const facts = parseFacts(expectedRoot, entries, input.operationId, input.kind);
  if (input.kind === 'PACKAGE_UPGRADE') {
    const parsed = PackageUpgradeFactsSchema.parse(facts);
    if (parsed.schema === 'PACKAGE_UPGRADE_FACTS_V4' && input.descriptor.rootIdentity.platform !== 'win32') {
      throw invalid('package facts V4 requires a Windows root identity');
    }
    const source = parsed.schema === 'PACKAGE_UPGRADE_FACTS_V4' ? parsed.migrationSourceArtifact : null;
    const originalRoot = join(input.operationsRoot, input.operationId);
    if (
      expectedRoot !== `${originalRoot}${source === null ? '' : PACKAGE_FACTS_MIGRATION_SUFFIX}` ||
      (source !== null && (source.root !== originalRoot || source.manifestPath !== join(originalRoot, 'manifest.scj1')))
    ) {
      throw invalid('package facts migration is not bound to its original artifact');
    }
  }
  validateActionPlansFromDisk(expectedRoot, entries);
  return entries;
}

/** Reads the exact kind-specific facts only after the entire immutable artifact attests. */
export function readLifecycleOperationFacts(input: {
  readonly descriptor: Artifact;
  readonly operationId: string;
  readonly kind: Operation['kind'];
  readonly operationsRoot: string;
}): Readonly<Record<string, unknown>> {
  const entries = attestLifecycleOperationArtifact(input);
  return parseFacts(input.descriptor.root, entries, input.operationId, input.kind);
}

/** Resolves one facts-bound immutable entry after attesting the complete artifact. */
export function readLifecycleOperationEntry(input: {
  readonly descriptor: Artifact;
  readonly operationId: string;
  readonly kind: Operation['kind'];
  readonly operationsRoot: string;
  readonly entryRef: unknown;
  readonly contentSchema: string;
}): Uint8Array {
  const entries = attestLifecycleOperationArtifact(input);
  validateEntryRef(input.entryRef, entries, input.contentSchema);
  const ref = input.entryRef as { path: string; bytes: number; sha256: string };
  const entry = entries.find(({ path }) => path === ref.path)!;
  return readEntryBytes(join(input.descriptor.root, ref.path), entry);
}

/** Distinguishes a fully readable artifact from the two manifest-last cleanup states. */
export function lifecycleOperationArtifactState(input: {
  readonly descriptor: Artifact;
  readonly operationId: string;
  readonly kind: Operation['kind'];
  readonly operationsRoot: string;
}): 'INTACT' | 'CLEANING' | 'CLEANED' {
  try {
    lstatSync(input.descriptor.root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'CLEANED';
    throw error;
  }
  try {
    attestLifecycleOperationArtifact(input);
    return 'INTACT';
  } catch (error) {
    if (!(error instanceof LifecycleOperationArtifactInvalid) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    assertOperationArtifactPaths(input);
    let manifest: ReturnType<typeof readUtf8RegularFileNoFollow>;
    try {
      manifest = readUtf8RegularFileNoFollow(input.descriptor.manifestPath, MAX_MANIFEST_BYTES);
    } catch (manifestError) {
      if ((manifestError as NodeJS.ErrnoException).code !== 'ENOENT') throw manifestError;
      verifyRootIdentityV1(input.descriptor.root, input.descriptor.rootIdentity, invalid);
      const root = ownerOnlyDirectoryIdentity(input.descriptor.root, invalid);
      if (secureNativeFiles.ownerOnlyDirectoryEntries(root.path, 1).length === 0) return 'CLEANING';
      throw error;
    }
    if (
      manifest.identity.size !== input.descriptor.manifestBytes ||
      createHash('sha256').update(Buffer.from(manifest.content, 'utf8')).digest('hex') !== input.descriptor.manifestSha256
    ) {
      throw error;
    }
    verifyRootIdentityV1(input.descriptor.root, input.descriptor.rootIdentity, invalid);
    const entries = parseManifest(manifest.content, input.operationId, input.kind);
    const expected = new Map(entries.map((entry) => [parseArtifactPathV1(entry.path, invalid).pathComparisonKey, entry]));
    const actual = walkArtifactFilesV1({
      root: input.descriptor.root,
      invalid,
      maximumFiles: 1025,
      maximumFileBytes: MAX_ENTRY_BYTES,
      maximumTotalBytes: MAX_TOTAL_BYTES + MAX_MANIFEST_BYTES,
    });
    const manifestActual = actual.find(({ path }) => path === 'manifest.scj1');
    if (manifestActual?.bytes !== input.descriptor.manifestBytes || manifestActual.sha256 !== input.descriptor.manifestSha256) throw error;
    for (const file of actual) {
      if (file.path === 'manifest.scj1') continue;
      const entry = expected.get(parseArtifactPathV1(file.path, invalid).pathComparisonKey);
      if (entry === undefined || entry.path !== file.path || entry.bytes !== file.bytes || entry.sha256 !== file.sha256) throw error;
    }
    if (actual.length < entries.length + 1) return 'CLEANING';
    throw error;
  }
}

/** Resolves one facts-bound action plan and its deterministic state bytes. */
export function readLifecycleActionPlan(input: {
  readonly descriptor: Artifact;
  readonly operationId: string;
  readonly kind: Operation['kind'];
  readonly operationsRoot: string;
  readonly planRef: unknown;
}): readonly ReadLifecycleAction[] {
  const entries = attestLifecycleOperationArtifact(input);
  validateEntryRef(input.planRef, entries, 'LIFECYCLE_ACTION_PLAN_V1');
  const ref = input.planRef as { path: string; bytes: number };
  const content = readUtf8RegularFileNoFollow(join(input.descriptor.root, ref.path), ref.bytes);
  validateActionPlanContent(content.content, ref.bytes, entries);
  const parsed = parseCanonicalJsonScj1(content.content, invalid, { maximumBytes: ref.bytes }) as {
    actions: Array<{ ordinal: number; ownerKind: string; actionKind: string; objectRef: string }>;
  };
  return Object.freeze(
    parsed.actions.map((action) => {
      const state = (name: 'before' | 'after'): Uint8Array | null => {
        const path = `action-states/${String(action.ordinal).padStart(3, '0')}/${name}.bin`;
        const manifest = entries.find((entry) => entry.path === path);
        if (manifest === undefined) return null;
        return readEntryBytes(join(input.descriptor.root, path), manifest);
      };
      return Object.freeze({ ...action, before: state('before'), after: state('after') });
    }),
  );
}

/** Deletes an intact artifact or an exact authorized subset, manifest last. */
export function removeLifecycleOperationArtifact(input: {
  readonly descriptor: Artifact;
  readonly operationId: string;
  readonly kind: Operation['kind'];
  readonly operationsRoot: string;
}): void {
  try {
    lstatSync(input.descriptor.root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      assertMigrationSourceAbsent(input);
      return;
    }
    throw error;
  }
  assertOperationArtifactPaths(input);
  verifyRootIdentityV1(input.descriptor.root, input.descriptor.rootIdentity, invalid);
  let manifest: ReturnType<typeof readUtf8RegularFileNoFollow>;
  try {
    manifest = readUtf8RegularFileNoFollow(input.descriptor.manifestPath, MAX_MANIFEST_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const root = ownerOnlyDirectoryIdentity(input.descriptor.root, invalid);
    if (secureNativeFiles.ownerOnlyDirectoryEntries(root.path, 1025).length !== 0) {
      throw invalid('recoverable cleanup lost its manifest before all entries');
    }
    assertMigrationSourceAbsent(input);
    const operations = directoryIdentity(input.operationsRoot, invalid);
    secureNativeFiles.removeOwnerOnlyDirectory(root.path, BigInt(root.dev), BigInt(root.ino), BigInt(operations.dev), BigInt(operations.ino));
    return;
  }
  if (
    manifest.identity.size !== input.descriptor.manifestBytes ||
    createHash('sha256').update(Buffer.from(manifest.content, 'utf8')).digest('hex') !== input.descriptor.manifestSha256
  ) {
    throw invalid('manifest changed during recoverable cleanup');
  }
  const entries = parseManifest(manifest.content, input.operationId, input.kind);
  const root = ownerOnlyDirectoryIdentity(input.descriptor.root, invalid);
  const expected = new Map(entries.map((entry) => [parseArtifactPathV1(entry.path, invalid).pathComparisonKey, entry]));
  const actual = walkArtifactFilesV1({
    root: root.path,
    invalid,
    maximumFiles: 1025,
    maximumFileBytes: MAX_ENTRY_BYTES,
    maximumTotalBytes: MAX_TOTAL_BYTES + MAX_MANIFEST_BYTES,
  });
  const manifestActual = actual.find(({ path }) => path === 'manifest.scj1');
  if (manifestActual?.bytes !== input.descriptor.manifestBytes || manifestActual.sha256 !== input.descriptor.manifestSha256) {
    throw invalid('recoverable cleanup lost its manifest owner');
  }
  for (const file of actual) {
    if (file.path === 'manifest.scj1') continue;
    const entry = expected.get(parseArtifactPathV1(file.path, invalid).pathComparisonKey);
    if (entry === undefined || entry.path !== file.path || entry.bytes !== file.bytes || entry.sha256 !== file.sha256) {
      throw invalid('recoverable cleanup found a foreign or changed entry');
    }
  }
  if (
    input.kind === 'PACKAGE_UPGRADE' &&
    input.descriptor.root !== join(input.operationsRoot, input.operationId) &&
    actual.some(({ path }) => path === 'facts.scj1')
  ) {
    const facts = PackageUpgradeFactsSchema.parse(parseFacts(root.path, entries, input.operationId, input.kind));
    const source = facts.schema === 'PACKAGE_UPGRADE_FACTS_V4' ? facts.migrationSourceArtifact : null;
    if (source === null || source.root !== join(input.operationsRoot, input.operationId)) {
      throw invalid('migrated package cleanup has no original artifact binding');
    }
    removeLifecycleOperationArtifact({ ...input, descriptor: source });
  }
  assertMigrationSourceAbsent(input);
  for (const { path: relative } of actual) {
    if (relative === 'manifest.scj1') continue;
    const path = join(root.path, ...parseArtifactPathV1(relative, invalid).components);
    const metadata = lstatSync(path, { bigint: true });
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n) throw invalid('artifact changed before deletion');
    secureNativeFiles.removeOwnerOnlyArtifactRegularFile(path, metadata.dev, metadata.ino, Number(metadata.size), metadata.mtimeNs, metadata.ctimeNs, false);
  }
  const directories = new Set<string>();
  for (const { path } of entries) {
    let current = dirname(path);
    while (current !== '.') {
      directories.add(current);
      current = dirname(current);
    }
  }
  for (const relative of [...directories].sort((left, right) => right.split('/').length - left.split('/').length)) {
    const path = join(root.path, ...relative.split('/'));
    try {
      if (secureNativeFiles.ownerOnlyDirectoryEntries(path, 1).length !== 0) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const child = ownerOnlyDirectoryIdentity(path, invalid);
    const parent = directoryIdentity(dirname(path), invalid);
    secureNativeFiles.removeOwnerOnlyDirectory(path, BigInt(child.dev), BigInt(child.ino), BigInt(parent.dev), BigInt(parent.ino));
  }
  const manifestMetadata = lstatSync(input.descriptor.manifestPath, { bigint: true });
  secureNativeFiles.removeOwnerOnlyArtifactRegularFile(
    input.descriptor.manifestPath,
    manifestMetadata.dev,
    manifestMetadata.ino,
    Number(manifestMetadata.size),
    manifestMetadata.mtimeNs,
    manifestMetadata.ctimeNs,
    false,
  );
  const operations = directoryIdentity(input.operationsRoot, invalid);
  secureNativeFiles.removeOwnerOnlyDirectory(root.path, BigInt(root.dev), BigInt(root.ino), BigInt(operations.dev), BigInt(operations.ino));
}
