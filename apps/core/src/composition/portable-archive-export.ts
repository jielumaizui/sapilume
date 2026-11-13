import { createHash, randomUUID } from 'node:crypto';
import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-contract';

import { SqliteCognitionPortableExportRepository } from '../adapters/sqlite/cognition-portable-export-repository.js';
import { SqliteDataLifecyclePortableExportRepository } from '../adapters/sqlite/data-lifecycle-portable-export-repository.js';
import { SqlitePortableArchiveRelationshipIndex } from '../adapters/sqlite/portable-archive-relationship-index.js';
import { SqliteSourceEvidencePortableExportRepository } from '../adapters/sqlite/source-evidence-portable-export-repository.js';
import { SqliteUserControlPortableExportRepository } from '../adapters/sqlite/user-control-portable-export-repository.js';
import {
  createPortableArchiveCutDescriptor,
  createPortableSnapshotIdentity,
  updatePortableContentPinDigest,
} from '../modules/data-lifecycle/portable-archive-cut.js';
import { PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS } from '../modules/data-lifecycle/portable-archive-limits.js';
import type { PortableArchiveOperationView, PortableContentPin } from '../modules/data-lifecycle/portable-archive-operation-contract.js';
import { openReadonlyDatabase } from './readonly-database-platform-policy.js';
import {
  createManagedDestination,
  createOwnerOnlyRegularFileWriter,
  ensureFreeSpace,
  portableTargetBinding,
  publishRegularFileNoFollow,
  type RegularFileIdentity,
  readOwnerOnlyRegularFileChunks,
  reserveOwnerOnlyRegularFile,
  sameDirectory,
  unlinkPublishedStagingRegularFileNoFollow,
  unlinkRegularFileNoFollow,
} from './fs-target-discipline.js';
import { cancelPortableArchiveOperation } from './portable-archive-cancellation.js';
import { runPortableCutMutationExclusive } from './portable-archive-cut-admission.js';
import { PortableArchiveDeferredSnapshotCleanupOwner } from './portable-archive-deferred-snapshot-cleanup.js';
import { PortableArchiveExportError } from './portable-archive-errors.js';
import { settlePortableArchiveExportFailure } from './portable-archive-export-failure.js';
import { PortableArchiveFileInventoryJournal } from './portable-archive-files.js';
import { baselinePortableArchiveCryptoPolicy, isPortableArchivePassphrase, type PortableArchiveCryptoPolicy } from './portable-archive-format.js';
import { PortableArchiveOperationActivity } from './portable-archive-operation-activity.js';
import {
  discardPortableArchiveRelationshipIndex as discardPortableRelationshipIndex,
  portableArchiveFileIdentityScj1 as identityScj1,
  PORTABLE_ARCHIVE_RELATION_INDEX_LEAF_NAMES as RELATION_INDEX_LEAF_NAMES,
  PORTABLE_ARCHIVE_SNAPSHOT_NAME as SNAPSHOT_NAME,
  PORTABLE_ARCHIVE_SNAPSHOT_SIDECARS as SNAPSHOT_SIDECARS,
  portableArchiveFileSha256 as sha256File,
} from './portable-archive-operation-files.js';
import { baselinePortableArchivePlatformPolicy, type PortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';
import { readPortableArchive } from './portable-archive-reader.js';
import { PortableArchiveRecovery } from './portable-archive-recovery.js';
import type { PortableArchiveLogicalItem } from './portable-archive-semantic.js';
import { portableArchiveWorstCaseBytes, writePortableArchive } from './portable-archive-writer.js';
import { freezePortableExportOrigins } from './portable-export-origins.js';
import { createPortableOwnerCodecs } from './portable-owner-records.js';
import { collectPortableOriginFacts } from './portable-owner-registry.js';
import { createPortableScratchLeaf, openPortableScratchLeaf, type PortableScratchLeaf, verifyPortableScratchFiles } from './portable-scratch-discipline.js';

export { PortableArchiveExportError } from './portable-archive-errors.js';

const PIN_BATCH_SIZE = 1_000;
export const PORTABLE_ARCHIVE_PREVIEW_TTL_MS = 10 * 60 * 1000;
export { PORTABLE_ARCHIVE_MAX_BYTES } from '../modules/data-lifecycle/portable-archive-limits.js';

import {
  cutFromOperation,
  invalid,
  operationStatus,
  type PortableArchiveCutPreview,
  type PortableArchiveExportCoordinatorDependencies,
  type PortableArchiveExportInput,
  type PortableArchiveOperationStatus,
  type PortableArchiveOwnerPreview,
  type PortableArchivePreviewInput,
  type PortableArchiveStartInput,
  schemaVersion,
  snapshotReservationBytes,
  throwIfAborted,
} from './portable-archive-export-support.js';

export type { PortableArchiveCutPreview, PortableArchiveOperationStatus, PortableArchiveOwnerPreview } from './portable-archive-export-support.js';

/** C export cut owner: writes operation/pin state and reads canonical data through snapshot-only Module ports. */
export class PortableArchiveExportCoordinator {
  /**
   * Ephemeral executor leases only. Durable operation rows remain recovery
   * truth; this map prevents the local maintenance owner from treating a
   * live preview or export as a crashed process.
   */
  private readonly activeOperations = new PortableArchiveOperationActivity(() => invalid('conflict'));
  private readonly deferredSnapshotCleanup: PortableArchiveDeferredSnapshotCleanupOwner;
  private readonly recovery: PortableArchiveRecovery;
  private readonly cryptoPolicy: PortableArchiveCryptoPolicy;
  private readonly platformPolicy: PortableArchivePlatformPolicy;

  constructor(private readonly dependencies: PortableArchiveExportCoordinatorDependencies) {
    this.cryptoPolicy = dependencies.cryptoPolicy ?? baselinePortableArchiveCryptoPolicy;
    this.platformPolicy = dependencies.platformPolicy ?? baselinePortableArchivePlatformPolicy;
    this.recovery = new PortableArchiveRecovery({
      operationStore: dependencies.operationStore,
      admissionGate: dependencies.admissionGate,
      dataDir: dependencies.dataDir,
      isOperationActive: (operationId) => this.activeOperations.has(operationId),
      deferActiveScratchSweep: this.platformPolicy.deferActiveScratchSweep,
      staging: this.platformPolicy.staging,
      cleanup: this.platformPolicy.cleanup,
      strictCleanupReceipts: this.platformPolicy.strictCleanupReceipts,
    });
    this.deferredSnapshotCleanup = new PortableArchiveDeferredSnapshotCleanupOwner({
      operationStore: dependencies.operationStore,
      recovery: this.recovery,
      activity: this.activeOperations,
      nowMs: () => this.nowMs(),
    });
  }

  async createPreview(input: PortableArchivePreviewInput): Promise<PortableArchiveCutPreview> {
    if (!Number.isSafeInteger(input.nowMs) || input.nowMs < 0 || !Number.isSafeInteger(input.expiresAtMs) || input.expiresAtMs < input.nowMs) {
      throw invalid('time');
    }
    const operationId = input.operationId ?? randomUUID();
    this.activeOperations.activate(operationId, null);
    let user: ReturnType<SqliteUserControlPortableExportRepository['user']>;
    try {
      user = new SqliteUserControlPortableExportRepository(this.dependencies.liveDatabase).user();
      if (input.userId !== undefined && input.userId !== user.userId) throw invalid('user');
      this.dependencies.operationStore.createRequested({
        operationId,
        userId: user.userId,
        createdAtMs: input.nowMs,
        expiresAtMs: input.expiresAtMs,
      });
    } catch (error) {
      this.activeOperations.deactivate(operationId);
      throw error;
    }
    let scratch: PortableScratchLeaf | null = null;
    let cleanupDeferred = false;
    try {
      // Bind the UUID before touching disk: recovery can then prove ownership
      // of a leaf created immediately before a process interruption.
      if (!this.dependencies.operationStore.beginPreparingCut(operationId, operationId, input.nowMs)) throw invalid('conflict');
      scratch = createPortableScratchLeaf(this.dependencies.dataDir, operationId, invalid);
      ensureFreeSpace(scratch.path, snapshotReservationBytes(this.dependencies.liveDatabase), invalid);
      const snapshotTarget = reserveOwnerOnlyRegularFile({
        parent: scratch.identity,
        leafName: SNAPSHOT_NAME,
        scratch: true,
        invalid,
      });
      const snapshotPath = snapshotTarget.path;
      await this.platformPolicy.snapshot.capture({
        database: this.dependencies.liveDatabase,
        durableWorkRunner: this.dependencies.durableWorkRunner,
        snapshotPath,
        snapshotTarget,
      });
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
          const origins = freezePortableExportOrigins({
            originAliasKey: aliasKey,
            facts: collectPortableOriginFacts(codecs, sources),
            cryptoPolicy: this.cryptoPolicy,
          });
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
        if (!Number.isSafeInteger(ownerRecordCount) || !Number.isSafeInteger(ownerRecordBytes) || ownerRecordCount > PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS)
          throw invalid('estimate');
        const digest = createHash('sha256');
        const pins: PortableContentPin[] = [];
        let pinCount = 0;
        let contentBytes = 0;
        let previousContentId: string | null = null;
        for (const content of sourceEvidence.contentMetadata('key')) {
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
        if (
          !Number.isSafeInteger(pinCount) ||
          !Number.isSafeInteger(contentBytes) ||
          !Number.isSafeInteger(totalItems) ||
          !Number.isSafeInteger(totalBytes) ||
          totalItems > PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS
        )
          throw invalid('estimate');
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
        if (
          !this.dependencies.operationStore.stageCut({
            operationId,
            cutDescriptorScj1: descriptor,
            cutDescriptorSha256: descriptorSha256,
            totalItems,
            totalBytes,
            nowMs: input.nowMs,
          })
        )
          throw invalid('conflict');
        const markCutReady = async (): Promise<void> => {
          if (!this.dependencies.operationStore.markCutReady(operationId, input.nowMs)) throw invalid('conflict');
        };
        try {
          // Drain claim admission before requesting mutation exclusivity. The
          // inverse order can leave an active tick waiting on the exclusive
          // gate while the cut waits for that same tick to drain.
          await this.dependencies.durableWorkRunner.withClaimsSuspended(() =>
            runPortableCutMutationExclusive({
              admissionGate: this.dependencies.admissionGate,
              operationId,
              inherited: input.runMutationExclusive,
              operation: markCutReady,
            }),
          );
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
      const primary = error instanceof PortableArchiveExportError ? error : invalid('snapshot');
      if (this.platformPolicy.strictCleanupReceipts && primary !== error) Object.defineProperty(primary, 'cause', { value: error });
      const deferredCleanup = this.platformPolicy.snapshot.deferredCleanup(error);
      if (deferredCleanup !== null) {
        const registrationFailure = this.deferredSnapshotCleanup.retain(operationId, deferredCleanup, input.nowMs);
        cleanupDeferred = true;
        if (registrationFailure !== null) {
          throw new AggregateError([error, registrationFailure], 'portable snapshot and deferred cleanup registration both failed');
        }
      } else {
        this.platformPolicy.cleanup.rethrow(primary, 'portable snapshot and cleanup both failed', [
          () => this.recovery.failAndCleanup(operationId, input.nowMs, scratch),
        ]);
      }
      throw primary;
    } finally {
      if (!cleanupDeferred) this.activeOperations.deactivate(operationId);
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
      this.activeOperations.activate(input.operationId, controller);
      active = true;
      return await this.exportWithLease({ ...input, signal: controller.signal }, false);
    } finally {
      if (active) this.activeOperations.deactivate(input.operationId);
      input.signal?.removeEventListener('abort', relayAbort);
      this.dependencies.admissionGate.leave(leaseId);
    }
  }

  private async exportWithLease(input: PortableArchiveExportInput, alreadyEncrypting: boolean): Promise<{ readonly sha256: string; readonly bytes: number }> {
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
      if (snapshot.size !== cut.snapshotBytes || (await sha256File(snapshot)) !== cut.snapshotSha256) throw invalid('snapshot');
      throwIfAborted(input.signal);
      const destination = createManagedDestination({
        dataDir: this.dependencies.dataDir,
        requested: input.destinationPath,
        defaultPath: () => input.destinationPath,
        invalid,
        requiredExtension: '.sappa',
      });
      ensureFreeSpace(
        destination.parent.path,
        portableArchiveWorstCaseBytes({
          logicalItems: operation.totalItems,
          logicalBytes: operation.totalBytes,
        }),
        invalid,
      );
      // Persist the final-parent binding before the deterministic external
      // staging leaf exists.  Recovery can now release an interrupted write
      // without ever guessing a user-visible path.
      const initialTarget = portableTargetBinding(destination, invalid);
      try {
        if (
          !this.dependencies.operationStore.recordTargetBinding(
            input.operationId,
            {
              targetParentIdentityScj1: initialTarget.parentIdentityScj1,
              targetLeafName: initialTarget.leafName,
              targetPathToken: initialTarget.pathToken,
            },
            this.nowMs(),
          )
        ) {
          throw invalid('conflict');
        }
      } finally {
        initialTarget.parentIdentityScj1.fill(0);
      }
      const stagingLeafName = `.sapilume-${input.operationId}.sappa-staging`;
      if (Buffer.byteLength(stagingLeafName, 'utf8') > 255) throw invalid('staging');
      const writer = createOwnerOnlyRegularFileWriter({
        parent: destination.parent,
        leafName: stagingLeafName,
        invalid,
      });
      stagingWriter = writer;
      this.platformPolicy.staging.recordCreated({
        operationId: input.operationId,
        createdIdentity: () => writer.createdIdentity(),
        operationStore: this.dependencies.operationStore,
        nowMs: this.nowMs(),
        invalid,
      });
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
        fail: () => {
          throw invalid('relationships');
        },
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
          cryptoPolicy: this.cryptoPolicy,
          platformPolicy: this.platformPolicy,
          passphrase: input.passphrase,
          write: writer.write,
          relationships: writeRelationships,
          signal: input.signal,
          prepare: (context) => {
            const origins = freezePortableExportOrigins({
              originAliasKey: context.originAliasKey,
              facts: collectPortableOriginFacts(codecs, sources),
              cryptoPolicy: this.cryptoPolicy,
            });
            const owners = codecs.map((codec) => ({
              ownerId: codec.ownerId,
              ownerOrdinal: codec.ownerOrdinal,
              segmentVersion: codec.segmentVersion,
              criticality: codec.criticality,
              estimate: codec.estimate(sources, origins),
            }));
            return {
              owners,
              items: async function* (): AsyncIterable<PortableArchiveLogicalItem> {
                for (const codec of codecs) {
                  for (const record of codec.records(sources, origins)) yield { kind: 'OWNER_RECORD', record };
                }
                for (const content of sourceEvidence.contentMetadata('key')) {
                  if (!content.hasPayload) continue;
                  const chunks = sourceEvidence.contentPayloadChunks(content.contentId, content.byteLength);
                  if (chunks === null) throw invalid('content');
                  yield {
                    kind: 'CONTENT',
                    contentId: content.contentId,
                    byteLength: content.byteLength,
                    sha256: content.sha256,
                    chunks,
                  };
                }
              },
              inventory: writerInventory,
              producer: this.platformPolicy.producer,
              cut,
              connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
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
      if (
        !this.dependencies.operationStore.updateProgress({
          operationId: input.operationId,
          state: 'ENCRYPTING',
          completedItems: operation.totalItems,
          completedBytes: operation.totalBytes,
          nowMs: this.nowMs(),
        }) ||
        !this.dependencies.operationStore.beginVerifying(input.operationId, this.nowMs())
      )
        throw invalid('conflict');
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
        fail: () => {
          throw invalid('relationships');
        },
      });
      await readPortableArchive({
        cryptoPolicy: this.cryptoPolicy,
        chunks: readOwnerOnlyRegularFileChunks({ expected: staged, invalid }),
        passphrase: input.passphrase,
        inventory: verifierInventory,
        relationships: verifyRelationships,
        signal: input.signal,
      });
      verifyRelationships.close();
      verifyRelationships = null;
      discardPortableRelationshipIndex(verifyRelationshipFile.path);
      if (
        !this.dependencies.operationStore.updateProgress({
          operationId: input.operationId,
          state: 'VERIFYING',
          completedItems: operation.totalItems,
          completedBytes: operation.totalBytes,
          nowMs: this.nowMs(),
        })
      )
        throw invalid('conflict');
      throwIfAborted(input.signal);
      const sha256 = await sha256File(staged);
      const target = portableTargetBinding(destination, invalid);
      const stagingIdentity = identityScj1(staged);
      try {
        if (
          !this.dependencies.operationStore.recordPublishIntent(
            input.operationId,
            {
              targetParentIdentityScj1: target.parentIdentityScj1,
              targetLeafName: target.leafName,
              targetPathToken: target.pathToken,
              stagingIdentityScj1: stagingIdentity,
              expectedSha256: sha256,
              expectedBytes: staged.size,
            },
            this.nowMs(),
          )
        )
          throw invalid('conflict');
      } finally {
        target.parentIdentityScj1.fill(0);
        stagingIdentity.fill(0);
      }
      const retentionDatabase = openReadonlyDatabase(snapshot.path, this.dependencies.sqliteBusyTimeoutMs);
      try {
        new SqliteSourceEvidencePortableExportRepository(retentionDatabase).assertWebRetentionCurrent(Date.now());
      } finally {
        retentionDatabase.close();
      }
      if (!this.dependencies.operationStore.beginPublishing(input.operationId, this.nowMs())) throw invalid('conflict');
      publishingStarted = true;
      const publishedFile = publishRegularFileNoFollow({
        stagingPath: staged.path,
        stagingIdentity: staged,
        destination,
        invalid,
      });
      if (publishedFile.size !== staged.size || (await sha256File(publishedFile, false)) !== sha256) throw invalid('publish');
      const publishedIdentity = identityScj1(publishedFile);
      try {
        if (
          !this.dependencies.operationStore.recordPublishedFile(
            input.operationId,
            {
              publishedIdentityScj1: publishedIdentity,
              publishedSha256: sha256,
              publishedBytes: publishedFile.size,
            },
            this.nowMs(),
          )
        )
          throw invalid('conflict');
      } finally {
        publishedIdentity.fill(0);
      }
      unlinkPublishedStagingRegularFileNoFollow(staged.path, publishedFile, invalid);
      staged = null;
      const completedAtMs = this.nowMs();
      const publishedOperation = this.dependencies.operationStore.find(input.operationId);
      if (
        publishedOperation === null ||
        !this.recovery.releaseResources(publishedOperation, completedAtMs) ||
        !this.dependencies.operationStore.complete(input.operationId, completedAtMs)
      )
        throw invalid('cleanup');
      return { sha256, bytes: publishedFile.size };
    } catch (error) {
      const primary = error instanceof PortableArchiveExportError ? error : invalid('archive');
      if (this.platformPolicy.strictCleanupReceipts && primary !== error) Object.defineProperty(primary, 'cause', { value: error });
      // Once PUBLISHING is durable, a physical no-replace link may already
      // exist even when the call that created or checked it throws.  Its exact
      // intent is the sole recovery authority; a generic failure cleanup must
      // never erase staging or manufacture a terminal receipt around it.
      return settlePortableArchiveExportFailure({
        primary,
        platformPolicy: this.platformPolicy,
        publishingStarted,
        relationshipCleanups: [() => writeRelationships?.close(), () => verifyRelationships?.close()],
        transientCleanups: [
          () => verifyInventory?.discard(),
          () => writeInventory?.discard(),
          () => {
            if (staged === null) stagingWriter?.discard();
            else unlinkRegularFileNoFollow(staged.path, staged, invalid);
          },
        ],
        recoverPublication: async () => {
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
          return null;
        },
        failAndCleanup: () => this.recovery.failAndCleanup(input.operationId, this.nowMs(), scratch),
      });
    }
  }

  current(userId: string): PortableArchiveOperationStatus | null {
    const operation = this.dependencies.operationStore.findCurrent(userId);
    return operation === null ? null : operationStatus(operation);
  }

  status(input: { readonly userId: string; readonly operationId: string }): PortableArchiveOperationStatus | null {
    const operation = this.ownedOperation(input.userId, input.operationId);
    return operation === null ? null : operationStatus(operation);
  }

  async start(input: PortableArchiveStartInput): Promise<PortableArchiveOperationStatus | null> {
    this.activeOperations.assertOpen();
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
    let active = false;
    let detached = false;
    try {
      this.activeOperations.activate(operation.operationId, controller);
      active = true;
      throwIfAborted(controller.signal);
      if (!this.dependencies.operationStore.beginEncrypting(operation.operationId, input.nowMs)) throw invalid('conflict');
      detached = true;
      void this.exportWithLease(
        {
          operationId: operation.operationId,
          passphrase: input.passphrase,
          destinationPath: input.destinationPath,
          nowMs: input.nowMs,
          signal: controller.signal,
        },
        true,
      )
        .catch(() => undefined)
        .finally(() => {
          this.activeOperations.deactivate(operation.operationId);
          this.dependencies.admissionGate.leave(leaseId);
        });
      const started = this.dependencies.operationStore.find(operation.operationId);
      return started === null ? null : operationStatus(started);
    } catch (error) {
      if (!detached) {
        if (active) this.activeOperations.deactivate(operation.operationId);
        this.dependencies.admissionGate.leave(leaseId);
      }
      throw error;
    }
  }

  async cancel(input: { readonly userId: string; readonly operationId: string; readonly nowMs: number }): Promise<PortableArchiveOperationStatus | null> {
    this.activeOperations.assertOpen();
    const operation = this.ownedOperation(input.userId, input.operationId);
    if (operation === null) return null;
    const primaryWasActive = this.activeOperations.retainSettlement(operation.operationId);
    try {
      return operationStatus(
        await cancelPortableArchiveOperation({
          operation,
          nowMs: input.nowMs,
          operationStore: this.dependencies.operationStore,
          activity: this.activeOperations,
          recovery: this.recovery,
          strategy: this.platformPolicy.cancellation,
          primaryWasActive,
        }),
      );
    } finally {
      this.activeOperations.releaseSettlement(operation.operationId);
    }
  }

  async recover(nowMs: number): Promise<void> {
    this.activeOperations.assertOpen();
    await this.recovery.recover(nowMs);
  }

  /** Settles every DB-bound operation before SAPBK02 replaces its owning database. */
  async prepareForDatabaseReplacement(nowMs: number): Promise<void> {
    if (this.platformPolicy.databaseReplacementRequiresStoppedLifecycle) this.activeOperations.assertStopped();
    await this.recovery.prepareForDatabaseReplacement(nowMs);
  }

  startMaintenance(intervalMs: number): void {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw invalid('maintenance interval');
    this.activeOperations.resume();
    this.recovery.startMaintenance(intervalMs);
  }

  async stopMaintenance(): Promise<void> {
    await this.recovery.stopMaintenance();
  }

  /** Stops timers, aborts live executors and waits until no DB writer remains. */
  async stop(): Promise<void> {
    this.activeOperations.beginStopping();
    await this.stopMaintenance();
    await this.activeOperations.waitForActiveIdle();
    this.deferredSnapshotCleanup.assertSettled();
    await this.activeOperations.waitForAllIdle();
    this.activeOperations.finishStopping();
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
}
