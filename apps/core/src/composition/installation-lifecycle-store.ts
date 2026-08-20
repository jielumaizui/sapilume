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
  InstallationLifecyclePayload,
  InstallationLifecyclePayloadV1,
} from './installation-lifecycle-contract.js';
import {
  InstallationLifecycleFileV1Schema,
  InstallationLifecycleFileV2Schema,
  InstallationLifecyclePayloadSchema,
} from './installation-lifecycle-contract.js';
import {
  INSTALLATION_LIFECYCLE_MAX_COORDINATOR_BYTES,
  INSTALLATION_LIFECYCLE_MAX_FILE_BYTES,
  INSTALLATION_LIFECYCLE_MAX_LAUNCHER_BYTES,
  INSTALLATION_LIFECYCLE_MAX_OPERATION_BYTES,
} from './installation-lifecycle-limits.js';

export class InstallationLifecycleStoreInvalid extends Error {
  readonly code = 'INSTALLATION_LIFECYCLE_STORE_INVALID';

  constructor(detail: string) {
    super(`Sapilume installation lifecycle store is invalid: ${detail}`);
    this.name = 'InstallationLifecycleStoreInvalid';
  }
}

export class InstallationLifecycleStoreConflict extends Error {
  readonly code = 'INSTALLATION_LIFECYCLE_STORE_CONFLICT';

  constructor(readonly expectedRevision: number, readonly actualRevision: number | null) {
    super(`Sapilume installation lifecycle store revision conflict: expected ${expectedRevision}, actual ${actualRevision ?? 'absent'}`);
    this.name = 'InstallationLifecycleStoreConflict';
  }
}

const invalid = (detail: string): InstallationLifecycleStoreInvalid => new InstallationLifecycleStoreInvalid(detail);

function sha256(bytes: string): string {
  return createHash('sha256').update(Buffer.from(bytes, 'utf8')).digest('hex');
}

function assertBudgets(
  payload: InstallationLifecyclePayload | InstallationLifecyclePayloadV1,
  fileBytes: string,
): void {
  const launcherBytes = canonicalJsonScj1(payload.launcherControl, invalid);
  const coordinatorBytes = canonicalJsonScj1(payload.coordinatorPayload, invalid);
  const currentOperation = payload.coordinatorPayload.currentOperation;
  const receiptBytes = payload.coordinatorPayload.terminalReceipts.map(
    (receipt) => Buffer.byteLength(canonicalJsonScj1(receipt, invalid), 'utf8'),
  );
  if (Buffer.byteLength(launcherBytes, 'utf8') > INSTALLATION_LIFECYCLE_MAX_LAUNCHER_BYTES) throw invalid('launcher control exceeds 192 KiB');
  if (Buffer.byteLength(coordinatorBytes, 'utf8') > INSTALLATION_LIFECYCLE_MAX_COORDINATOR_BYTES) throw invalid('coordinator payload exceeds 768 KiB');
  if (currentOperation !== null
    && Buffer.byteLength(canonicalJsonScj1(currentOperation, invalid), 'utf8') > INSTALLATION_LIFECYCLE_MAX_OPERATION_BYTES) {
    throw invalid('current operation exceeds 128 KiB');
  }
  if (receiptBytes.some((bytes) => bytes > 8 * 1024) || receiptBytes.reduce((sum, bytes) => sum + bytes, 0) > 128 * 1024) {
    throw invalid('terminal receipts exceed their per-entry or cumulative budget');
  }
  if (Buffer.byteLength(fileBytes, 'utf8') > INSTALLATION_LIFECYCLE_MAX_FILE_BYTES) throw invalid('outer file exceeds 1 MiB');
}

function encode(payloadInput: InstallationLifecyclePayload): string {
  const parsed = InstallationLifecyclePayloadSchema.safeParse(payloadInput);
  if (!parsed.success) throw invalid(`payload contract failed: ${parsed.error.issues[0]?.message ?? 'unknown issue'}`);
  const payload = parsed.data;
  const payloadBytes = canonicalJsonScj1(payload, invalid);
  const fileBytes = canonicalJsonScj1({
    schema: 'INSTALLATION_LIFECYCLE_FILE_V1',
    schemaVersion: 1,
    payload,
    payloadSha256: sha256(payloadBytes),
  }, invalid);
  assertBudgets(payload, fileBytes);
  return fileBytes;
}

