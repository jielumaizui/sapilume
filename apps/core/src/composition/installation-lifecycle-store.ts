import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  createUtf8RegularFileIfMissingOrExact,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
  replaceUtf8RegularFileNoFollow,
} from '@sapilume/agent-connector-bridge/safe-files';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { fsyncDirectory } from './fs-target-discipline.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import type {
  CurrentInstallationLifecyclePayload,
  InstallationLifecyclePayload,
  InstallationLifecyclePayloadV1,
  InstallationLifecyclePayloadV3,
} from './installation-lifecycle-contract.js';
import {
  InstallationLifecycleFileV1Schema,
  InstallationLifecycleFileV2Schema,
  InstallationLifecycleFileV3Schema,
  InstallationLifecyclePayloadSchema,
  InstallationLifecyclePayloadV3Schema,
  PackageUpgradeFactsV3Schema,
  PackageUpgradeFactsV4Schema,
  parseCurrentInstallationLifecyclePayload,
} from './installation-lifecycle-contract.js';
import {
  INSTALLATION_LIFECYCLE_MAX_COORDINATOR_BYTES,
  INSTALLATION_LIFECYCLE_MAX_FILE_BYTES,
  INSTALLATION_LIFECYCLE_MAX_LAUNCHER_BYTES,
  INSTALLATION_LIFECYCLE_MAX_OPERATION_BYTES,
  PACKAGE_UPGRADE_MAX_BACKUP_RECEIPT_BYTES,
  PACKAGE_UPGRADE_MAX_CANDIDATE_RECEIPT_BYTES,
  PACKAGE_UPGRADE_MAX_CANDIDATE_RECEIPTS_BYTES,
} from './installation-lifecycle-limits.js';
import { publishLifecycleOperationArtifact, readLifecycleOperationEntry, readLifecycleOperationFacts } from './lifecycle-operation-artifact.js';

export class InstallationLifecycleStoreInvalid extends Error {
  readonly code = 'INSTALLATION_LIFECYCLE_STORE_INVALID';

  constructor(detail: string) {
    super(`Sapilume installation lifecycle store is invalid: ${detail}`);
    this.name = 'InstallationLifecycleStoreInvalid';
  }
}

export class InstallationLifecycleStoreConflict extends Error {
  readonly code = 'INSTALLATION_LIFECYCLE_STORE_CONFLICT';

  constructor(
    readonly expectedRevision: number,
    readonly actualRevision: number | null,
  ) {
    super(`Sapilume installation lifecycle store revision conflict: expected ${expectedRevision}, actual ${actualRevision ?? 'absent'}`);
    this.name = 'InstallationLifecycleStoreConflict';
  }
}

const invalid = (detail: string): InstallationLifecycleStoreInvalid => new InstallationLifecycleStoreInvalid(detail);

function sha256(bytes: string): string {
  return createHash('sha256').update(Buffer.from(bytes, 'utf8')).digest('hex');
}

