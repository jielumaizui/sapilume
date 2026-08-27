import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { openRegularFileNoFollowSync } from '../platform/open-regular-file-no-follow.js';
import { walkArtifactFilesV1 } from './artifact-tree.js';
import {
  directoryIdentity,
  fsyncDirectory,
  ownerOnlyDirectoryIdentity,
  publishOwnerOnlyDirectory,
  parseArtifactPathV1,
  rootIdentityV1,
  validateArtifactPathSetV1,
  verifyRootIdentityV1,
  type DirectoryIdentity,
} from './fs-target-discipline.js';
import { removeOwnedArtifactTree } from './artifact-materializer.js';
import { ensureLifecycleOperationArtifactParent } from './lifecycle-operation-artifact-parent.js';
import {
  PortableRestoreFactsV2Schema,
  PackageUpgradeFactsV3Schema,
  type InstallationLifecyclePayload,
  type InstallationLifecyclePayloadV3,
} from './installation-lifecycle-contract.js';
import {
  LifecycleOperationArtifactInvalid,
  lifecycleOperationArtifactInvalid as invalid,
  type ReadLifecycleAction,
} from './lifecycle-operation-artifact-contract.js';
export { LifecycleOperationArtifactInvalid, type ReadLifecycleAction } from './lifecycle-operation-artifact-contract.js';
type Operation = NonNullable<
  InstallationLifecyclePayload['coordinatorPayload']['currentOperation'] | InstallationLifecyclePayloadV3['coordinatorPayload']['currentOperation']
>;
type Artifact = NonNullable<Operation['phasePayload']['operationArtifact']>;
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
  PACKAGE_UPGRADE: new Set(['PACKAGE_UPGRADE_FACTS_V3', 'SAPILUME_EXECUTABLE_GENERATION_V1']),
});

interface ManifestEntry {
  readonly path: string;
  readonly contentSchema: string;
  readonly bytes: number;
  readonly sha256: string;
}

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

function factsSchema(kind: Operation['kind']): string {
  if (kind === 'PORTABLE_RESTORE_ACTIVATION') return 'PORTABLE_RESTORE_FACTS_V2';
  if (kind === 'PACKAGE_UPGRADE') return 'PACKAGE_UPGRADE_FACTS_V3';
  return `${kind}_FACTS_V1`;
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === expected.length && [...expected].sort().every((key, index) => actual[index] === key);
}

