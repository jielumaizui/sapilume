import { join } from 'node:path';

import type { PortableArchiveOperationStore, PortableArchiveOperationView } from '../modules/data-lifecycle/portable-archive-operation-contract.js';
import { PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS } from '../modules/data-lifecycle/portable-archive-limits.js';
import { ApplicationAdmissionCancelled, type ApplicationAdmissionGate } from '../support/request-quiescence.js';
import {
  findOwnerOnlyRegularFile,
  publishRegularFileNoFollow,
  reopenPortableTarget,
  unlinkRegularFileNoFollow,
  type RegularFileIdentity,
} from './fs-target-discipline.js';
import { portableArchiveInvalid as invalid } from './portable-archive-errors.js';
import {
  PORTABLE_ARCHIVE_RELATION_INDEX_SIDECARS,
  PORTABLE_ARCHIVE_SCRATCH_FILES,
  PORTABLE_ARCHIVE_SNAPSHOT_SIDECARS,
  matchesPortableArchiveFileIdentity,
  portableArchiveFileIdentityScj1,
  portableArchiveFileSha256,
} from './portable-archive-operation-files.js';
import type { PortableArchivePlatformPolicy, PortableArchiveStagingStrategy } from './portable-archive-platform-policy.js';
import {
  cleanupPortableScratchLeaf,
  findPortableScratchLeaf,
  isPortableScratchToken,
  listPortableScratchLeafNames,
  type PortableScratchLeaf,
} from './portable-scratch-discipline.js';

const PORTABLE_SCRATCH_SWEEP_LIMIT = PORTABLE_ARCHIVE_MAX_LOGICAL_ITEMS;

function reportScratchRepair(detail: string): void {
  process.stderr.write(`Sapilume portable scratch requires repair: ${detail}\n`);
}

/**
 * Owns only transient maintenance scheduling. Durable recovery truth and all
 * state transitions remain in the one DataLifecycle operation store.
 */
export class PortableArchiveRecovery {
  private maintenanceTimer: NodeJS.Timeout | null = null;
  private maintenanceController: AbortController | null = null;
  private maintenanceRun: Promise<void> | null = null;

  constructor(
    private readonly dependencies: {
      readonly operationStore: PortableArchiveOperationStore;
      readonly admissionGate: ApplicationAdmissionGate;
      readonly dataDir: string;
      readonly isOperationActive: (operationId: string) => boolean;
      readonly deferActiveScratchSweep?: boolean | undefined;
      readonly staging: PortableArchiveStagingStrategy;
      readonly cleanup: PortableArchivePlatformPolicy['cleanup'];
      readonly strictCleanupReceipts: boolean;
    },
  ) {}

  /**
   * Drains one immutable startup window in 128-operation quanta. Each page
   * yields before continuing, and the cursor excludes rows this recovery has
   * already changed, so a stubborn CLEANUP_PENDING row cannot create an
   * in-process retry loop or starve later operations.
   */
  async recover(nowMs: number): Promise<void> {
    return this.recoverUntilIdle(nowMs);
  }