function assertBudgets(payload: InstallationLifecyclePayload | InstallationLifecyclePayloadV1 | InstallationLifecyclePayloadV3, fileBytes: string): void {
  const launcherBytes = canonicalJsonScj1(payload.launcherControl, invalid);
  const coordinatorBytes = canonicalJsonScj1(payload.coordinatorPayload, invalid);
  const currentOperation = payload.coordinatorPayload.currentOperation;
  const receiptBytes = payload.coordinatorPayload.terminalReceipts.map((receipt) => Buffer.byteLength(canonicalJsonScj1(receipt, invalid), 'utf8'));
  if (Buffer.byteLength(launcherBytes, 'utf8') > INSTALLATION_LIFECYCLE_MAX_LAUNCHER_BYTES) throw invalid('launcher control exceeds 192 KiB');
  if (Buffer.byteLength(coordinatorBytes, 'utf8') > INSTALLATION_LIFECYCLE_MAX_COORDINATOR_BYTES) throw invalid('coordinator payload exceeds 768 KiB');
  if (currentOperation !== null && Buffer.byteLength(canonicalJsonScj1(currentOperation, invalid), 'utf8') > INSTALLATION_LIFECYCLE_MAX_OPERATION_BYTES) {
    throw invalid('current operation exceeds 128 KiB');
  }
  if (currentOperation?.kind === 'PACKAGE_UPGRADE') {
    const backupReceipt = currentOperation.phasePayload.backupReceipt;
    const candidateReceipts = Object.values(currentOperation.phasePayload.candidateReceipts).filter(
      (receipt): receipt is NonNullable<typeof receipt> => receipt !== null,
    );
    if (backupReceipt !== null && Buffer.byteLength(canonicalJsonScj1(backupReceipt, invalid), 'utf8') > PACKAGE_UPGRADE_MAX_BACKUP_RECEIPT_BYTES) {
      throw invalid('package rollback receipt exceeds 16 KiB');
    }
    const candidateReceiptBytes = candidateReceipts.map((receipt) => Buffer.byteLength(canonicalJsonScj1(receipt, invalid), 'utf8'));
    if (
      candidateReceiptBytes.some((bytes) => bytes > PACKAGE_UPGRADE_MAX_CANDIDATE_RECEIPT_BYTES) ||
      candidateReceiptBytes.reduce((sum, bytes) => sum + bytes, 0) > PACKAGE_UPGRADE_MAX_CANDIDATE_RECEIPTS_BYTES
    ) {
      throw invalid('package candidate receipts exceed their 24/48 KiB budget');
    }
  }
  if (receiptBytes.some((bytes) => bytes > 8 * 1024) || receiptBytes.reduce((sum, bytes) => sum + bytes, 0) > 128 * 1024) {
    throw invalid('terminal receipts exceed their per-entry or cumulative budget');
  }
  if (Buffer.byteLength(fileBytes, 'utf8') > INSTALLATION_LIFECYCLE_MAX_FILE_BYTES) throw invalid('outer file exceeds 1 MiB');
}

const PACKAGE_PHASES = Object.freeze([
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
] as const);

function sameExact(left: unknown, right: unknown): boolean {
  return canonicalJsonScj1(left, invalid) === canonicalJsonScj1(right, invalid);
}

function assertPackageUpgradeTransition(current: InstallationLifecyclePayloadV3, next: InstallationLifecyclePayloadV3): void {
  const before = current.coordinatorPayload.currentOperation;
  const after = next.coordinatorPayload.currentOperation;
  const beforePackageState = {
    activePackageIdentity: current.coordinatorPayload.activePackageIdentity,
    packageHighwaters: current.coordinatorPayload.packageHighwaters,
    trustHighwater: current.coordinatorPayload.trustHighwater,
  };
  const afterPackageState = {
    activePackageIdentity: next.coordinatorPayload.activePackageIdentity,
    packageHighwaters: next.coordinatorPayload.packageHighwaters,
    trustHighwater: next.coordinatorPayload.trustHighwater,
  };

  if (before?.kind !== 'PACKAGE_UPGRADE') {
    if (after?.kind === 'PACKAGE_UPGRADE' && after.phasePayload.phase !== 'PREFLIGHT') {
      throw invalid('package operation must start at PREFLIGHT');
    }
    if (!sameExact(beforePackageState, afterPackageState)) {
      throw invalid('package state changed outside its lifecycle operation');
    }
    return;
  }

  if (after === null) {
    const terminal = next.coordinatorPayload.terminalReceipts.filter(
      ({ operationId, kind }) => operationId === before.operationId && kind === 'PACKAGE_UPGRADE',
    );
    if (terminal.length !== 1 || !sameExact(beforePackageState, afterPackageState)) {
      throw invalid('package operation terminal transition is incomplete or changed package state');
    }
    return;
  }
  if (after.kind !== 'PACKAGE_UPGRADE' || after.operationId !== before.operationId) {
    throw invalid('package operation identity changed before terminal receipt');
  }
  if (current.launcherControl.operationControl?.status === 'FAILED' && next.launcherControl.operationControl?.status === 'RUNNING') {
    throw invalid('failed package operation cannot return to RUNNING');
  }

  const beforePhase = before.phasePayload;
  const afterPhase = after.phasePayload;
  for (const field of ['baseStoreRevision', 'previousPairRef', 'packageIdentity', 'trustIdentity'] as const) {
    if (!sameExact(beforePhase[field], afterPhase[field])) throw invalid(`package operation ${field} changed`);
  }
  for (const field of ['targetPairRef', 'backupReceipt', 'operationArtifact', 'activationReceipt'] as const) {
    if (beforePhase[field] !== null && !sameExact(beforePhase[field], afterPhase[field])) {
      throw invalid(`package operation ${field} changed after publication`);
    }
  }
  for (const field of ['migrate', 'attest'] as const) {
    if (beforePhase.candidateReceipts[field] !== null && !sameExact(beforePhase.candidateReceipts[field], afterPhase.candidateReceipts[field])) {
      throw invalid(`package operation ${field} receipt changed after publication`);
    }
  }

  const beforeIndex = PACKAGE_PHASES.indexOf(beforePhase.phase);
  const afterIndex = PACKAGE_PHASES.indexOf(afterPhase.phase);
  const rollbackFinalization =
    afterPhase.phase === 'FINALIZING' &&
    next.launcherControl.operationControl?.status === 'ROLLED_BACK' &&
    (beforePhase.phase === 'ACTIVATING' || beforePhase.phase === 'RESTART_VERIFYING');
  if (afterIndex < beforeIndex || (afterIndex > beforeIndex + 1 && !rollbackFinalization)) {
    throw invalid('package operation phase regressed or skipped');
  }

  const activatesPackage =
    beforePhase.phase === 'RESTART_VERIFYING' &&
    afterPhase.phase === 'FINALIZING' &&
    afterPhase.activationReceipt !== null &&
    next.launcherControl.operationControl?.status === 'RUNNING';
  if (!activatesPackage && !sameExact(beforePackageState, afterPackageState)) {
    throw invalid('package state changed outside target FINALIZING CAS');
  }
  if (
    activatesPackage &&
    (!sameExact(afterPackageState.activePackageIdentity, afterPhase.packageIdentity) || !sameExact(afterPackageState.trustHighwater, afterPhase.trustIdentity))
  ) {
    throw invalid('target FINALIZING CAS did not bind package state to the operation');
  }
}