function validateEntryRef(value: unknown, entries: readonly ManifestEntry[], expectedSchema: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('artifact entry ref is not an object');
  const ref = value as Record<string, unknown>;
  if (
    !exactKeys(ref, ['path', 'contentSchema', 'bytes', 'sha256']) ||
    ref['contentSchema'] !== expectedSchema ||
    typeof ref['path'] !== 'string' ||
    !Number.isSafeInteger(ref['bytes']) ||
    typeof ref['sha256'] !== 'string'
  ) {
    throw invalid('artifact entry ref contract is invalid');
  }
  const matching = entries.filter(
    (entry) => entry.path === ref['path'] && entry.contentSchema === ref['contentSchema'] && entry.bytes === ref['bytes'] && entry.sha256 === ref['sha256'],
  );
  if (matching.length !== 1) throw invalid('artifact entry ref does not resolve exactly once');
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
  if (!exactKeys(value, FACT_KEYS[kind]) || value['schema'] !== factsSchema(kind) || value['operationId'] !== operationId) {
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
    const facts = PackageUpgradeFactsV3Schema.safeParse(value);
    if (!facts.success) throw invalid(`package upgrade facts are invalid: ${facts.error.issues[0]?.message ?? 'unknown issue'}`);
    if (
      entries.length > 2 ||
      entries.some(
        ({ path, contentSchema }) => path !== 'facts.scj1' && (path !== 'executable-inventory.scj1' || contentSchema !== 'SAPILUME_EXECUTABLE_GENERATION_V1'),
      )
    ) {
      throw invalid('package upgrade artifact contains an unrelated entry');
    }
    validateEntryRef(facts.data.previousExecutableInventoryRef, entries, 'SAPILUME_EXECUTABLE_GENERATION_V1');
    if (entries.length !== 2) throw invalid('package upgrade artifact must contain facts and the previous executable inventory');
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

function validateActionPlanContent(content: string, bytes: number, entries: readonly ManifestEntry[]): Set<string> {
  const parsed = parseCanonicalJsonScj1(content, invalid, { maximumBytes: bytes });
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('action plan is not an object');
  const value = parsed as Record<string, unknown>;
  if (
    !exactKeys(value, ['schema', 'actions']) ||
    value['schema'] !== 'LIFECYCLE_ACTION_PLAN_V1' ||
    !Array.isArray(value['actions']) ||
    value['actions'].length > 256
  )
    throw invalid('action plan envelope is invalid');
  const claimed = new Set<string>();
  value['actions'].forEach((raw, ordinal) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('action plan item is not an object');
    const action = raw as Record<string, unknown>;
    if (
      !exactKeys(action, ['ordinal', 'ownerKind', 'actionKind', 'objectRef']) ||
      action['ordinal'] !== ordinal ||
      !['SERVICE', 'IDENTITY', 'CREDENTIAL', 'EXTERNAL_EFFECT', 'EXTERNAL_ASSET', 'DATA', 'EXECUTABLE', 'MANAGED_OUTPUT'].includes(
        String(action['ownerKind']),
      ) ||
      !['CREATE', 'REPLACE', 'DELETE', 'REGISTER', 'UNREGISTER'].includes(String(action['actionKind'])) ||
      typeof action['objectRef'] !== 'string' ||
      Buffer.byteLength(action['objectRef']) < 1 ||
      Buffer.byteLength(action['objectRef']) > 8192
    ) {
      throw invalid('action plan item contract is invalid');
    }
    const stateNames =
      action['actionKind'] === 'CREATE' || action['actionKind'] === 'REGISTER'
        ? ['after']
        : action['actionKind'] === 'REPLACE'
          ? ['before', 'after']
          : ['before'];
    for (const stateName of stateNames) {
      const path = `action-states/${String(ordinal).padStart(3, '0')}/${stateName}.bin`;
      const expectedSchema = action['ownerKind'] === 'CREDENTIAL' ? 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1' : 'LIFECYCLE_ACTION_STATE_BYTES_V1';
      if (entries.filter((entry) => entry.path === path && entry.contentSchema === expectedSchema).length !== 1) {
        throw invalid('action state mapping is incomplete or ambiguous');
      }
      claimed.add(path);
    }
  });
  return claimed;
}

function validateCredentialObservation(content: string, bytes: number): void {
  const parsed = parseCanonicalJsonScj1(content, invalid, { maximumBytes: bytes });
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('credential observation is not an object');
  const value = parsed as Record<string, unknown>;
  if (
    !exactKeys(value, ['schema', 'service', 'account', 'presence']) ||
    value['schema'] !== 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1' ||
    typeof value['service'] !== 'string' ||
    typeof value['account'] !== 'string' ||
    !['ABSENT', 'PRESENT'].includes(String(value['presence']))
  ) {
    throw invalid('credential observation contract is invalid');
  }
}

function validateActionPlansFromDisk(root: string, entries: readonly ManifestEntry[]): void {
  const claimed = new Set<string>();
  for (const entry of entries.filter(({ contentSchema }) => contentSchema === 'LIFECYCLE_ACTION_PLAN_V1')) {
    const content = readUtf8RegularFileNoFollow(join(root, entry.path), entry.bytes);
    if (content.identity.size !== entry.bytes || createHash('sha256').update(Buffer.from(content.content, 'utf8')).digest('hex') !== entry.sha256) {
      throw invalid('action plan bytes differ from the manifest');
    }
    for (const path of validateActionPlanContent(content.content, entry.bytes, entries)) claimed.add(path);
  }
  for (const entry of entries.filter(({ contentSchema }) => contentSchema === 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1')) {
    const content = readUtf8RegularFileNoFollow(join(root, entry.path), entry.bytes);
    validateCredentialObservation(content.content, entry.bytes);
  }
  for (const entry of entries.filter(({ path }) => path.startsWith('action-states/'))) {
    if (!claimed.has(entry.path)) throw invalid('artifact contains an unclaimed action state');
  }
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
  const expectedFactsSchema = factsSchema(input.kind);
  if (entries.filter(({ path, contentSchema }) => path === 'facts.scj1' && contentSchema === expectedFactsSchema).length !== 1) {
    throw invalid('entries do not contain the one canonical facts entry');
  }
  const factsInput = byPath.get(parseArtifactPathV1('facts.scj1', invalid).pathComparisonKey)!;
  validateFactsContent(Buffer.from(factsInput.content).toString('utf8'), factsInput.content.length, input.operationId, input.kind, entries);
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
  const destinationPath = join(parent.path, operationLeaf.path);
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
  const expectedFacts = factsSchema(kind);
  if (entries.filter(({ path, contentSchema }) => path === 'facts.scj1' && contentSchema === expectedFacts).length !== 1) {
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
}): Artifact | null {
  const root = join(input.operationsRoot, input.operationId);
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
  const expectedRoot = join(input.operationsRoot, input.operationId);
  if (input.descriptor.root !== expectedRoot || input.descriptor.manifestPath !== join(expectedRoot, 'manifest.scj1')) {
    throw invalid('artifact paths are not bound to the operation root');
  }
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
  parseFacts(expectedRoot, entries, input.operationId, input.kind);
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
    if (!(error instanceof LifecycleOperationArtifactInvalid)) throw error;
    try {
      lstatSync(input.descriptor.manifestPath);
      const factsPath = join(input.descriptor.root, 'facts.scj1');
      try {
        lstatSync(factsPath);
      } catch (factsError) {
        if ((factsError as NodeJS.ErrnoException).code === 'ENOENT') return 'CLEANING';
        throw factsError;
      }
      throw error;
    } catch (manifestError) {
      if ((manifestError as NodeJS.ErrnoException).code !== 'ENOENT') throw manifestError;
      const root = ownerOnlyDirectoryIdentity(input.descriptor.root, invalid);
      if (secureNativeFiles.ownerOnlyDirectoryEntries(root.path, 1).length === 0) return 'CLEANING';
      throw error;
    }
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

/** Deletes only a fully attested immutable artifact root, deepest objects first. */
export function removeLifecycleOperationArtifact(input: {
  readonly descriptor: Artifact;
  readonly operationId: string;
  readonly kind: Operation['kind'];
  readonly operationsRoot: string;
}): void {
  try {
    lstatSync(input.descriptor.root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (
    input.descriptor.root !== join(input.operationsRoot, input.operationId) ||
    input.descriptor.manifestPath !== join(input.descriptor.root, 'manifest.scj1')
  ) {
    throw invalid('artifact paths are not bound to the operation root');
  }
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