function decode(content: string): InstallationLifecyclePayload {
  const parsedScj1 = parseCanonicalJsonScj1(content, invalid, { maximumBytes: INSTALLATION_LIFECYCLE_MAX_FILE_BYTES });
  const parsed = InstallationLifecycleFileV2Schema.safeParse(parsedScj1);
  if (!parsed.success) throw invalid(`file contract failed: ${parsed.error.issues[0]?.message ?? 'unknown issue'}`);
  const payloadBytes = canonicalJsonScj1(parsed.data.payload, invalid);
  if (sha256(payloadBytes) !== parsed.data.payloadSha256) throw invalid('payload digest does not match exact SCJ1 bytes');
  // Re-encoding is the one combined nested-budget and exact-envelope proof.
  if (encode(parsed.data.payload) !== content) throw invalid('file bytes are not the exact lifecycle encoding');
  return parsed.data.payload;
}

function decodeV1(content: string): InstallationLifecyclePayloadV1 {
  const parsedScj1 = parseCanonicalJsonScj1(content, invalid, { maximumBytes: INSTALLATION_LIFECYCLE_MAX_FILE_BYTES });
  const parsed = InstallationLifecycleFileV1Schema.safeParse(parsedScj1);
  if (!parsed.success) throw invalid(`v1 file contract failed: ${parsed.error.issues[0]?.message ?? 'unknown issue'}`);
  const payloadBytes = canonicalJsonScj1(parsed.data.payload, invalid);
  if (sha256(payloadBytes) !== parsed.data.payloadSha256) throw invalid('v1 payload digest does not match exact SCJ1 bytes');
  const exact = canonicalJsonScj1({
    schema: 'INSTALLATION_LIFECYCLE_FILE_V1',
    schemaVersion: 1,
    payload: parsed.data.payload,
    payloadSha256: parsed.data.payloadSha256,
  }, invalid);
  if (exact !== content) throw invalid('v1 file bytes are not the exact lifecycle encoding');
  assertBudgets(parsed.data.payload, exact);
  return parsed.data.payload;
}

/**
 * The sole SQLite-external installation lifecycle file owner. Callers must
 * hold the shared installation lifecycle lock for create/CAS; the store owns
 * exact parsing, revision monotonicity and durable no-follow replacement.
 */
export class InstallationLifecycleStore {
  constructor(readonly path: string) {}

  read(): InstallationLifecyclePayload | null {
    try {
      return decode(readUtf8RegularFileNoFollow(this.path, INSTALLATION_LIFECYCLE_MAX_FILE_BYTES).content);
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
      try { return decodeV1(content); } catch { throw currentError; }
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
    if (!createUtf8RegularFileIfMissingOrExact(this.path, bytes)) throw new InstallationLifecycleStoreConflict(0, this.read()?.launcherControl.storeRevision ?? null);
    fsyncDirectory(dirname(this.path));
    const reopened = this.read();
    if (reopened === null) throw invalid('created store is absent after publication');
    return reopened;
  }

  compareAndSwap(
    expectedRevision: number,
    baton: InstallationLifecycleLockBaton,
    update: (current: InstallationLifecyclePayload) => InstallationLifecyclePayload,
  ): InstallationLifecyclePayload {
    this.requireBaton(baton);
    const current = this.read();
    if (current === null || current.launcherControl.storeRevision !== expectedRevision) {
      throw new InstallationLifecycleStoreConflict(expectedRevision, current?.launcherControl.storeRevision ?? null);
    }
    const next = update(current);
    if (next.launcherControl.storeRevision !== expectedRevision + 1) throw invalid('CAS must advance store revision exactly once');
    const bytes = encode(next);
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
    if (reopened === null || reopened.launcherControl.storeRevision !== legacy.launcherControl.storeRevision + 1) {
      throw invalid('v1 migration did not reopen at the next revision');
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
    removeUtf8RegularFileIfExact(this.path, encode(current));
    fsyncDirectory(dirname(this.path));
    if (this.read() !== null) throw invalid('removed store remained present');
  }
}

export const installationLifecycleStoreCodec = Object.freeze({ encode, decode });
export const installationLifecycleStoreV1Codec = Object.freeze({ decode: decodeV1 });