function lifecycleEnvelope(payload: InstallationLifecyclePayload | InstallationLifecyclePayloadV1 | InstallationLifecyclePayloadV3): {
  readonly fileBytes: string;
  readonly payloadSha256: string;
} {
  // Keep the payload at its actual envelope depth. The remaining envelope
  // fields have fixed SCJ1 order and scalar values, including the hex digest.
  const wrappedPayload = canonicalJsonScj1({ payload }, invalid);
  const payloadSha256 = sha256(wrappedPayload.slice('{"payload":'.length, -1));
  const fileBytes = `${wrappedPayload.slice(0, -1)},"payloadSha256":"${payloadSha256}","schema":"INSTALLATION_LIFECYCLE_FILE_V1","schemaVersion":1}`;
  return { fileBytes, payloadSha256 };
}

function encode(payloadInput: InstallationLifecyclePayload): string {
  const parsed = InstallationLifecyclePayloadSchema.safeParse(payloadInput);
  if (!parsed.success) throw invalid(`payload contract failed: ${parsed.error.issues[0]?.message ?? 'unknown issue'}`);
  const payload = parsed.data;
  const { fileBytes } = lifecycleEnvelope(payload);
  assertBudgets(payload, fileBytes);
  return fileBytes;
}

function decode(content: string): InstallationLifecyclePayload {
  return decodeV2Envelope(content, parseCanonicalJsonScj1(content, invalid, { maximumBytes: INSTALLATION_LIFECYCLE_MAX_FILE_BYTES }));
}

function decodeV2Envelope(content: string, envelope: unknown): InstallationLifecyclePayload {
  const parsed = InstallationLifecycleFileV2Schema.safeParse(envelope);
  if (!parsed.success) throw invalid(`v2 file contract failed: ${parsed.error.issues[0]?.message ?? 'unknown issue'}`);
  const { fileBytes, payloadSha256 } = lifecycleEnvelope(parsed.data.payload);
  if (payloadSha256 !== parsed.data.payloadSha256) throw invalid('payload digest does not match exact SCJ1 bytes');
  assertBudgets(parsed.data.payload, fileBytes);
  if (fileBytes !== content) throw invalid('file bytes are not the exact lifecycle encoding');
  return parsed.data.payload;
}

