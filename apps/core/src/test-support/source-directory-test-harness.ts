import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach } from 'vitest';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { SourceDeletionCommandCoordinator } from '../application/source-deletion-command.js';
import { SourceDirectorySyncService } from '../application/source-directory-sync.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SourceDirectorySync } from '../modules/source-evidence/source-directory-bindings.js';
import type { DirectoryFileReadPort, DirectoryRootReadPort } from '../modules/source-evidence/source-directory-contract.js';
import { readDirectoryFileAtCut, readDirectoryRootAtCut } from '../modules/source-evidence/source-directory-scan-fs.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { OfficeParsePort } from '../modules/source-evidence/source-parsers.js';
import { ActivityLog } from '../support/activity-log.js';
import { NeedsAttention } from '../support/needs-attention.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { createFixtureBoundedDriver } from './fixture-bounded-driver.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

export function trackTemporaryDirectory(directory: string): string {
  directories.push(directory);
  return directory;
}

export function temporaryDirectory(prefix: string): string {
  return trackTemporaryDirectory(realpathSync.native(mkdtempSync(join(tmpdir(), prefix))));
}

export function write(root: string, relativePath: string, content: string | Buffer): void {
  const absolute = join(root, ...relativePath.split('/'));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

export function nestedRelativePath(totalLength: number, leafName: string): string {
  let remaining = totalLength - leafName.length;
  const segments: string[] = [];
  let ordinal = 0;
  while (remaining > 0) {
    let contribution = Math.min(201, remaining);
    if (remaining - contribution === 1) contribution -= 1;
    if (contribution < 2) throw new Error('relative path length cannot be represented with a non-empty directory segment');
    segments.push(String(ordinal % 10).repeat(contribution - 1));
    remaining -= contribution;
    ordinal += 1;
  }
  return [...segments, leafName].join('/');
}

export function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

export function harness(
  options: {
    /** Reopen an existing isolated fixture database without reseeding its user. */
    reopenDatabasePath?: string;
    claimLeaseMs?: number;
    maxAttempts?: number;
    officeParser?: OfficeParsePort | null;
    /** Runs inside the eligibility port on every check (request + per-commit rechecks). */
    eligibilityHook?: (call: number) => void;
    /** Wraps the repository with a listDirectoryEntries call counter. */
    countEntryRowScans?: boolean;
    /** Counts scan-page reads and Source identity reads without tracing SQL text. */
    countReconcileReads?: boolean;
    reconcilePageHook?: (call: number) => void;
    /** Deterministic filesystem fault injection after an fd read chunk. */
    fileReadAfterChunk?: (absolutePath: string, chunkIndex: number) => void;
    /** Exercises the Windows content-stability fence on every host. */
    fileReadPlatform?: NodeJS.Platform;
    fileRead?: DirectoryFileReadPort['read'];
    rootRead?: DirectoryRootReadPort['read'];
  } = {},
) {
  const databasePath = options.reopenDatabasePath ?? join(temporaryDirectory('sapilume-directory-db-'), 'sapilume.db');
  const database = openDatabase(databasePath, 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  if (options.reopenDatabasePath === undefined) database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database, new ReadModelStore(database)));
  const rawRepository = new SqliteSourceEvidenceRepository(database, new ReadModelStore(database));
  let entryRowScans = 0;
  let reconcilePageReads = 0;
  let sourceIdentityReads = 0;
  const sourceEvidenceRepository =
    options.countEntryRowScans === true || options.countReconcileReads === true
      ? new Proxy(rawRepository, {
          get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver) as unknown;
            if (property === 'listDirectoryEntries') {
              return (...args: unknown[]) => {
                entryRowScans += 1;
                return (value as (...parameters: unknown[]) => unknown).apply(target, args);
              };
            }
            if (property === 'listDirectoryReconcileEntriesPage') {
              return (...args: unknown[]) => {
                reconcilePageReads += 1;
                options.reconcilePageHook?.(reconcilePageReads);
                return (value as (...parameters: unknown[]) => unknown).apply(target, args);
              };
            }
            if (property === 'findSourceById') {
              return (...args: unknown[]) => {
                sourceIdentityReads += 1;
                return (value as (...parameters: unknown[]) => unknown).apply(target, args);
              };
            }
            return value;
          },
        })
      : rawRepository;
  const sourceEvidence = new SourceEvidence(sourceEvidenceRepository, dataLifecycle, new SqliteConfigurationRepository(database), options.officeParser ?? null);
  dataLifecycle.attachSourceDeletion({
    participants: [sourceEvidence],
    retryPolicy: { maxAttempts: options.maxAttempts ?? 3, delayMs: () => 1 },
    claimLeaseMs: 1_000,
  });
  const coordinator = new SourceDeletionCommandCoordinator({
    transact: <T>(operation: () => T) => database.transaction(operation),
    dataLifecycle,
    cognition: {
      cognitionHeadIdentity: () => ({
        watermark: 0,
        currentHeadDigest: '0'.repeat(64),
        activeHeadCount: 0,
      }),
      exclusiveSourceDeletionSnapshot: () =>
        Promise.resolve({
          watermark: 0,
          overflow: false,
          currentHeadDigest: '0'.repeat(64),
          deleteCount: 0,
          degradeCount: 0,
          keepCount: 0,
          items: [],
        }),
      retractExclusiveSourceCognitions: () => undefined,
    },
    sourceEvidence,
    activitySupport: {
      transaction: <T>(operation: () => T) => database.transaction(operation),
      activityLog: new ActivityLog(database),
      needsAttention: new NeedsAttention(database),
    },
  });
  let eligibilityCalls = 0;
  sourceEvidence.directorySync.attach({
    eligibility: {
      check: (input) => {
        eligibilityCalls += 1;
        options.eligibilityHook?.(eligibilityCalls);
        const eligibility = dataLifecycle.checkEligibility({
          useKind: 'DIRECTORY_SYNC',
          userId: input.userId,
          scope: exactDataUseScope({ binding: input.bindingId }),
        });
        return { eligible: eligibility.eligible, generation: eligibility.generation };
      },
    },
    deletion: {
      deleteMissingSource: (input) => {
        coordinator.request(input);
      },
    },
    fileRead: {
      read:
        options.fileRead ??
        ((input) => readDirectoryFileAtCut(input, (chunkIndex) => options.fileReadAfterChunk?.(input.absolutePath, chunkIndex), options.fileReadPlatform)),
    },
    rootRead: { read: options.rootRead ?? readDirectoryRootAtCut },
    retryPolicy: { maxAttempts: options.maxAttempts ?? 2, delayMs: () => 1 },
    claimLeaseMs: options.claimLeaseMs ?? 60_000,
  });
  const service = new SourceDirectorySyncService({
    transact: <T>(operation: () => T) => database.transaction(operation),
    dataLifecycle,
    sourceEvidence,
  });
  return {
    database,
    databasePath,
    closeDatabase: () => {
      const index = databases.indexOf(database);
      if (index === -1) return;
      database.close();
      databases.splice(index, 1);
    },
    dataLifecycle,
    sourceEvidence,
    service,
    entryRowScans: () => entryRowScans,
    reconcilePageReads: () => reconcilePageReads,
    sourceIdentityReads: () => sourceIdentityReads,
  };
}

export async function driveScans(directorySync: SourceDirectorySync, fixtureScanCount = 1): Promise<void> {
  const driver = createFixtureBoundedDriver({ label: 'directory scan drain', fixtureItemCount: fixtureScanCount, batchSize: 4 });
  try {
    for (;;) {
      const claims = directorySync.claimDue(Date.now(), 4);
      if (claims.length === 0) {
        driver.assertWorkComplete();
        return;
      }
      driver.recordWorkBatch(claims.map((claim) => claim.workId));
      for (const claim of claims) {
        await directorySync.executeClaim(claim, driver.signal);
      }
    }
  } finally {
    driver.dispose();
  }
}

afterEach(() => {
  runAllCleanups('global Source directory fixture cleanup failed', [
    ...databases
      .splice(0)
      .reverse()
      .map((database) => () => database.close()),
    ...directories
      .splice(0)
      .reverse()
      .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
  ]);
});
