import { createHash, randomUUID } from 'node:crypto';

import { SqliteCognitionPortableExportRepository } from '../adapters/sqlite/cognition-portable-export-repository.js';
import { SqliteDataLifecyclePortableExportRepository } from '../adapters/sqlite/data-lifecycle-portable-export-repository.js';
import { openReadonlyDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqlitePortableArchiveRelationshipIndex } from '../adapters/sqlite/portable-archive-relationship-index.js';
import { SqliteSourceEvidencePortableExportRepository } from '../adapters/sqlite/source-evidence-portable-export-repository.js';
import { SqliteUserControlPortableExportRepository } from '../adapters/sqlite/user-control-portable-export-repository.js';
import type { PortableArchiveOperationStore, PortableArchiveOperationView, PortableContentPin } from '../modules/data-lifecycle/portable-archive-operation-contract.js';
import {
  PORTABLE_ARCHIVE_MAX_BYTES,
  PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS,
} from '../modules/data-lifecycle/portable-archive-limits.js';
import {
  createPortableArchiveCutDescriptor,
  createPortableSnapshotIdentity,
  parsePortableArchiveCutDescriptor,
  updatePortableContentPinDigest,
} from '../modules/data-lifecycle/portable-archive-cut.js';
import type { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import type { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import {
  createManagedDestination,
  createOwnerOnlyRegularFileWriter,
  ensureFreeSpace,
  portableTargetBinding,
  publishRegularFileNoFollow,
  readOwnerOnlyRegularFileChunks,
  reserveOwnerOnlyRegularFile,
  sameDirectory,
  unlinkRegularFileNoFollow,
  type RegularFileIdentity,
} from './fs-target-discipline.js';
import { PortableArchiveFileInventoryJournal } from './portable-archive-files.js';
import type { PortableArchiveCut, PortableArchiveLogicalItem } from './portable-archive-semantic.js';
import { portableArchiveWorstCaseBytes, writePortableArchive } from './portable-archive-writer.js';
import { readPortableArchive } from './portable-archive-reader.js';
import { isPortableArchivePassphrase } from './portable-archive-format.js';
import { freezePortableExportOrigins } from './portable-export-origins.js';
import {
  createPortableOwnerCodecs,
  type PortableOwnerId,
} from './portable-owner-records.js';
import { collectPortableOriginFacts } from './portable-owner-registry.js';
import { PortableArchiveExportError, portableArchiveInvalid } from './portable-archive-errors.js';
import {
  cleanupPortableScratchLeaf,
  createPortableScratchLeaf,
  openPortableScratchLeaf,
  verifyPortableScratchFiles,
  type PortableScratchLeaf,
} from './portable-scratch-discipline.js';
import {
  PORTABLE_ARCHIVE_RELATION_INDEX_LEAF_NAMES as RELATION_INDEX_LEAF_NAMES,
  PORTABLE_ARCHIVE_RELATION_INDEX_SIDECARS as RELATION_INDEX_SIDECARS,
  PORTABLE_ARCHIVE_SCRATCH_FILES as PORTABLE_SCRATCH_FILES,
  PORTABLE_ARCHIVE_SNAPSHOT_NAME as SNAPSHOT_NAME,
  PORTABLE_ARCHIVE_SNAPSHOT_SIDECARS as SNAPSHOT_SIDECARS,
  discardPortableArchiveRelationshipIndex as discardPortableRelationshipIndex,
  portableArchiveFileIdentityScj1 as identityScj1,
  portableArchiveFileSha256 as sha256File,
} from './portable-archive-operation-files.js';
import { PortableArchiveRecovery } from './portable-archive-recovery.js';

export { PortableArchiveExportError } from './portable-archive-errors.js';
const PIN_BATCH_SIZE = 1_000;
export const PORTABLE_ARCHIVE_PREVIEW_TTL_MS = 10 * 60 * 1000;
export { PORTABLE_ARCHIVE_MAX_BYTES } from '../modules/data-lifecycle/portable-archive-limits.js';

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

interface PortableArchiveExportInput {
  readonly operationId: string;
  readonly passphrase: string;
  readonly destinationPath: string;
  readonly nowMs: number;
  readonly signal?: AbortSignal | undefined;
}

function invalid(detail: string): Error {
  return portableArchiveInvalid(detail);
}

function schemaVersion(snapshot: SqliteDatabase): number {
  const metadata = snapshot.get<{ schema_family: string; payload_kind: string; schema_version: number }>(
    'SELECT schema_family, payload_kind, schema_version FROM sl_schema_metadata WHERE metadata_id = 1',
  );
  if (metadata === undefined || metadata.schema_family !== 'sapilume-global-v1' || metadata.payload_kind !== 'RUNTIME'
    || !Number.isSafeInteger(metadata.schema_version) || metadata.schema_version < 1) throw invalid('schema');
  return metadata.schema_version;
}

function snapshotReservationBytes(database: SqliteDatabase): number {
  const pageSize = database.get<{ page_size: number }>('PRAGMA page_size')?.page_size;
  const pageCount = database.get<{ page_count: number }>('PRAGMA page_count')?.page_count;
  if (pageSize === undefined || pageCount === undefined || !Number.isSafeInteger(pageSize) || pageSize < 512
    || !Number.isSafeInteger(pageCount) || pageCount < 0) throw invalid('snapshot');
  const bytes = pageSize * Math.max(1, pageCount);
  if (!Number.isSafeInteger(bytes) || bytes > PORTABLE_ARCHIVE_MAX_BYTES) throw invalid('snapshot');
  return bytes;
}

function cutFromOperation(operation: PortableArchiveOperationView): PortableArchiveCut {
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

function operationStatus(operation: PortableArchiveOperationView): PortableArchiveOperationStatus {
  return {
    operationId: operation.operationId,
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
    archive: operation.publishedFile === null ? null : {
      sha256: operation.publishedFile.publishedSha256,
      bytes: operation.publishedFile.publishedBytes,
    },
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw invalid('cancelled');
}

/**
 * The C export cut owner. It writes only DataLifecycle's operation/pin state;
 * all canonical data is read through four snapshot-only Module ports.
 */
export class PortableArchiveExportCoordinator {
  /**
   * Ephemeral executor leases only. Durable operation rows remain recovery
   * truth; this map prevents the local maintenance owner from treating a
   * live preview or export as a crashed process.
   */
  private readonly activeOperations = new Map<string, AbortController | null>();
  private readonly idleWaiters = new Set<() => void>();
  private readonly recovery: PortableArchiveRecovery;

  constructor(private readonly dependencies: {
    readonly liveDatabase: SqliteDatabase;
    readonly operationStore: PortableArchiveOperationStore;
    readonly admissionGate: ApplicationAdmissionGate;
    readonly durableWorkRunner: DurableWorkRunner;
    readonly dataDir: string;
    readonly sqliteBusyTimeoutMs: number;
    readonly nowMs: () => number;
  }) {
    this.recovery = new PortableArchiveRecovery({
      operationStore: dependencies.operationStore,
      admissionGate: dependencies.admissionGate,
      dataDir: dependencies.dataDir,
      isOperationActive: (operationId) => this.activeOperations.has(operationId),
    });
  }

  async createPreview(input: {
    readonly nowMs: number;
    readonly expiresAtMs: number;
    readonly userId?: string | undefined;
    readonly operationId?: string | undefined;
    /** Reuses the current HTTP mutation lease; direct callers acquire their own short lease. */
    readonly runMutationExclusive?: ((operation: () => Promise<void>) => Promise<void>) | undefined;
  }): Promise<PortableArchiveCutPreview> {
    if (!Number.isSafeInteger(input.nowMs) || input.nowMs < 0 || !Number.isSafeInteger(input.expiresAtMs) || input.expiresAtMs < input.nowMs) {
      throw invalid('time');
    }
    const operationId = input.operationId ?? randomUUID();
    const user = new SqliteUserControlPortableExportRepository(this.dependencies.liveDatabase).user();
    if (input.userId !== undefined && input.userId !== user.userId) throw invalid('user');
    this.dependencies.operationStore.createRequested({ operationId, userId: user.userId, createdAtMs: input.nowMs, expiresAtMs: input.expiresAtMs });
    this.activateOperation(operationId, null);
    let scratch: PortableScratchLeaf | null = null;
    try {
      // Bind the UUID before touching disk: recovery can then prove ownership
      // of a leaf created immediately before a process interruption.
      if (!this.dependencies.operationStore.beginPreparingCut(operationId, operationId, input.nowMs)) throw invalid('conflict');
      scratch = createPortableScratchLeaf(this.dependencies.dataDir, operationId, invalid);
      ensureFreeSpace(scratch.path, snapshotReservationBytes(this.dependencies.liveDatabase), invalid);
      const snapshotPath = reserveOwnerOnlyRegularFile({ parent: scratch.identity, leafName: SNAPSHOT_NAME, scratch: true, invalid }).path;
      await this.dependencies.liveDatabase.backup(snapshotPath);
      const reopenedScratch = openPortableScratchLeaf(this.dependencies.dataDir, operationId, invalid);
      if (!sameDirectory(reopenedScratch.root, scratch.root) || !sameDirectory(reopenedScratch.identity, scratch.identity)) {
        throw invalid('scratch');
      }
      const snapshotFile = verifyPortableScratchFiles({
        leaf: scratch,
        ownedLeafNames: SNAPSHOT_SIDECARS,
        requiredLeafNames: [SNAPSHOT_NAME],
        stabilizeLeafNames: SNAPSHOT_SIDECARS.slice(1),
        invalid,
      }).get(SNAPSHOT_NAME)!;
      const snapshotSha256 = await sha256File(snapshotFile);
      const persistedIdentity = createPortableSnapshotIdentity({
        dev: snapshotFile.dev.toString(),
        ino: snapshotFile.ino.toString(),
        mtimeNs: snapshotFile.mtimeNs.toString(),
        sha256: snapshotSha256,
        bytes: snapshotFile.size,
      });
      try {
        if (!this.dependencies.operationStore.recordSnapshotIdentity(operationId, persistedIdentity, input.nowMs)) throw invalid('conflict');
      } finally {
        persistedIdentity.fill(0);
      }
      const snapshot = openReadonlyDatabase(snapshotPath, this.dependencies.sqliteBusyTimeoutMs);
      try {
        const integrity = snapshot.get<{ integrity_check: string }>('PRAGMA integrity_check');
        if (integrity?.integrity_check !== 'ok') throw invalid('integrity');
        const databaseSchemaVersion = schemaVersion(snapshot);
        const userControl = new SqliteUserControlPortableExportRepository(snapshot);
        const dataLifecycle = new SqliteDataLifecyclePortableExportRepository(snapshot);
        const sourceEvidence = new SqliteSourceEvidencePortableExportRepository(snapshot);
        const cognition = new SqliteCognitionPortableExportRepository(snapshot);
        if (userControl.user().userId !== user.userId) throw invalid('user');
        const sources = { userControl, dataLifecycle, sourceEvidence, cognition };
        const codecs = createPortableOwnerCodecs();
        const aliasKey = Buffer.alloc(32);
        let ownerRecordCount = 0;
        let ownerRecordBytes = 0;
        const owners: PortableArchiveOwnerPreview[] = [];
        try {
          const origins = freezePortableExportOrigins({ originAliasKey: aliasKey, facts: collectPortableOriginFacts(codecs, sources) });
          for (const codec of codecs) {
            const estimate = codec.estimate(sources, origins);
            ownerRecordCount += estimate.recordCount;
            ownerRecordBytes += estimate.logicalBytes;
            owners.push({
              ownerId: codec.ownerId,
              recordCount: estimate.recordCount,
              contentRefCount: estimate.contentRefCount,
              logicalBytes: estimate.logicalBytes,
            });
          }
        } finally {
          aliasKey.fill(0);
        }
        if (!Number.isSafeInteger(ownerRecordCount) || !Number.isSafeInteger(ownerRecordBytes)
          || ownerRecordCount > PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS) throw invalid('estimate');
        const digest = createHash('sha256');
        const pins: PortableContentPin[] = [];
        let pinCount = 0;
        let contentBytes = 0;
        let previousContentId: string | null = null;
        for (const content of sourceEvidence.contentMetadata()) {
          if (!content.hasPayload) continue;
          if (previousContentId !== null && Buffer.compare(Buffer.from(content.contentId), Buffer.from(previousContentId)) <= 0) throw invalid('pins');
          const pin: PortableContentPin = {
            contentId: content.contentId,
            contentSha256: content.sha256,
            expectedBytes: content.byteLength,
            pinGeneration: 1,
          };
          updatePortableContentPinDigest(digest, pin);
          pinCount += 1;
          contentBytes += pin.expectedBytes;
          if (!Number.isSafeInteger(contentBytes) || ownerRecordCount + pinCount > PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS) throw invalid('estimate');
          pins.push(pin);
          if (pins.length === PIN_BATCH_SIZE) {
            if (this.dependencies.operationStore.insertPins(operationId, pins) !== pins.length) throw invalid('pins');
            pins.length = 0;
          }
          previousContentId = content.contentId;
        }
        if (pins.length > 0 && this.dependencies.operationStore.insertPins(operationId, pins) !== pins.length) throw invalid('pins');
        const pinDigest = digest.digest('hex');
        const restoreEpoch = dataLifecycle.restoreEpoch().restoreEpoch;
        const totalItems = ownerRecordCount + pinCount;
        const totalBytes = ownerRecordBytes + contentBytes;
        if (!Number.isSafeInteger(pinCount) || !Number.isSafeInteger(contentBytes) || !Number.isSafeInteger(totalItems)
          || !Number.isSafeInteger(totalBytes) || totalItems > PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS) throw invalid('estimate');
        // The SAPPA01 format owner is the only capacity estimator.  Reject
        // impossible cuts before a user can confirm a preview and before the
        // archive writer sees any public prefix.
        portableArchiveWorstCaseBytes({ logicalItems: totalItems, logicalBytes: totalBytes });
        const descriptor = createPortableArchiveCutDescriptor({
          cutCreatedAtMs: input.nowMs,
          databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: databaseSchemaVersion },
          operationId,
          pinCount,
          pinDigest,
          restoreEpoch,
          snapshotBytes: snapshotFile.size,
          snapshotSha256,
        });
        const descriptorSha256 = createHash('sha256').update(descriptor).digest('hex');
        if (!this.dependencies.operationStore.stageCut({
          operationId,
          cutDescriptorScj1: descriptor,
          cutDescriptorSha256: descriptorSha256,
          totalItems,
          totalBytes,
          nowMs: input.nowMs,
        })) throw invalid('conflict');
        const commitCut = async (): Promise<void> => {
          await this.dependencies.durableWorkRunner.withClaimsSuspended(async () => {
            if (!this.dependencies.operationStore.markCutReady(operationId, input.nowMs)) throw invalid('conflict');
          });
        };
        try {
          if (input.runMutationExclusive !== undefined) {
            await input.runMutationExclusive(commitCut);
          } else {
            const leaseId = `portable-cut:${operationId}`;
            await this.dependencies.admissionGate.enter(leaseId, 'MUTATION');
            try {
              await this.dependencies.admissionGate.runExclusive(leaseId, 'MUTATION', commitCut);
            } finally {
              this.dependencies.admissionGate.leave(leaseId);
            }
          }
        } finally {
          descriptor.fill(0);
        }
        return {
          operationId,
          userId: user.userId,
          cutCreatedAtMs: input.nowMs,
          expiresAtMs: input.expiresAtMs,
          cutDescriptorSha256: descriptorSha256,
          snapshotSha256,
          snapshotBytes: snapshotFile.size,
          pinCount,
          pinDigest,
          databaseSchemaVersion,
          restoreEpoch,
          ownerRecordCount,
          ownerRecordBytes,
          contentBytes,
          totalItems,
          totalBytes,
          owners,
        };
      } finally {
        snapshot.close();
      }
    } catch (error) {
      this.recovery.failAndCleanup(operationId, input.nowMs, scratch);
      if (error instanceof PortableArchiveExportError) throw error;
      throw invalid('snapshot');
    } finally {
      this.deactivateOperation(operationId);
    }
  }

  async export(input: PortableArchiveExportInput): Promise<{ readonly sha256: string; readonly bytes: number }> {
    // Route validation is deliberately duplicated at this public composition
    // boundary: direct callers must not create a public staging prefix before
    // the SAPPA01 passphrase admission has succeeded.
    if (!isPortableArchivePassphrase(input.passphrase)) throw invalid('passphrase');
    const leaseId = `portable-export:${input.operationId}`;
    await this.dependencies.admissionGate.enter(leaseId, 'MUTATION', input.signal);
    const controller = new AbortController();
    const relayAbort = (): void => controller.abort();
    if (input.signal?.aborted) controller.abort();
    else input.signal?.addEventListener('abort', relayAbort, { once: true });
    let active = false;
    try {
      this.activateOperation(input.operationId, controller);
      active = true;
      return await this.exportWithLease({ ...input, signal: controller.signal }, false);
    } finally {
      if (active) this.deactivateOperation(input.operationId);
      input.signal?.removeEventListener('abort', relayAbort);
      this.dependencies.admissionGate.leave(leaseId);
    }
  }

  private async exportWithLease(
    input: PortableArchiveExportInput,
    alreadyEncrypting: boolean,
  ): Promise<{ readonly sha256: string; readonly bytes: number }> {
    const operation = this.dependencies.operationStore.find(input.operationId);
    if (operation === null) throw invalid('conflict');
    const cut = cutFromOperation(operation);
    if (alreadyEncrypting ? operation.state !== 'ENCRYPTING' : !this.dependencies.operationStore.beginEncrypting(input.operationId, input.nowMs)) {
      throw invalid('conflict');
    }
    let scratch: PortableScratchLeaf | null = null;
    let stagingWriter: ReturnType<typeof createOwnerOnlyRegularFileWriter> | null = null;
    let writeInventory: PortableArchiveFileInventoryJournal | null = null;
    let verifyInventory: PortableArchiveFileInventoryJournal | null = null;
    let writeRelationships: SqlitePortableArchiveRelationshipIndex | null = null;
    let verifyRelationships: SqlitePortableArchiveRelationshipIndex | null = null;
    let staged: RegularFileIdentity | null = null;
    let publishingStarted = false;
    try {
      throwIfAborted(input.signal);
      scratch = openPortableScratchLeaf(this.dependencies.dataDir, input.operationId, invalid);
      const snapshot = verifyPortableScratchFiles({
        leaf: scratch,
        ownedLeafNames: SNAPSHOT_SIDECARS,
        requiredLeafNames: [SNAPSHOT_NAME],
        stabilizeLeafNames: SNAPSHOT_SIDECARS.slice(1),
        invalid,
      }).get(SNAPSHOT_NAME)!;
      if (snapshot.size !== cut.snapshotBytes || await sha256File(snapshot) !== cut.snapshotSha256) throw invalid('snapshot');
      throwIfAborted(input.signal);
      const destination = createManagedDestination({
        dataDir: this.dependencies.dataDir,
        requested: input.destinationPath,
        defaultPath: () => input.destinationPath,
        invalid,
        requiredExtension: '.sappa',
      });
      ensureFreeSpace(destination.parent.path, portableArchiveWorstCaseBytes({
        logicalItems: operation.totalItems,
        logicalBytes: operation.totalBytes,
      }), invalid);
      // Persist the final-parent binding before the deterministic external
      // staging leaf exists.  Recovery can now release an interrupted write
      // without ever guessing a user-visible path.
      const initialTarget = portableTargetBinding(destination, invalid);
      try {
        if (!this.dependencies.operationStore.recordTargetBinding(input.operationId, {
          targetParentIdentityScj1: initialTarget.parentIdentityScj1,
          targetLeafName: initialTarget.leafName,
          targetPathToken: initialTarget.pathToken,
        }, this.nowMs())) {
          throw invalid('conflict');
        }
      } finally {
        initialTarget.parentIdentityScj1.fill(0);
      }
      const stagingLeafName = `.sapilume-${input.operationId}.sappa-staging`;
      if (Buffer.byteLength(stagingLeafName, 'utf8') > 255) throw invalid('staging');
      const writer = createOwnerOnlyRegularFileWriter({ parent: destination.parent, leafName: stagingLeafName, invalid });
      stagingWriter = writer;
      const writerInventory = new PortableArchiveFileInventoryJournal(scratch, invalid, 'write');
      writeInventory = writerInventory;
      const writeRelationshipFile = reserveOwnerOnlyRegularFile({
        parent: scratch.identity,
        leafName: RELATION_INDEX_LEAF_NAMES[0],
        scratch: true,
        invalid,
      });
      writeRelationships = SqlitePortableArchiveRelationshipIndex.open({
        path: writeRelationshipFile.path,
        busyTimeoutMs: this.dependencies.sqliteBusyTimeoutMs,
        fail: () => { throw invalid('relationships'); },
      });
      const snapshotDatabase = openReadonlyDatabase(snapshot.path, this.dependencies.sqliteBusyTimeoutMs);
      try {
        const userControl = new SqliteUserControlPortableExportRepository(snapshotDatabase);
        const dataLifecycle = new SqliteDataLifecyclePortableExportRepository(snapshotDatabase);
        const sourceEvidence = new SqliteSourceEvidencePortableExportRepository(snapshotDatabase);
        const cognition = new SqliteCognitionPortableExportRepository(snapshotDatabase);
        const sources = { userControl, dataLifecycle, sourceEvidence, cognition };
        const codecs = createPortableOwnerCodecs();
        const receipt = await writePortableArchive({
          passphrase: input.passphrase,
          write: writer.write,
          relationships: writeRelationships,
          signal: input.signal,
          prepare: (context) => {
            const origins = freezePortableExportOrigins({ originAliasKey: context.originAliasKey, facts: collectPortableOriginFacts(codecs, sources) });
            const owners = codecs.map((codec) => ({
              ownerId: codec.ownerId,
              ownerOrdinal: codec.ownerOrdinal,
              segmentVersion: codec.segmentVersion,
              criticality: codec.criticality,
              estimate: codec.estimate(sources, origins),
            }));
            const platform = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : null;
            const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : null;
            if (platform === null || arch === null) throw invalid('platform');
            return {
              owners,
              items: async function* (): AsyncIterable<PortableArchiveLogicalItem> {
                for (const codec of codecs) {
                  for (const record of codec.records(sources, origins)) yield { kind: 'OWNER_RECORD', record };
                }
                for (const content of sourceEvidence.contentMetadata()) {
                  if (!content.hasPayload) continue;
                  const chunks = sourceEvidence.contentPayloadChunks(content.contentId, content.byteLength);
                  if (chunks === null) throw invalid('content');
                  yield {
                    kind: 'CONTENT', contentId: content.contentId, byteLength: content.byteLength,
                    sha256: content.sha256, chunks,
                  };
                }
              },
              inventory: writerInventory,
              producer: { platform, arch },
              cut,
              connectorVersion: 14,
            };
          },
        });
        staged = writer.finish();
        if (staged.size !== receipt.bytesWritten) throw invalid('staging');
      } finally {
        snapshotDatabase.close();
      }
      writeRelationships.close();
      writeRelationships = null;
      discardPortableRelationshipIndex(writeRelationshipFile.path);
      if (!this.dependencies.operationStore.updateProgress({
        operationId: input.operationId,
        state: 'ENCRYPTING',
        completedItems: operation.totalItems,
        completedBytes: operation.totalBytes,
        nowMs: this.nowMs(),
      }) || !this.dependencies.operationStore.beginVerifying(input.operationId, this.nowMs())) throw invalid('conflict');
      const verifierInventory = new PortableArchiveFileInventoryJournal(scratch, invalid, 'verify');
      verifyInventory = verifierInventory;
      const verifyRelationshipFile = reserveOwnerOnlyRegularFile({
        parent: scratch.identity,
        leafName: RELATION_INDEX_LEAF_NAMES[1],
        scratch: true,
        invalid,
      });
      verifyRelationships = SqlitePortableArchiveRelationshipIndex.open({
        path: verifyRelationshipFile.path,
        busyTimeoutMs: this.dependencies.sqliteBusyTimeoutMs,
        fail: () => { throw invalid('relationships'); },
      });
      await readPortableArchive({
        chunks: readOwnerOnlyRegularFileChunks({ expected: staged, invalid }),
        passphrase: input.passphrase,
        inventory: verifierInventory,
        relationships: verifyRelationships,
        signal: input.signal,
      });
      verifyRelationships.close();
      verifyRelationships = null;
      discardPortableRelationshipIndex(verifyRelationshipFile.path);
      if (!this.dependencies.operationStore.updateProgress({
        operationId: input.operationId,
        state: 'VERIFYING',
        completedItems: operation.totalItems,
        completedBytes: operation.totalBytes,
        nowMs: this.nowMs(),
      })) throw invalid('conflict');
      throwIfAborted(input.signal);
      const sha256 = await sha256File(staged);
      const target = portableTargetBinding(destination, invalid);
      const stagingIdentity = identityScj1(staged);
      try {
        if (!this.dependencies.operationStore.recordPublishIntent(input.operationId, {
          targetParentIdentityScj1: target.parentIdentityScj1,
          targetLeafName: target.leafName,
          targetPathToken: target.pathToken,
          stagingIdentityScj1: stagingIdentity,
          expectedSha256: sha256,
          expectedBytes: staged.size,
        }, this.nowMs())) throw invalid('conflict');
      } finally {
        target.parentIdentityScj1.fill(0);
        stagingIdentity.fill(0);
      }
      if (!this.dependencies.operationStore.beginPublishing(input.operationId, this.nowMs())) throw invalid('conflict');
      publishingStarted = true;
      const publishedFile = publishRegularFileNoFollow({ stagingPath: staged.path, stagingIdentity: staged, destination, invalid });
      if (publishedFile.size !== staged.size || await sha256File(publishedFile, false) !== sha256) throw invalid('publish');
      const publishedIdentity = identityScj1(publishedFile);
      try {
        if (!this.dependencies.operationStore.recordPublishedFile(input.operationId, {
          publishedIdentityScj1: publishedIdentity, publishedSha256: sha256, publishedBytes: publishedFile.size,
        }, this.nowMs())) throw invalid('conflict');
      } finally {
        publishedIdentity.fill(0);
      }
      try {
        unlinkRegularFileNoFollow(staged.path, staged, invalid);
        cleanupPortableScratchLeaf({
          leaf: scratch,
          ownedLeafNames: PORTABLE_SCRATCH_FILES,
          stabilizeLeafNames: [...SNAPSHOT_SIDECARS.slice(1), ...RELATION_INDEX_SIDECARS],
          invalid,
        });
        const completedAtMs = this.nowMs();
        if (!this.dependencies.operationStore.markResourcesReleased(input.operationId, completedAtMs)
          || !this.dependencies.operationStore.complete(input.operationId, completedAtMs)) throw invalid('cleanup');
      } catch {
        this.dependencies.operationStore.markCleanupPending(input.operationId, this.nowMs());
        throw invalid('cleanup');
      }
      return { sha256, bytes: publishedFile.size };
    } catch (error) {
      writeRelationships?.close();
      verifyRelationships?.close();
      // Once PUBLISHING is durable, a physical no-replace link may already
      // exist even when the call that created or checked it throws.  Its exact
      // intent is the sole recovery authority; a generic failure cleanup must
      // never erase staging or manufacture a terminal receipt around it.
      if (publishingStarted) {
        const current = this.dependencies.operationStore.find(input.operationId);
        if (current !== null) {
          await this.recovery.recoverOperation(current, this.nowMs());
          const recovered = this.dependencies.operationStore.find(input.operationId);
          if (recovered?.state === 'COMPLETED' && recovered.publishedFile !== null) {
            return {
              sha256: recovered.publishedFile.publishedSha256,
              bytes: recovered.publishedFile.publishedBytes,
            };
          }
        }
        if (error instanceof PortableArchiveExportError) throw error;
        throw invalid('archive');
      }
      try { verifyInventory?.discard(); } catch { /* cleanup below records an unresolved owner path */ }
      try { writeInventory?.discard(); } catch { /* cleanup below records an unresolved owner path */ }
      try { stagingWriter?.discard(); } catch { /* a changed external leaf is never deleted by pathname */ }
      if (staged !== null) {
        try { unlinkRegularFileNoFollow(staged.path, staged, invalid); } catch { /* a changed external leaf is never deleted by pathname */ }
      }
      this.recovery.failAndCleanup(input.operationId, this.nowMs(), scratch);
      if (error instanceof PortableArchiveExportError) throw error;
      throw invalid('archive');
    }
  }

  status(input: { readonly userId: string; readonly operationId: string }): PortableArchiveOperationStatus | null {
    const operation = this.ownedOperation(input.userId, input.operationId);
    return operation === null ? null : operationStatus(operation);
  }

  async start(input: {
    readonly userId: string;
    readonly operationId: string;
    readonly passphrase: string;
    readonly destinationPath: string;
    readonly nowMs: number;
  }): Promise<PortableArchiveOperationStatus | null> {
    const operation = this.ownedOperation(input.userId, input.operationId);
    if (operation === null) return null;
    if (!isPortableArchivePassphrase(input.passphrase)) throw invalid('passphrase');
    if (operation.state === 'CUT_READY' && input.nowMs >= operation.expiresAtMs) {
      if (this.dependencies.operationStore.expire(operation.operationId, input.nowMs)) {
        const expired = this.dependencies.operationStore.find(operation.operationId);
        if (expired !== null) this.recovery.releaseResources(expired, input.nowMs);
      }
      const expired = this.dependencies.operationStore.find(operation.operationId);
      return expired === null ? null : operationStatus(expired);
    }
    if (operation.state !== 'CUT_READY' || this.activeOperations.has(operation.operationId)) throw invalid('conflict');
    const controller = new AbortController();
    const leaseId = `portable-export:${operation.operationId}`;
    await this.dependencies.admissionGate.enter(leaseId, 'MUTATION', controller.signal);
    try {
      if (!this.dependencies.operationStore.beginEncrypting(operation.operationId, input.nowMs)) throw invalid('conflict');
      this.activateOperation(operation.operationId, controller);
      void this.exportWithLease({
        operationId: operation.operationId,
        passphrase: input.passphrase,
        destinationPath: input.destinationPath,
        nowMs: input.nowMs,
        signal: controller.signal,
      }, true).catch(() => undefined).finally(() => {
        this.deactivateOperation(operation.operationId);
        this.dependencies.admissionGate.leave(leaseId);
      });
      const started = this.dependencies.operationStore.find(operation.operationId);
      return started === null ? null : operationStatus(started);
    } catch (error) {
      this.dependencies.admissionGate.leave(leaseId);
      throw error;
    }
  }

  cancel(input: {
    readonly userId: string;
    readonly operationId: string;
    readonly nowMs: number;
  }): PortableArchiveOperationStatus | null {
    const operation = this.ownedOperation(input.userId, input.operationId);
    if (operation === null) return null;
    if (!this.dependencies.operationStore.cancel(operation.operationId, input.nowMs)) return operationStatus(operation);
    this.activeOperations.get(operation.operationId)?.abort();
    if (!this.activeOperations.has(operation.operationId)) {
      const cancelled = this.dependencies.operationStore.find(operation.operationId);
      if (cancelled !== null) this.recovery.releaseResources(cancelled, input.nowMs);
    }
    const cancelled = this.dependencies.operationStore.find(operation.operationId);
    return cancelled === null ? null : operationStatus(cancelled);
  }

  async recover(nowMs: number): Promise<void> {
    await this.recovery.recover(nowMs);
  }

  /** Settles every DB-bound operation before SAPBK02 replaces its owning database. */
  async prepareForDatabaseReplacement(nowMs: number): Promise<void> {
    await this.recovery.prepareForDatabaseReplacement(nowMs);
  }

  startMaintenance(intervalMs: number): void {
    this.recovery.startMaintenance(intervalMs);
  }

  async stopMaintenance(): Promise<void> {
    await this.recovery.stopMaintenance();
  }

  /** Stops timers, aborts live executors and waits until no DB writer remains. */
  async stop(): Promise<void> {
    await this.stopMaintenance();
    for (const controller of this.activeOperations.values()) controller?.abort();
    if (this.activeOperations.size === 0) return;
    await new Promise<void>((resolve) => this.idleWaiters.add(resolve));
  }

  private nowMs(): number {
    const value = this.dependencies.nowMs();
    if (!Number.isSafeInteger(value) || value < 0) throw invalid('time');
    return value;
  }
  private ownedOperation(userId: string, operationId: string): PortableArchiveOperationView | null {
    const operation = this.dependencies.operationStore.find(operationId);
    return operation?.userId === userId ? operation : null;
  }

  private activateOperation(operationId: string, controller: AbortController | null): void {
    if (this.activeOperations.has(operationId)) throw invalid('conflict');
    this.activeOperations.set(operationId, controller);
  }

  private deactivateOperation(operationId: string): void {
    this.activeOperations.delete(operationId);
    if (this.activeOperations.size === 0) {
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
    }
  }
}