function encodeV3(payloadInput: InstallationLifecyclePayloadV3): string {
  const parsed = InstallationLifecyclePayloadV3Schema.safeParse(payloadInput);
  if (!parsed.success) throw invalid(`v3 payload contract failed: ${parsed.error.issues[0]?.message ?? 'unknown issue'}`);
  const payload = parsed.data;
  const { fileBytes } = lifecycleEnvelope(payload);
  assertBudgets(payload, fileBytes);
  return fileBytes;
}

function decodeV3(content: string): InstallationLifecyclePayloadV3 {
  return decodeV3Envelope(content, parseCanonicalJsonScj1(content, invalid, { maximumBytes: INSTALLATION_LIFECYCLE_MAX_FILE_BYTES }));
}

function decodeV3Envelope(content: string, envelope: unknown): InstallationLifecyclePayloadV3 {
  const parsed = InstallationLifecycleFileV3Schema.safeParse(envelope);
  if (!parsed.success) throw invalid(`v3 file contract failed: ${parsed.error.issues[0]?.message ?? 'unknown issue'}`);
  const { fileBytes, payloadSha256 } = lifecycleEnvelope(parsed.data.payload);
  if (payloadSha256 !== parsed.data.payloadSha256) throw invalid('v3 payload digest does not match exact SCJ1 bytes');
  assertBudgets(parsed.data.payload, fileBytes);
  if (fileBytes !== content) throw invalid('file bytes are not the exact v3 lifecycle encoding');
  return parsed.data.payload;
}

function decodeV1(content: string): InstallationLifecyclePayloadV1 {
  const parsedScj1 = parseCanonicalJsonScj1(content, invalid, { maximumBytes: INSTALLATION_LIFECYCLE_MAX_FILE_BYTES });
  const parsed = InstallationLifecycleFileV1Schema.safeParse(parsedScj1);
  if (!parsed.success) throw invalid(`v1 file contract failed: ${parsed.error.issues[0]?.message ?? 'unknown issue'}`);
  const { fileBytes: exact, payloadSha256 } = lifecycleEnvelope(parsed.data.payload);
  if (payloadSha256 !== parsed.data.payloadSha256) throw invalid('v1 payload digest does not match exact SCJ1 bytes');
  if (exact !== content) throw invalid('v1 file bytes are not the exact lifecycle encoding');
  assertBudgets(parsed.data.payload, exact);
  return parsed.data.payload;
}

function decodeCurrent(content: string): InstallationLifecyclePayload | InstallationLifecyclePayloadV3 {
  const envelope = parseCanonicalJsonScj1(content, invalid, { maximumBytes: INSTALLATION_LIFECYCLE_MAX_FILE_BYTES });
  if (
    typeof envelope !== 'object' ||
    envelope === null ||
    !('payload' in envelope) ||
    typeof envelope.payload !== 'object' ||
    envelope.payload === null ||
    !('storeVersion' in envelope.payload)
  ) {
    throw invalid('current lifecycle envelope has no store version');
  }
  if (envelope.payload.storeVersion === 3) return decodeV3Envelope(content, envelope);
  if (envelope.payload.storeVersion === 2) return decodeV2Envelope(content, envelope);
  throw invalid('current lifecycle store version is unsupported');
}

/**
 * The sole SQLite-external installation lifecycle file owner. Callers must
 * hold the shared installation lifecycle lock for create/CAS; the store owns
 * exact parsing, revision monotonicity and durable no-follow replacement.
 */
export class InstallationLifecycleStore {
  constructor(readonly path: string) {}

  /** Reads the current durable lifecycle generation. v1 is migration-only. */
  read(): CurrentInstallationLifecyclePayload | null {
    let content: string;
    try {
      content = readUtf8RegularFileNoFollow(this.path, INSTALLATION_LIFECYCLE_MAX_FILE_BYTES).content;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw invalid(error instanceof Error ? error.message : String(error));
    }
    return decodeCurrent(content);
  }

  readV3(): InstallationLifecyclePayloadV3 | null {
    try {
      return decodeV3(readUtf8RegularFileNoFollow(this.path, INSTALLATION_LIFECYCLE_MAX_FILE_BYTES).content);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      if (error instanceof InstallationLifecycleStoreInvalid) throw error;
      throw invalid(error instanceof Error ? error.message : String(error));
    }
  }