  /** Settles all filesystem-bound rows before SAPBK02 replaces their database owner. */
  async prepareForDatabaseReplacement(nowMs: number): Promise<void> {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw invalid('database replacement');
    let afterOperationId: string | undefined;
    while (true) {
      const candidates = this.dependencies.operationStore.listDatabaseReplacementCandidates({
        limit: 128,
        afterOperationId,
      });
      if (candidates.length === 0) return;
      for (const operation of candidates) {
        if (this.dependencies.isOperationActive(operation.operationId)) throw invalid('database replacement');
        if (operation.state === 'CUT_READY') {
          if (!this.dependencies.operationStore.cancel(operation.operationId, nowMs)) throw invalid('database replacement');
          const cancelled = this.dependencies.operationStore.find(operation.operationId);
          if (cancelled === null || !this.releaseResources(cancelled, nowMs)) throw invalid('database replacement');
        } else {
          await this.recoverOperation(operation, nowMs);
        }
        const settled = this.dependencies.operationStore.find(operation.operationId);
        if (settled === null || settled.cleanupState !== 'RELEASED') throw invalid('database replacement');
      }
      if (candidates.length < 128) return;
      afterOperationId = candidates[candidates.length - 1]!.operationId;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /** Starts owner-local expiry/recovery ticks; no timer owns durable state. */
  startMaintenance(intervalMs: number): void {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw invalid('maintenance interval');
    if (this.maintenanceTimer !== null) return;
    this.maintenanceController = new AbortController();
    const controller = this.maintenanceController;
    this.maintenanceTimer = setInterval(() => this.startMaintenanceTick(controller), intervalMs);
    this.maintenanceTimer.unref();
    this.startMaintenanceTick(controller);
  }

  async stopMaintenance(): Promise<void> {
    if (this.maintenanceTimer !== null) clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = null;
    const controller = this.maintenanceController;
    const run = this.maintenanceRun;
    controller?.abort();
    this.maintenanceController = null;
    try {
      await run;
    } catch (error) {
      if (!(controller?.signal.aborted && error instanceof ApplicationAdmissionCancelled)) throw error;
    }
  }

  private startMaintenanceTick(controller: AbortController): void {
    if (controller.signal.aborted || this.maintenanceController !== controller || this.maintenanceRun !== null) return;
    const leaseId = 'portable-archive-maintenance';
    const run = (async (): Promise<void> => {
      await this.dependencies.admissionGate.enter(leaseId, 'MUTATION', controller.signal);
      try {
        await this.recoverUntilIdle(Date.now(), controller.signal);
      } finally {
        this.dependencies.admissionGate.leave(leaseId);
      }
    })();
    this.maintenanceRun = run;
    void run
      .catch(() => undefined)
      .finally(() => {
        if (this.maintenanceRun === run) this.maintenanceRun = null;
      });
  }

  private async recoverUntilIdle(nowMs: number, signal?: AbortSignal): Promise<void> {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw invalid('time');
    let after: { updatedAtMs: number; operationId: string } | undefined;
    while (true) {
      if (signal?.aborted) return;
      const candidates = this.dependencies.operationStore.listRecoveryCandidates({
        nowMs,
        limit: 128,
        beforeUpdatedAtMs: nowMs,
        after,
      });
      if (candidates.length === 0) {
        this.sweepPortableScratch(nowMs);
        return;
      }
      for (const operation of candidates) {
        if (signal?.aborted) return;
        // A live in-process export already holds its mutation lease and owns
        // this operation. Recovery is only for rows without that executor;
        // treating an ENCRYPTING row as a crash while its KDF is running
        // would turn the maintenance timer into a competing state owner.
        if (this.dependencies.isOperationActive(operation.operationId)) continue;
        try {
          await this.recoverOperation(operation, nowMs);
        } catch (recoveryError) {
          if (!this.dependencies.strictCleanupReceipts) {
            this.dependencies.operationStore.markCleanupPending(operation.operationId, nowMs);
            continue;
          }
          try {
            this.recordCleanupPending(operation.operationId, nowMs);
          } catch (receiptError) {
            throw new AggregateError([recoveryError, receiptError], 'portable recovery and durable cleanup receipt both failed');
          }
        }
      }
      if (candidates.length < 128) {
        this.sweepPortableScratch(nowMs);
        return;
      }
      const last = candidates[candidates.length - 1]!;
      after = { updatedAtMs: last.updatedAtMs, operationId: last.operationId };
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  async recoverOperation(operation: PortableArchiveOperationView, nowMs: number): Promise<void> {
    if (operation.state === 'CUT_READY') {
      if (nowMs >= operation.expiresAtMs && this.dependencies.operationStore.expire(operation.operationId, nowMs)) {
        this.releaseResources(this.dependencies.operationStore.find(operation.operationId)!, nowMs);
      }
      return;
    }
    if (operation.state === 'PUBLISH_INTENT' || operation.state === 'PUBLISHING' || operation.state === 'CLEANUP_PENDING') {
      try {
        await this.recoverPublication(operation, nowMs);
      } catch {
        if (operation.state !== 'CLEANUP_PENDING') this.dependencies.operationStore.fail(operation.operationId, 'PORTABLE_PUBLISH_RECOVERY_FAILED', nowMs);
        const current = this.dependencies.operationStore.find(operation.operationId);
        if (current !== null) this.releaseResources(current, nowMs);
      }
      return;
    }
    if (operation.state !== 'COMPLETED') {
      this.dependencies.operationStore.fail(operation.operationId, 'PORTABLE_EXPORT_INTERRUPTED', nowMs);
      const current = this.dependencies.operationStore.find(operation.operationId);
      if (current !== null) this.releaseResources(current, nowMs);
    }
  }

  private async recoverPublication(operation: PortableArchiveOperationView, nowMs: number): Promise<void> {
    const intent = operation.publishIntent;
    if (intent === null) throw invalid('intent');
    const destination = reopenPortableTarget({
      binding: {
        parentIdentityScj1: intent.targetParentIdentityScj1,
        leafName: intent.targetLeafName,
        pathToken: intent.targetPathToken,
      },
      invalid,
    });
    const stagingPath = join(destination.parent.path, `.sapilume-${operation.operationId}.sappa-staging`);
    const staging = findOwnerOnlyRegularFile(stagingPath, invalid, { ownerOnly: true });
    if (staging !== null && !matchesPortableArchiveFileIdentity(intent.stagingIdentityScj1, staging)) throw invalid('staging');
    const published = findOwnerOnlyRegularFile(destination.path, invalid, { ownerOnly: true });

    if (operation.state === 'PUBLISH_INTENT') {
      if (
        published !== null ||
        staging === null ||
        staging.size !== intent.expectedBytes ||
        (await portableArchiveFileSha256(staging)) !== intent.expectedSha256 ||
        !this.dependencies.operationStore.beginPublishing(operation.operationId, nowMs)
      )
        throw invalid('publish');
      const created = publishRegularFileNoFollow({ stagingPath, stagingIdentity: staging, destination, invalid });
      if (created.size !== intent.expectedBytes || (await portableArchiveFileSha256(created, false)) !== intent.expectedSha256) throw invalid('publish');
      this.recordRecoveredPublication(operation.operationId, created, intent.expectedSha256, nowMs);
    } else {
      const publishedOrRecovered =
        published ??
        (() => {
          if (operation.state !== 'PUBLISHING' || staging === null || staging.size !== intent.expectedBytes) throw invalid('publish');
          return publishRegularFileNoFollow({ stagingPath, stagingIdentity: staging, destination, invalid });
        })();
      if (
        publishedOrRecovered.size !== intent.expectedBytes ||
        !matchesPortableArchiveFileIdentity(intent.stagingIdentityScj1, publishedOrRecovered) ||
        (await portableArchiveFileSha256(publishedOrRecovered, false)) !== intent.expectedSha256
      )
        throw invalid('publish');
      if (operation.publishedFile === null) this.recordRecoveredPublication(operation.operationId, publishedOrRecovered, intent.expectedSha256, nowMs);
      else if (
        !matchesPortableArchiveFileIdentity(operation.publishedFile.publishedIdentityScj1, publishedOrRecovered) ||
        operation.publishedFile.publishedBytes !== publishedOrRecovered.size ||
        operation.publishedFile.publishedSha256 !== intent.expectedSha256
      ) {
        throw invalid('publish');
      }
    }
    const current = this.dependencies.operationStore.find(operation.operationId);
    if (current === null || !this.releaseResources(current, nowMs) || !this.dependencies.operationStore.complete(operation.operationId, nowMs))
      throw invalid('cleanup');
  }

  private recordRecoveredPublication(operationId: string, file: RegularFileIdentity, sha256: string, nowMs: number): void {
    const identity = portableArchiveFileIdentityScj1(file);
    try {
      if (
        !this.dependencies.operationStore.recordPublishedFile(
          operationId,
          {
            publishedIdentityScj1: identity,
            publishedSha256: sha256,
            publishedBytes: file.size,
          },
          nowMs,
        )
      )
        throw invalid('conflict');
    } finally {
      identity.fill(0);
    }
  }

  releaseResources(operation: PortableArchiveOperationView, nowMs: number): boolean {
    // Cleanup and terminal receipt are separate durable transactions. A crash
    // between them has already released every resource, so recovery must only
    // resume the receipt CAS instead of treating idempotent cleanup as failure.
    if (operation.cleanupState === 'RELEASED') return true;
    const physicalCleanups: Array<() => void> = [
      () => {
        if (operation.targetBinding !== null) {
          const destination = reopenPortableTarget({
            binding: {
              parentIdentityScj1: operation.targetBinding.targetParentIdentityScj1,
              leafName: operation.targetBinding.targetLeafName,
              pathToken: operation.targetBinding.targetPathToken,
            },
            invalid,
          });
          const stagingPath = join(destination.parent.path, `.sapilume-${operation.operationId}.sappa-staging`);
          const staging = findOwnerOnlyRegularFile(
            stagingPath,
            invalid,
            this.dependencies.strictCleanupReceipts ? { ownerOnly: true, requireSingleLink: operation.publishedFile === null } : { ownerOnly: true },
          );
          if (staging !== null) {
            if (!this.dependencies.staging.canRelease({ operation, current: staging })) throw invalid('staging');
            unlinkRegularFileNoFollow(staging.path, staging, invalid);
          }
        }
      },
      () => {
        if (operation.scratchLeafToken !== null) {
          const scratch = findPortableScratchLeaf(this.dependencies.dataDir, operation.scratchLeafToken, invalid);
          if (scratch !== null) {
            cleanupPortableScratchLeaf({
              leaf: scratch,
              ownedLeafNames: PORTABLE_ARCHIVE_SCRATCH_FILES,
              stabilizeLeafNames: [...PORTABLE_ARCHIVE_SNAPSHOT_SIDECARS.slice(1), ...PORTABLE_ARCHIVE_RELATION_INDEX_SIDECARS],
              invalid,
            });
          }
        }
      },
    ];
    if (!this.dependencies.strictCleanupReceipts) {
      try {
        this.dependencies.cleanup.run('unused', physicalCleanups);
        if (!this.dependencies.operationStore.markResourcesReleased(operation.operationId, nowMs)) throw invalid('cleanup');
        return true;
      } catch {
        this.dependencies.operationStore.markCleanupPending(operation.operationId, nowMs);
        return false;
      }
    }
    let cleanupError: unknown;
    try {
      this.dependencies.cleanup.run('portable physical resource cleanup failed', physicalCleanups);
      if (!this.dependencies.operationStore.markResourcesReleased(operation.operationId, nowMs)) throw invalid('cleanup');
      return true;
    } catch (error) {
      cleanupError = error;
    }
    try {
      this.recordCleanupPending(operation.operationId, nowMs);
    } catch (receiptError) {
      throw new AggregateError([cleanupError, receiptError], 'portable resource cleanup and durable receipt both failed');
    }
    return false;
  }

  private recordCleanupPending(operationId: string, nowMs: number): void {
    if (!this.dependencies.operationStore.markCleanupPending(operationId, nowMs)) throw invalid('cleanup receipt');
  }

  private sweepPortableScratch(nowMs: number): void {
    let names: readonly string[];
    try {
      names = listPortableScratchLeafNames(this.dependencies.dataDir, PORTABLE_SCRATCH_SWEEP_LIMIT, invalid);
    } catch {
      reportScratchRepair('the canonical scratch root could not be safely enumerated');
      return;
    }
    for (const name of names) {
      if (!isPortableScratchToken(name)) {
        reportScratchRepair('a foreign scratch entry was left untouched');
        continue;
      }
      const operation = this.dependencies.operationStore.find(name);
      if (operation === null || operation.scratchLeafToken !== name) {
        reportScratchRepair('an unknown scratch entry was left untouched');
        continue;
      }
      if (this.dependencies.deferActiveScratchSweep === true && this.dependencies.isOperationActive(operation.operationId)) continue;
      if (operation.cleanupState === 'RELEASED') {
        reportScratchRepair('a released operation still has a scratch entry');
        continue;
      }
      if (operation.state === 'CLEANUP_PENDING' || operation.state === 'CANCELLED' || operation.state === 'FAILED' || operation.state === 'EXPIRED') {
        if (!this.releaseResources(operation, nowMs)) {
          reportScratchRepair('an operation-owned scratch entry could not be released');
        }
      }
    }
  }

  failAndCleanup(operationId: string, nowMs: number, scratch: PortableScratchLeaf | null): void {
    if (!this.dependencies.strictCleanupReceipts) {
      this.dependencies.operationStore.fail(operationId, 'PORTABLE_CUT_FAILED', nowMs);
      if (scratch === null) {
        const operation = this.dependencies.operationStore.find(operationId);
        if (operation !== null) this.releaseResources(operation, nowMs);
        return;
      }
      try {
        cleanupPortableScratchLeaf({
          leaf: scratch,
          ownedLeafNames: PORTABLE_ARCHIVE_SCRATCH_FILES,
          stabilizeLeafNames: [...PORTABLE_ARCHIVE_SNAPSHOT_SIDECARS.slice(1), ...PORTABLE_ARCHIVE_RELATION_INDEX_SIDECARS],
          invalid,
        });
        this.dependencies.operationStore.markResourcesReleased(operationId, nowMs);
      } catch {
        this.dependencies.operationStore.markCleanupPending(operationId, nowMs);
      }
      return;
    }
    const failures: unknown[] = [];
    let operation: PortableArchiveOperationView | null = null;
    try {
      const transitioned = this.dependencies.operationStore.fail(operationId, 'PORTABLE_CUT_FAILED', nowMs);
      operation = this.dependencies.operationStore.find(operationId);
      if (
        !transitioned &&
        operation !== null &&
        operation.state !== 'FAILED' &&
        operation.state !== 'CANCELLED' &&
        operation.state !== 'EXPIRED' &&
        operation.state !== 'CLEANUP_PENDING' &&
        operation.state !== 'COMPLETED'
      ) {
        throw invalid('failure transition');
      }
    } catch (error) {
      failures.push(error);
      try {
        operation = this.dependencies.operationStore.find(operationId);
      } catch (lookupError) {
        failures.push(lookupError);
      }
    }

    if (operation === null) {
      failures.push(invalid('failed operation is absent'));
      if (scratch !== null) {
        try {
          cleanupPortableScratchLeaf({
            leaf: scratch,
            ownedLeafNames: PORTABLE_ARCHIVE_SCRATCH_FILES,
            stabilizeLeafNames: [...PORTABLE_ARCHIVE_SNAPSHOT_SIDECARS.slice(1), ...PORTABLE_ARCHIVE_RELATION_INDEX_SIDECARS],
            invalid,
          });
        } catch (error) {
          failures.push(error);
        }
      }
    } else {
      try {
        this.releaseResources(operation, nowMs);
      } catch (error) {
        failures.push(error);
      }
    }

    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'portable failure transition and cleanup were incomplete');
  }
}
