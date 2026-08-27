import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { WindowsDatabaseChildUnreapedError } from '../adapters/sqlite/database-child-process-supervisor.js';
import { requireWindowsSqliteBackupPort, requireWindowsSqliteCheckpointPort } from '../adapters/sqlite/windows-sqlite-database.js';
import { parsePortableFileIdentity } from '../modules/data-lifecycle/portable-archive-facts.js';
import type { PortableArchiveOperationStore, PortableArchiveOperationView } from '../modules/data-lifecycle/portable-archive-operation-contract.js';
import type { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { baselineResourceCleanupPolicy, type ResourceCleanupPolicy, windowsResourceCleanupPolicy } from '../support/resource-cleanup.js';
import type { RegularFileIdentity } from './fs-target-discipline.js';
import { matchesPortableArchiveFileIdentity, portableArchiveFileIdentityScj1 } from './portable-archive-operation-files.js';

export interface PortableArchiveDeferredSnapshotCleanup {
  readonly error: Error;
  readonly settlement: Promise<void>;
}

export interface PortableArchiveSnapshotStrategy {
  capture(input: {
    readonly database: SqliteDatabase;
    readonly durableWorkRunner: DurableWorkRunner;
    readonly snapshotPath: string;
    readonly snapshotTarget: RegularFileIdentity;
  }): Promise<void>;
  deferredCleanup(error: unknown): PortableArchiveDeferredSnapshotCleanup | null;
}

export interface PortableArchiveCancellationStrategy {
  settle(input: {
    readonly wasActive: boolean;
    readonly waitForIdle: () => Promise<void>;
    readonly releaseResources: () => boolean;
    readonly resourcesReleased: () => boolean;
  }): Promise<void>;
}

export interface PortableArchiveStagingStrategy {
  recordCreated(input: {
    readonly operationId: string;
    readonly createdIdentity: () => RegularFileIdentity;
    readonly operationStore: Pick<PortableArchiveOperationStore, 'recordStagingIdentity'>;
    readonly nowMs: number;
    readonly invalid: (detail: string) => Error;
  }): void;
  canRelease(input: { readonly operation: PortableArchiveOperationView; readonly current: RegularFileIdentity }): boolean;
}

export interface PortableArchiveProducer {
  readonly platform: 'darwin' | 'win32';
  readonly arch: 'x64' | 'arm64';
}

export interface PortableArchivePlatformPolicy {
  readonly snapshot: PortableArchiveSnapshotStrategy;
  readonly cancellation: PortableArchiveCancellationStrategy;
  readonly staging: PortableArchiveStagingStrategy;
  readonly producer: PortableArchiveProducer;
  readonly cleanup: ResourceCleanupPolicy;
  readonly strictCleanupReceipts: boolean;
  readonly deferActiveScratchSweep: boolean;
  readonly databaseReplacementRequiresStoppedLifecycle: boolean;
}

function producer(platform: NodeJS.Platform, arch: string): PortableArchiveProducer {
  if ((platform !== 'darwin' && platform !== 'win32') || (arch !== 'x64' && arch !== 'arm64')) {
    throw new Error('PORTABLE_ARCHIVE_PLATFORM_UNSUPPORTED');
  }
  return Object.freeze({ platform, arch });
}

const baselineSnapshot: PortableArchiveSnapshotStrategy = {
  capture: ({ database, snapshotPath }) => database.backup(snapshotPath),
  deferredCleanup: () => null,
};

const windowsSnapshot: PortableArchiveSnapshotStrategy = {
  capture: ({ database, durableWorkRunner, snapshotTarget }) =>
    durableWorkRunner.withClaimsSuspended(async () => {
      await requireWindowsSqliteCheckpointPort(database).waitForWriteAheadLogCheckpoint();
      await requireWindowsSqliteBackupPort(database).backupOwnedTarget(snapshotTarget);
    }),
  deferredCleanup: (error) => (error instanceof WindowsDatabaseChildUnreapedError ? { error, settlement: error.settlement } : null),
};

const baselineCancellation: PortableArchiveCancellationStrategy = {
  async settle(input) {
    if (!input.wasActive) input.releaseResources();
  },
};

const windowsCancellation: PortableArchiveCancellationStrategy = {
  async settle(input) {
    await input.waitForIdle();
    if (!input.resourcesReleased() && !input.releaseResources()) throw new Error('PORTABLE_ARCHIVE_CLEANUP_FAILED');
    if (!input.resourcesReleased()) throw new Error('PORTABLE_ARCHIVE_CLEANUP_FAILED');
  },
};

const baselineStaging: PortableArchiveStagingStrategy = {
  recordCreated() {},
  canRelease: ({ operation, current }) =>
    operation.publishIntent === null || matchesPortableArchiveFileIdentity(operation.publishIntent.stagingIdentityScj1, current),
};

const windowsStaging: PortableArchiveStagingStrategy = {
  recordCreated(input) {
    const created = input.createdIdentity();
    const identity = portableArchiveFileIdentityScj1(created);
    try {
      if (!input.operationStore.recordStagingIdentity(input.operationId, identity, input.nowMs)) throw input.invalid('staging identity');
    } finally {
      identity.fill(0);
    }
  },
  canRelease({ operation, current }) {
    if (operation.publishIntent !== null) return matchesPortableArchiveFileIdentity(operation.publishIntent.stagingIdentityScj1, current);
    if (operation.stagingIdentityScj1 === null) return false;
    const recorded = parsePortableFileIdentity(operation.stagingIdentityScj1, () => {
      throw new Error('PORTABLE_ARCHIVE_STAGING_IDENTITY_INVALID');
    });
    return recorded.dev === current.dev.toString() && recorded.ino === current.ino.toString();
  },
};

export const baselinePortableArchivePlatformPolicy: PortableArchivePlatformPolicy = {
  snapshot: baselineSnapshot,
  cancellation: baselineCancellation,
  staging: baselineStaging,
  producer: producer('darwin', process.arch),
  cleanup: baselineResourceCleanupPolicy,
  strictCleanupReceipts: false,
  deferActiveScratchSweep: false,
  databaseReplacementRequiresStoppedLifecycle: false,
};

export const windowsPortableArchivePlatformPolicy: PortableArchivePlatformPolicy = {
  snapshot: windowsSnapshot,
  cancellation: windowsCancellation,
  staging: windowsStaging,
  producer: producer('win32', process.arch),
  cleanup: windowsResourceCleanupPolicy,
  strictCleanupReceipts: true,
  deferActiveScratchSweep: true,
  databaseReplacementRequiresStoppedLifecycle: true,
};

/** Explicit isolated factory; production injects the policy selected by CoreRuntimePlatformPolicy. */
export function createPortableArchivePlatformPolicy(platform: NodeJS.Platform = process.platform, arch = process.arch): PortableArchivePlatformPolicy {
  const selected = platform === 'win32' ? windowsPortableArchivePlatformPolicy : baselinePortableArchivePlatformPolicy;
  return Object.freeze({ ...selected, producer: producer(platform, arch) });
}