  /** Exact v1/v2 read used only before D's one-time activation migration. */
  readBeforePortableRestore(): InstallationLifecyclePayloadV1 | InstallationLifecyclePayload | null {
    let content: string;
    try {
      content = readUtf8RegularFileNoFollow(this.path, INSTALLATION_LIFECYCLE_MAX_FILE_BYTES).content;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try {
      return decode(content);
    } catch (currentError) {
      try {
        return decodeV1(content);
      } catch {
        throw currentError;
      }
    }
  }

  private requireBaton(baton: InstallationLifecycleLockBaton): void {
    if (!baton.isHeld() || realpathSync.native(dirname(this.path)) !== baton.dataDir) {
      throw invalid('write requires the matching held lifecycle lock baton');
    }
  }

  create(payload: InstallationLifecyclePayload, baton: InstallationLifecycleLockBaton): InstallationLifecyclePayload {
    this.requireBaton(baton);
    if (payload.launcherControl.storeRevision !== 0) throw invalid('initial store revision must be zero');
    const bytes = encode(payload);
    if (!createUtf8RegularFileIfMissingOrExact(this.path, bytes))
      throw new InstallationLifecycleStoreConflict(0, this.read()?.launcherControl.storeRevision ?? null);
    fsyncDirectory(dirname(this.path));
    const reopened = this.read();
    if (reopened === null || reopened.storeVersion !== 2) throw invalid('created v2 store did not reopen exactly');
    return reopened;
  }

  compareAndSwap(
    expectedRevision: number,
    baton: InstallationLifecycleLockBaton,
    update: (current: CurrentInstallationLifecyclePayload) => unknown,
  ): CurrentInstallationLifecyclePayload {
    this.requireBaton(baton);
    const current = this.read();
    if (current === null || current.launcherControl.storeRevision !== expectedRevision) {
      throw new InstallationLifecycleStoreConflict(expectedRevision, current?.launcherControl.storeRevision ?? null);
    }
    const proposed = update(current);
    const next = parseCurrentInstallationLifecyclePayload(proposed);
    if (next.launcherControl.storeRevision !== expectedRevision + 1) throw invalid('CAS must advance store revision exactly once');
    if (next.storeVersion !== current.storeVersion) throw invalid('CAS cannot change lifecycle store version');
    if (current.storeVersion === 3) {
      if (next.storeVersion !== 3) throw invalid('CAS cannot downgrade lifecycle store version');
      assertPackageUpgradeTransition(current, next);
    }
    const bytes = next.storeVersion === 3 ? encodeV3(next) : encode(next);
    // The shared lifecycle lock makes the checked revision and native durable
    // replace one serialization point; independent reopen detects corruption.
    replaceUtf8RegularFileNoFollow(this.path, bytes);
    fsyncDirectory(dirname(this.path));
    const reopened = this.read();
    if (reopened === null || reopened.launcherControl.storeRevision !== expectedRevision + 1) {
      throw invalid('CAS publication did not reopen at the next revision');
    }
    return reopened;
  }

  compareAndSwapV3(
    expectedRevision: number,
    baton: InstallationLifecycleLockBaton,
    update: (current: InstallationLifecyclePayloadV3) => InstallationLifecyclePayloadV3,
  ): InstallationLifecyclePayloadV3 {
    this.requireBaton(baton);
    const current = this.readV3();
    if (current === null || current.launcherControl.storeRevision !== expectedRevision) {
      throw new InstallationLifecycleStoreConflict(expectedRevision, current?.launcherControl.storeRevision ?? null);
    }
    const next = update(current);
    if (next.launcherControl.storeRevision !== expectedRevision + 1) throw invalid('v3 CAS must advance store revision exactly once');
    assertPackageUpgradeTransition(current, next);
    replaceUtf8RegularFileNoFollow(this.path, encodeV3(next));
    fsyncDirectory(dirname(this.path));
    const reopened = this.readV3();
    if (reopened === null || reopened.launcherControl.storeRevision !== expectedRevision + 1) {
      throw invalid('v3 CAS publication did not reopen at the next revision');
    }
    return reopened;
  }

  /** Rebinds only authenticated Windows package facts; all operation progress is preserved. */
  migratePackageUpgradeFactsV3ToV4(
    expectedRevision: number,
    baton: InstallationLifecycleLockBaton,
    input: {
      readonly expectedArtifact: NonNullable<
        NonNullable<InstallationLifecyclePayloadV3['coordinatorPayload']['currentOperation']>['phasePayload']['operationArtifact']
      >;
      readonly targetInventory: Uint8Array;
    },
  ): InstallationLifecyclePayloadV3 {
    this.requireBaton(baton);
    const current = this.readV3();
    if (current === null || current.launcherControl.storeRevision !== expectedRevision) {
      throw new InstallationLifecycleStoreConflict(expectedRevision, current?.launcherControl.storeRevision ?? null);
    }
    const operation = current.coordinatorPayload.currentOperation;
    if (
      operation?.kind !== 'PACKAGE_UPGRADE' ||
      current.launcherControl.applicationBarrier.mode !== 'CLOSED' ||
      current.launcherControl.operationControl?.status !== 'ROLLED_BACK' ||
      operation.phasePayload.phase !== 'FINALIZING' ||
      current.launcherControl.installationState.mode !== 'ACTIVE' ||
      current.launcherControl.installationState.activePair.platform !== 'win32' ||
      sha256(canonicalJsonScj1(current.launcherControl.installationState.activePair, invalid)) !== operation.phasePayload.previousPairRef.pairSha256 ||
      operation.phasePayload.targetPairRef === null ||
      !sameExact(operation.phasePayload.operationArtifact, input.expectedArtifact)
    ) {
      throw invalid('package facts migration requires the exact rollback FINALIZING operation under its closed barrier');
    }
    const artifactInput = {
      descriptor: input.expectedArtifact,
      operationId: operation.operationId,
      kind: operation.kind,
      operationsRoot: current.coordinatorPayload.roots.operationsRoot,
    };
    const legacy = PackageUpgradeFactsV3Schema.parse(readLifecycleOperationFacts(artifactInput));
    if (
      legacy.targetPair.platform !== 'win32' ||
      input.expectedArtifact.rootIdentity.platform !== 'win32' ||
      sha256(canonicalJsonScj1(legacy.previousPair, invalid)) !== operation.phasePayload.previousPairRef.pairSha256 ||
      sha256(canonicalJsonScj1(legacy.targetPair, invalid)) !== operation.phasePayload.targetPairRef.pairSha256 ||
      !sameExact(legacy.packageIdentity, operation.phasePayload.packageIdentity) ||
      !sameExact(legacy.trustIdentity, operation.phasePayload.trustIdentity)
    ) {
      throw invalid('legacy package facts do not bind the same Windows operation');
    }
    const targetInventory = Buffer.from(input.targetInventory);
    const facts = PackageUpgradeFactsV4Schema.parse({
      ...legacy,
      schema: 'PACKAGE_UPGRADE_FACTS_V4',
      migrationSourceArtifact: input.expectedArtifact,
      targetExecutableInventoryRef: {
        path: 'target-executable-inventory.scj1',
        contentSchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
        bytes: targetInventory.length,
        sha256: createHash('sha256').update(targetInventory).digest('hex'),
      },
    });
    const previousInventory = readLifecycleOperationEntry({
      ...artifactInput,
      entryRef: legacy.previousExecutableInventoryRef,
      contentSchema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
    });
    const replacement = publishLifecycleOperationArtifact({
      operationId: operation.operationId,
      kind: operation.kind,
      operationsRoot: artifactInput.operationsRoot,
      platform: 'win32',
      entries: [
        { path: 'facts.scj1', contentSchema: facts.schema, content: Buffer.from(canonicalJsonScj1(facts, invalid), 'utf8') },
        { path: legacy.previousExecutableInventoryRef.path, contentSchema: legacy.previousExecutableInventoryRef.contentSchema, content: previousInventory },
        { path: facts.targetExecutableInventoryRef.path, contentSchema: facts.targetExecutableInventoryRef.contentSchema, content: targetInventory },
      ],
    });
    if (!sameExact(readLifecycleOperationFacts({ ...artifactInput, descriptor: replacement }), facts) || !sameExact(this.readV3(), current)) {
      throw invalid('package facts migration changed before its binding CAS');
    }
    const migrated = InstallationLifecyclePayloadV3Schema.parse({
      ...current,
      launcherControl: { ...current.launcherControl, storeRevision: expectedRevision + 1 },
      coordinatorPayload: {
        ...current.coordinatorPayload,
        currentOperation: { ...operation, phasePayload: { ...operation.phasePayload, operationArtifact: replacement } },
      },
    });
    replaceUtf8RegularFileNoFollow(this.path, encodeV3(migrated));
    fsyncDirectory(dirname(this.path));
    const reopened = this.readV3();
    if (!sameExact(reopened, migrated)) throw invalid('package facts migration did not reopen exactly');
    return migrated;
  }

  /** Strict one-time v1 → v2 CAS; v1 bytes remain untouched on every rejection. */
  migrateV1ToV2(expectedRevision: number, baton: InstallationLifecycleLockBaton): InstallationLifecyclePayload {
    this.requireBaton(baton);
    const content = readUtf8RegularFileNoFollow(this.path, INSTALLATION_LIFECYCLE_MAX_FILE_BYTES).content;
    const legacy = decodeV1(content);
    if (legacy.coordinatorPayload.currentOperation !== null || legacy.launcherControl.operationControl !== null) {
      throw invalid('v1 migration requires no current lifecycle operation');
    }
    if (legacy.launcherControl.storeRevision !== expectedRevision) {
      throw new InstallationLifecycleStoreConflict(expectedRevision, legacy.launcherControl.storeRevision);
    }
    const migrated = InstallationLifecyclePayloadSchema.parse({
      ...legacy,
      storeVersion: 2,
      launcherControl: {
        ...legacy.launcherControl,
        storeRevision: legacy.launcherControl.storeRevision + 1,
      },
      coordinatorPayload: {
        ...legacy.coordinatorPayload,
        schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V2',
      },
    });
    replaceUtf8RegularFileNoFollow(this.path, encode(migrated));
    fsyncDirectory(dirname(this.path));
    const reopened = this.read();
    if (reopened === null || reopened.storeVersion !== 2 || reopened.launcherControl.storeRevision !== legacy.launcherControl.storeRevision + 1) {
      throw invalid('v1 migration did not reopen at the next revision');
    }
    return reopened;
  }

  /** Strict one-time idle v2 → v3 CAS; no package operation has a second state owner. */
  migrateV2ToV3(expectedRevision: number, baton: InstallationLifecycleLockBaton): InstallationLifecyclePayloadV3 {
    this.requireBaton(baton);
    const content = readUtf8RegularFileNoFollow(this.path, INSTALLATION_LIFECYCLE_MAX_FILE_BYTES).content;
    const legacy = decode(content);
    if (legacy.coordinatorPayload.currentOperation !== null || legacy.launcherControl.operationControl !== null) {
      throw invalid('v2 migration requires no current lifecycle operation');
    }
    if (legacy.launcherControl.storeRevision !== expectedRevision) {
      throw new InstallationLifecycleStoreConflict(expectedRevision, legacy.launcherControl.storeRevision);
    }
    const migrated = InstallationLifecyclePayloadV3Schema.parse({
      ...legacy,
      storeVersion: 3,
      launcherControl: { ...legacy.launcherControl, storeRevision: expectedRevision + 1 },
      coordinatorPayload: {
        ...legacy.coordinatorPayload,
        schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V3',
        activePackageIdentity: null,
        packageHighwaters: [],
        trustHighwater: null,
      },
    });
    replaceUtf8RegularFileNoFollow(this.path, encodeV3(migrated));
    fsyncDirectory(dirname(this.path));
    const reopened = this.readV3();
    if (reopened === null || reopened.launcherControl.storeRevision !== expectedRevision + 1) {
      throw invalid('v2 migration did not reopen at the next revision');
    }
    return reopened;
  }

  /** Removes only the exact revision owned by a held lifecycle transaction. */
  removeExact(expectedRevision: number, baton: InstallationLifecycleLockBaton): void {
    this.requireBaton(baton);
    const current = this.read();
    if (current === null || current.launcherControl.storeRevision !== expectedRevision) {
      throw new InstallationLifecycleStoreConflict(expectedRevision, current?.launcherControl.storeRevision ?? null);
    }
    removeUtf8RegularFileIfExact(this.path, current.storeVersion === 3 ? encodeV3(current) : encode(current));
    fsyncDirectory(dirname(this.path));
    if (this.read() !== null) throw invalid('removed store remained present');
  }
}

export const installationLifecycleStoreCodec = Object.freeze({ encode, decode });
export const installationLifecycleStoreV3Codec = Object.freeze({ encode: encodeV3, decode: decodeV3 });
