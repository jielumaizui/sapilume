import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { parsePortableArchiveCutDescriptor } from '../modules/data-lifecycle/portable-archive-cut.js';
import { PORTABLE_ARCHIVE_MAX_BYTES } from '../modules/data-lifecycle/portable-archive-limits.js';
import type { PortableArchiveOperationStore, PortableArchiveOperationView } from '../modules/data-lifecycle/portable-archive-operation-contract.js';
import type { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import type { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { portableArchiveInvalid } from './portable-archive-errors.js';
import type { PortableArchiveCryptoPolicy } from './portable-archive-format.js';
import type { PortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';
import type { PortableArchiveCut } from './portable-archive-semantic.js';
import type { PortableOwnerId } from './portable-owner-records.js';

export interface PortableArchiveOwnerPreview {
  readonly ownerId: PortableOwnerId;
  readonly recordCount: number;
  readonly contentRefCount: number;
  readonly logicalBytes: number;
}

export interface PortableArchiveCutPreview {
  readonly operationId: string;
  readonly userId: string;
  readonly cutCreatedAtMs: number;
  readonly expiresAtMs: number;
  readonly cutDescriptorSha256: string;
  readonly snapshotSha256: string;
  readonly snapshotBytes: number;
  readonly pinCount: number;
  readonly pinDigest: string;
  readonly databaseSchemaVersion: number;
  readonly restoreEpoch: number;
  readonly ownerRecordCount: number;
  readonly ownerRecordBytes: number;
  readonly contentBytes: number;
  readonly totalItems: number;
  readonly totalBytes: number;
  readonly owners: readonly PortableArchiveOwnerPreview[];
}

/** Safe durable state projection for the loopback/UI consumer. */
export interface PortableArchiveOperationStatus {
  readonly operationId: string;
  readonly cutDigest: string | null;
  readonly state: PortableArchiveOperationView['state'];
  readonly completedItems: number;
  readonly totalItems: number;
  readonly completedBytes: number;
  readonly totalBytes: number;
  readonly cleanupState: PortableArchiveOperationView['cleanupState'];
  readonly failureCode: string | null;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly updatedAtMs: number;
  readonly completedAtMs: number | null;
  readonly archive: {
    readonly sha256: string;
    readonly bytes: number;
  } | null;
}

export interface PortableArchiveExportInput {
  readonly operationId: string;
  readonly passphrase: string;
  readonly destinationPath: string;
  readonly nowMs: number;
  readonly signal?: AbortSignal | undefined;
}

export interface PortableArchiveExportCoordinatorDependencies {
  readonly liveDatabase: SqliteDatabase;
  readonly operationStore: PortableArchiveOperationStore;
  readonly admissionGate: ApplicationAdmissionGate;
  readonly durableWorkRunner: DurableWorkRunner;
  readonly dataDir: string;
  readonly sqliteBusyTimeoutMs: number;
  readonly nowMs: () => number;
  readonly cryptoPolicy?: PortableArchiveCryptoPolicy | undefined;
  readonly platformPolicy?: PortableArchivePlatformPolicy | undefined;
}

export interface PortableArchivePreviewInput {
  readonly nowMs: number;
  readonly expiresAtMs: number;
  readonly userId?: string | undefined;
  readonly operationId?: string | undefined;
  /** Reuses the current HTTP mutation lease; direct callers acquire their own short lease. */
  readonly runMutationExclusive?: ((operation: () => Promise<void>) => Promise<void>) | undefined;
}

export interface PortableArchiveStartInput {
  readonly userId: string;
  readonly operationId: string;
  readonly passphrase: string;
  readonly destinationPath: string;
  readonly nowMs: number;
}

export function invalid(detail: string): Error {
  return portableArchiveInvalid(detail);
}

export function schemaVersion(snapshot: SqliteDatabase): number {
  const metadata = snapshot.get<{ schema_family: string; payload_kind: string; schema_version: number }>(
    'SELECT schema_family, payload_kind, schema_version FROM sl_schema_metadata WHERE metadata_id = 1',
  );
  if (
    metadata === undefined ||
    metadata.schema_family !== 'sapilume-global-v1' ||
    metadata.payload_kind !== 'RUNTIME' ||
    !Number.isSafeInteger(metadata.schema_version) ||
    metadata.schema_version < 1
  )
    throw invalid('schema');
  return metadata.schema_version;
}

export function snapshotReservationBytes(database: SqliteDatabase): number {
  const pageSize = database.get<{ page_size: number }>('PRAGMA page_size')?.page_size;
  const pageCount = database.get<{ page_count: number }>('PRAGMA page_count')?.page_count;
  if (
    pageSize === undefined ||
    pageCount === undefined ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 512 ||
    !Number.isSafeInteger(pageCount) ||
    pageCount < 0
  )
    throw invalid('snapshot');
  const bytes = pageSize * Math.max(1, pageCount);
  if (!Number.isSafeInteger(bytes) || bytes > PORTABLE_ARCHIVE_MAX_BYTES) throw invalid('snapshot');
  return bytes;
}

export function cutFromOperation(operation: PortableArchiveOperationView): PortableArchiveCut {
  // The descriptor becomes immutable at CUT_READY and remains the same
  // operation-owned fact through ENCRYPTING and later recovery states. The
  // caller owns the state transition; this decoder owns only cut integrity.
  if (operation.cutDescriptorScj1 === null || operation.cutDescriptorSha256 === null) throw invalid('conflict');
  try {
    return parsePortableArchiveCutDescriptor({
      descriptor: operation.cutDescriptorScj1,
      expectedSha256: operation.cutDescriptorSha256,
      expectedOperationId: operation.operationId,
    });
  } catch {
    throw invalid('cut');
  }
}

export function operationStatus(operation: PortableArchiveOperationView): PortableArchiveOperationStatus {
  return {
    operationId: operation.operationId,
    cutDigest: operation.cutDescriptorSha256,
    state: operation.state,
    completedItems: operation.completedItems,
    totalItems: operation.totalItems,
    completedBytes: operation.completedBytes,
    totalBytes: operation.totalBytes,
    cleanupState: operation.cleanupState,
    failureCode: operation.failureReason,
    createdAtMs: operation.createdAtMs,
    expiresAtMs: operation.expiresAtMs,
    updatedAtMs: operation.updatedAtMs,
    completedAtMs: operation.completedAtMs,
    archive:
      operation.publishedFile === null
        ? null
        : {
            sha256: operation.publishedFile.publishedSha256,
            bytes: operation.publishedFile.publishedBytes,
          },
  };
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw invalid('cancelled');
}
