import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataLifecycleStateCorrupt } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  createPortableArchiveCutDescriptor,
  createPortableSnapshotIdentity,
  portableContentPinDigest,
} from '../../modules/data-lifecycle/portable-archive-cut.js';
import { portableDirectoryIdentityScj1, portableFileIdentityScj1, portableTargetPathToken } from '../../modules/data-lifecycle/portable-archive-facts.js';
import type { PortableContentPin } from '../../modules/data-lifecycle/portable-archive-operation-contract.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import { discardRestoredPortableArchiveOperations, SqlitePortableArchiveOperationRepository } from './portable-archive-operation-repository.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

const digest = 'a'.repeat(64);
const operationId = '183f4d0b-6e4a-4e02-b25c-1d527d57a1b4';
const defaultPins: readonly PortableContentPin[] = [{ contentId: 'content-1', contentSha256: digest, expectedBytes: 7, pinGeneration: 1 }];

function repository() {
  const database = databaseAt(join(temporaryDirectory(), 'portable-operation.db'));
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('portable-user', 'en', 'done', 1, 1)`);
  return new SqlitePortableArchiveOperationRepository(database);
}

function snapshotIdentity(): Buffer {
  return createPortableSnapshotIdentity({
    dev: '1',
    ino: '2',
    mtimeNs: '3',
    sha256: digest,
    bytes: 7,
  });
}

function publishIntent() {
  return {
    targetParentIdentityScj1: portableDirectoryIdentityScj1({ dev: 1, ino: 2 }),
    targetLeafName: 'portable.sappa',
    targetPathToken: portableTargetPathToken({ parentPath: resolve('/portable-output'), leafName: 'portable.sappa' }),
    stagingIdentityScj1: portableFileIdentityScj1({ bytes: 7, dev: 1, ino: 3, mtimeNs: 4 }),
    expectedSha256: digest,
    expectedBytes: 7,
  };
}

function targetBinding() {
  const { stagingIdentityScj1: _stagingIdentityScj1, expectedSha256: _expectedSha256, expectedBytes: _expectedBytes, ...target } = publishIntent();
  return target;
}

function createdStagingIdentity(): Buffer {
  return portableFileIdentityScj1({ bytes: 0, dev: 1, ino: 3, mtimeNs: 3 });
}

function publishedFile() {
  return {
    publishedIdentityScj1: portableFileIdentityScj1({ bytes: 7, dev: 1, ino: 3, mtimeNs: 4 }),
    publishedSha256: digest,
    publishedBytes: 7,
  };
}

function stageCut(
  subject: SqlitePortableArchiveOperationRepository,
  input: {
    readonly pins?: readonly PortableContentPin[];
    readonly totalItems: number;
    readonly totalBytes: number;
    readonly nowMs: number;
    readonly pinDigest?: string;
    readonly snapshotSha256?: string;
    readonly snapshotBytes?: number;
  },
): boolean {
  const pins = input.pins ?? [];
  const descriptor = createPortableArchiveCutDescriptor({
    operationId,
    cutCreatedAtMs: 10,
    snapshotSha256: input.snapshotSha256 ?? digest,
    snapshotBytes: input.snapshotBytes ?? 7,
    pinCount: pins.length,
    pinDigest: input.pinDigest ?? portableContentPinDigest(pins),
    databaseSchema: { family: 'SAPILUME_GLOBAL_V1', version: 29 },
    restoreEpoch: 0,
  });
  return subject.stageCut({
    operationId,
    cutDescriptorScj1: descriptor,
    cutDescriptorSha256: createHash('sha256').update(descriptor).digest('hex'),
    totalItems: input.totalItems,
    totalBytes: input.totalBytes,
    nowMs: input.nowMs,
  });
}

function markCutReady(
  subject: SqlitePortableArchiveOperationRepository,
  input: {
    readonly pins?: readonly PortableContentPin[];
    readonly totalItems: number;
    readonly totalBytes: number;
    readonly nowMs: number;
    readonly pinDigest?: string;
    readonly snapshotSha256?: string;
    readonly snapshotBytes?: number;
  },
): boolean {
  return stageCut(subject, input) && subject.markCutReady(operationId, input.nowMs);
}

describe('portable archive operation repository', () => {
  it('selects one owned latest creation through the current index, independent of older progress and cleanup', () => {
    const database = databaseAt(join(temporaryDirectory(), 'portable-current.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('first-user', 'en', 'done', 1, 1)`);
    const subject = new SqlitePortableArchiveOperationRepository(database);
    expect(subject.findCurrent('first-user')).toBeNull();
    subject.createRequested({ operationId: 'older', userId: 'first-user', createdAtMs: 1, expiresAtMs: 100 });
    subject.createRequested({ operationId: 'tie-a', userId: 'first-user', createdAtMs: 2, expiresAtMs: 100 });
    subject.createRequested({ operationId: 'tie-z', userId: 'first-user', createdAtMs: 2, expiresAtMs: 100 });
    expect(subject.findCurrent('first-user')?.operationId).toBe('tie-z');
    expect(subject.findCurrent('other-user')).toBeNull();
    expect(subject.findCurrent("first-user' OR 1=1 --")).toBeNull();
    expect(subject.findCurrent('absent-user')).toBeNull();
    expect(subject.fail('older', 'SYNTHETIC_FAILURE', 90)).toBe(true);
    expect(subject.markCleanupPending('older', 91)).toBe(true);
    expect(subject.findCurrent('first-user')?.operationId).toBe('tie-z');
    expect(subject.cancel('tie-z', 92)).toBe(true);
    const read = vi.spyOn(database, 'get');
    expect(subject.findCurrent('first-user')).toMatchObject({ operationId: 'tie-z', state: 'CANCELLED' });
    expect(read).toHaveBeenCalledTimes(1);
    const [query, ...bindings] = read.mock.calls[0]!;
    read.mockRestore();
    expect(bindings).toEqual(['first-user']);
    expect(query).toMatch(/LIMIT\s+1\s*$/u);
    expect(database.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...bindings).map((row) => row.detail)).toEqual([
      expect.stringContaining('SEARCH operation USING INDEX dl_portable_archive_operations_current (user_id=?)'),
    ]);
  });

  it('accepts a pre-portable legacy database but rejects a partial portable schema', () => {
    const database = databaseAt(join(temporaryDirectory(), 'pre-portable-operation.db'));
    const subject = new SqlitePortableArchiveOperationRepository(database);

    expect(() => subject.assertInstallationLifecycleHandoffReady()).not.toThrow();
    database.run('CREATE TABLE dl_portable_archive_operations (operation_id TEXT PRIMARY KEY) STRICT');
    expect(() => subject.assertInstallationLifecycleHandoffReady()).toThrow('PORTABLE_ARCHIVE_LIFECYCLE_HANDOFF_SCHEMA_INCOMPLETE');
  });

  it('blocks installation handoff while portable archive work is still live', () => {
    const subject = repository();
    expect(() => subject.assertInstallationLifecycleHandoffReady()).not.toThrow();
    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 1, expiresAtMs: 2 });
    expect(() => subject.assertInstallationLifecycleHandoffReady()).toThrow('PORTABLE_ARCHIVE_LIFECYCLE_HANDOFF_BLOCKED');
  });

  it('keeps the portable operation state machine and pin inventory in the DataLifecycle owner', () => {
    const subject = repository();

    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });
    expect(subject.find(operationId)).toMatchObject({
      operationId,
      userId: 'portable-user',
      state: 'REQUESTED',
      cleanupState: 'PENDING',
    });
    expect(subject.beginPreparingCut(operationId, operationId, 11)).toBe(true);
    expect(subject.beginPreparingCut(operationId, operationId, 12)).toBe(false);
    expect(subject.recordSnapshotIdentity(operationId, snapshotIdentity(), 12)).toBe(true);
    expect(subject.insertPins(operationId, defaultPins)).toBe(1);
    expect(() => subject.insertPins(operationId, defaultPins)).toThrow(DataLifecycleStateCorrupt);
    expect(markCutReady(subject, { pins: defaultPins, totalItems: 1, totalBytes: 7, nowMs: 13 })).toBe(true);
    expect(subject.beginEncrypting(operationId, 14)).toBe(true);
    expect(subject.complete(operationId, 15)).toBe(false);
    expect(subject.fail(operationId, 'ARCHIVE_WRITE_FAILED', 15)).toBe(true);
    expect(subject.find(operationId)).toMatchObject({
      state: 'FAILED',
      failureReason: 'ARCHIVE_WRITE_FAILED',
    });
  });

  it('does not allow operation state changes or pins from another state', () => {
    const subject = repository();
    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });

    expect(subject.insertPins(operationId, defaultPins)).toBe(0);
    expect(subject.recordSnapshotIdentity(operationId, snapshotIdentity(), 11)).toBe(false);
    expect(markCutReady(subject, { totalItems: 0, totalBytes: 0, nowMs: 11 })).toBe(false);
  });

  it('atomically binds the cut descriptor to the recorded snapshot and ordered pin set', () => {
    const subject = repository();
    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });
    expect(subject.beginPreparingCut(operationId, operationId, 11)).toBe(true);
    expect(subject.recordSnapshotIdentity(operationId, snapshotIdentity(), 12)).toBe(true);
    expect(subject.insertPins(operationId, defaultPins)).toBe(1);

    expect(
      markCutReady(subject, {
        pins: defaultPins,
        totalItems: 1,
        totalBytes: 7,
        nowMs: 13,
        pinDigest: 'b'.repeat(64),
      }),
    ).toBe(false);
    expect(
      markCutReady(subject, {
        pins: defaultPins,
        totalItems: 1,
        totalBytes: 7,
        nowMs: 13,
        snapshotSha256: 'b'.repeat(64),
      }),
    ).toBe(false);
    expect(subject.find(operationId)).toMatchObject({ state: 'PREPARING_CUT' });
    expect(markCutReady(subject, { pins: defaultPins, totalItems: 1, totalBytes: 7, nowMs: 13 })).toBe(true);
  });

  it('freezes the O(n) pin inventory before the mutation-exclusive CUT_READY CAS', () => {
    const subject = repository();
    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });
    expect(subject.beginPreparingCut(operationId, operationId, 11)).toBe(true);
    expect(subject.recordSnapshotIdentity(operationId, snapshotIdentity(), 12)).toBe(true);
    expect(subject.insertPins(operationId, defaultPins)).toBe(1);
    expect(stageCut(subject, { pins: defaultPins, totalItems: 1, totalBytes: 7, nowMs: 13 })).toBe(true);
    expect(subject.insertPins(operationId, [{ contentId: 'content-2', contentSha256: digest, expectedBytes: 1, pinGeneration: 1 }])).toBe(0);
    expect(subject.markCutReady(operationId, 14)).toBe(true);
    expect(subject.find(operationId)).toMatchObject({ state: 'CUT_READY', totalItems: 1, totalBytes: 7 });
  });

  it('validates the complete pin denominator across multiple persisted batches', () => {
    const subject = repository();
    const pins = Array.from(
      { length: 1_001 },
      (_, index): PortableContentPin => ({
        contentId: `content-${String(index).padStart(4, '0')}`,
        contentSha256: digest,
        expectedBytes: index + 1,
        pinGeneration: 1,
      }),
    );
    const totalBytes = pins.reduce((total, pin) => total + pin.expectedBytes, 0);

    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });
    expect(subject.beginPreparingCut(operationId, operationId, 11)).toBe(true);
    expect(subject.recordSnapshotIdentity(operationId, snapshotIdentity(), 12)).toBe(true);
    expect(subject.insertPins(operationId, pins.slice(0, 1_000))).toBe(1_000);
    expect(subject.insertPins(operationId, pins.slice(1_000))).toBe(1);
    expect(
      markCutReady(subject, {
        pins,
        totalItems: pins.length,
        totalBytes,
        nowMs: 13,
      }),
    ).toBe(true);
  });

  it('persists publication intent before publication and only completes after verified cleanup', () => {
    const subject = repository();
    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });
    expect(subject.beginPreparingCut(operationId, operationId, 11)).toBe(true);
    expect(subject.recordSnapshotIdentity(operationId, snapshotIdentity(), 12)).toBe(true);
    expect(markCutReady(subject, { totalItems: 1, totalBytes: 7, nowMs: 13 })).toBe(true);
    expect(subject.beginEncrypting(operationId, 14)).toBe(true);
    expect(
      subject.updateProgress({
        operationId,
        state: 'ENCRYPTING',
        completedItems: 1,
        completedBytes: 7,
        nowMs: 15,
      }),
    ).toBe(true);
    expect(subject.recordTargetBinding(operationId, targetBinding(), 15)).toBe(true);
    expect(subject.recordStagingIdentity(operationId, createdStagingIdentity(), 15)).toBe(true);
    expect(subject.recordStagingIdentity(operationId, createdStagingIdentity(), 15)).toBe(false);
    expect(subject.find(operationId)?.stagingIdentityScj1).toEqual(createdStagingIdentity());
    expect(subject.beginVerifying(operationId, 16)).toBe(true);
    expect(subject.recordPublishIntent(operationId, publishIntent(), 17)).toBe(true);
    expect(subject.beginPublishing(operationId, 18)).toBe(true);
    expect(subject.recordPublishedFile(operationId, publishedFile(), 19)).toBe(true);
    expect(subject.complete(operationId, 20)).toBe(false);
    expect(subject.markResourcesReleased(operationId, 20)).toBe(true);
    expect(subject.complete(operationId, 21)).toBe(true);
    expect(subject.find(operationId)).toMatchObject({
      state: 'COMPLETED',
      cleanupState: 'RELEASED',
      completedItems: 1,
      completedBytes: 7,
      publishedFile: { publishedSha256: digest, publishedBytes: 7 },
    });
  });

  it('round-trips a published cleanup retry through find, recovery listing and repository restart', () => {
    const database = databaseAt(join(temporaryDirectory(), 'portable-operation-cleanup-retry.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('portable-user', 'en', 'done', 1, 1)`);
    const subject = new SqlitePortableArchiveOperationRepository(database);

    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });
    expect(subject.beginPreparingCut(operationId, operationId, 11)).toBe(true);
    expect(subject.recordSnapshotIdentity(operationId, snapshotIdentity(), 12)).toBe(true);
    expect(markCutReady(subject, { totalItems: 1, totalBytes: 7, nowMs: 13 })).toBe(true);
    expect(subject.beginEncrypting(operationId, 14)).toBe(true);
    expect(subject.recordTargetBinding(operationId, targetBinding(), 15)).toBe(true);
    expect(subject.recordStagingIdentity(operationId, createdStagingIdentity(), 15)).toBe(true);
    expect(subject.beginVerifying(operationId, 16)).toBe(true);
    expect(subject.recordPublishIntent(operationId, publishIntent(), 17)).toBe(true);
    expect(subject.beginPublishing(operationId, 18)).toBe(true);
    expect(subject.recordPublishedFile(operationId, publishedFile(), 19)).toBe(true);
    if (process.platform === 'win32') {
      const published = subject.find(operationId);
      database.exec(`CREATE TEMP TRIGGER reject_cleanup_receipt BEFORE UPDATE OF cleanup_state ON dl_portable_archive_operations
        WHEN NEW.cleanup_state = 'CLEANUP_PENDING'
        BEGIN SELECT RAISE(ABORT, 'injected cleanup receipt write failure'); END`);
      try {
        expect(() => subject.markCleanupPending(operationId, 20)).toThrow('injected cleanup receipt write failure');
        expect(subject.find(operationId)).toEqual(published);
      } finally {
        database.exec('DROP TRIGGER reject_cleanup_receipt');
      }
    }
    expect(subject.markCleanupPending(operationId, 20)).toBe(true);
    expect(subject.find(operationId)).toMatchObject({ state: 'CLEANUP_PENDING', cleanupState: 'CLEANUP_PENDING' });
    expect(subject.listRecoveryCandidates({ nowMs: 20, limit: 128 })).toMatchObject([
      { operationId, state: 'CLEANUP_PENDING', cleanupState: 'CLEANUP_PENDING' },
    ]);

    const restarted = new SqlitePortableArchiveOperationRepository(database);
    expect(restarted.find(operationId)).toMatchObject({ state: 'CLEANUP_PENDING', cleanupState: 'CLEANUP_PENDING' });
    if (process.platform === 'win32') {
      const pending = restarted.find(operationId);
      expect(restarted.markCleanupPending(operationId, 21)).toBe(true);
      expect(restarted.markCleanupPending(operationId, 22)).toBe(true);
      expect(restarted.find(operationId)).toEqual(pending);
      expect(restarted.markCleanupPending('missing-operation', 22)).toBe(false);
      restarted.createRequested({ operationId: 'not-published', userId: 'portable-user', createdAtMs: 10, expiresAtMs: 100 });
      expect(restarted.markCleanupPending('not-published', 22)).toBe(false);
    }
    expect(restarted.markResourcesReleased(operationId, 21)).toBe(true);
    if (process.platform === 'win32') expect(restarted.markCleanupPending(operationId, 22)).toBe(false);
    expect(restarted.complete(operationId, 22)).toBe(true);
    expect(restarted.find(operationId)).toMatchObject({ state: 'COMPLETED', cleanupState: 'RELEASED' });
  });

  it('never upgrades a post-create staging identity to a different inode at publication intent', () => {
    const subject = repository();
    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });
    expect(subject.beginPreparingCut(operationId, operationId, 11)).toBe(true);
    expect(subject.recordSnapshotIdentity(operationId, snapshotIdentity(), 12)).toBe(true);
    expect(markCutReady(subject, { totalItems: 1, totalBytes: 7, nowMs: 13 })).toBe(true);
    expect(subject.beginEncrypting(operationId, 14)).toBe(true);
    expect(subject.recordTargetBinding(operationId, targetBinding(), 15)).toBe(true);
    expect(subject.recordStagingIdentity(operationId, createdStagingIdentity(), 15)).toBe(true);
    expect(subject.beginVerifying(operationId, 16)).toBe(true);
    const intent = publishIntent();
    expect(
      subject.recordPublishIntent(
        operationId,
        {
          ...intent,
          stagingIdentityScj1: portableFileIdentityScj1({ bytes: 7, dev: 1, ino: 4, mtimeNs: 4 }),
        },
        17,
      ),
    ).toBe(false);
    expect(subject.find(operationId)).toMatchObject({ state: 'VERIFYING', publishIntent: null });
  });

  it('keeps a failed outcome when cleanup requires a later retry', () => {
    const subject = repository();
    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });
    expect(subject.beginPreparingCut(operationId, operationId, 11)).toBe(true);
    expect(subject.fail(operationId, 'SNAPSHOT_OPEN_FAILED', 12)).toBe(true);
    expect(subject.markCleanupPending(operationId, 13)).toBe(true);
    expect(subject.find(operationId)).toMatchObject({ state: 'FAILED', cleanupState: 'CLEANUP_PENDING' });
    expect(subject.markResourcesReleased(operationId, 14)).toBe(true);
    expect(subject.find(operationId)).toMatchObject({ state: 'FAILED', cleanupState: 'RELEASED' });
  });

  it('does not release pins from an active pre-publication operation', () => {
    const subject = repository();
    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });
    expect(subject.markResourcesReleased(operationId, 11)).toBe(false);
    expect(subject.beginPreparingCut(operationId, operationId, 11)).toBe(true);
    expect(subject.markResourcesReleased(operationId, 12)).toBe(false);
  });

  it('does not cancel once independent verification or publication intent has begun', () => {
    const subject = repository();
    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });
    expect(subject.beginPreparingCut(operationId, operationId, 11)).toBe(true);
    expect(subject.recordSnapshotIdentity(operationId, snapshotIdentity(), 12)).toBe(true);
    expect(markCutReady(subject, { totalItems: 1, totalBytes: 7, nowMs: 13 })).toBe(true);
    expect(subject.beginEncrypting(operationId, 14)).toBe(true);
    expect(subject.recordTargetBinding(operationId, targetBinding(), 15)).toBe(true);
    expect(subject.beginVerifying(operationId, 15)).toBe(true);
    expect(subject.cancel(operationId, 16)).toBe(false);
    expect(subject.recordPublishIntent(operationId, publishIntent(), 17)).toBe(true);
    expect(subject.cancel(operationId, 18)).toBe(false);
  });

  it('selects only unfinished or unreleased operations for bounded startup recovery', () => {
    const subject = repository();
    expect(subject.listRecoveryCandidates({ nowMs: 10, limit: 128 })).toEqual([]);
    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });
    expect(subject.listRecoveryCandidates({ nowMs: 10, limit: 1 })).toMatchObject([{ operationId, state: 'REQUESTED' }]);
    expect(() => subject.listRecoveryCandidates({ nowMs: 10, limit: 0 })).toThrow(DataLifecycleStateCorrupt);
  });

  it('pages one immutable recovery window without selecting rows updated by an earlier page', () => {
    const subject = repository();
    subject.createRequested({ operationId: 'recovery-a', userId: 'portable-user', createdAtMs: 1, expiresAtMs: 2 });
    subject.createRequested({ operationId: 'recovery-b', userId: 'portable-user', createdAtMs: 2, expiresAtMs: 3 });

    const first = subject.listRecoveryCandidates({ nowMs: 10, beforeUpdatedAtMs: 10, limit: 1 });
    expect(first).toMatchObject([{ operationId: 'recovery-a', updatedAtMs: 1 }]);
    expect(subject.fail('recovery-a', 'PORTABLE_EXPORT_INTERRUPTED', 10)).toBe(true);
    expect(subject.markResourcesReleased('recovery-a', 10)).toBe(true);

    expect(
      subject.listRecoveryCandidates({
        nowMs: 10,
        beforeUpdatedAtMs: 10,
        limit: 1,
        after: { updatedAtMs: first[0]!.updatedAtMs, operationId: first[0]!.operationId },
      }),
    ).toMatchObject([{ operationId: 'recovery-b', updatedAtMs: 2 }]);
  });

  it('keeps transition timestamps monotonic when the wall clock moves backwards', () => {
    const subject = repository();
    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 20 });
    expect(subject.beginPreparingCut(operationId, operationId, 15)).toBe(true);
    expect(subject.recordSnapshotIdentity(operationId, snapshotIdentity(), 12)).toBe(true);
    expect(subject.fail(operationId, 'PORTABLE_EXPORT_INTERRUPTED', 11)).toBe(true);
    expect(subject.find(operationId)).toMatchObject({ updatedAtMs: 15, completedAtMs: 15 });
  });

  it('enumerates unexpired cuts for a database replacement and discards restored rows with their pins', () => {
    const database = databaseAt(join(temporaryDirectory(), 'portable-restored-operation.db'));
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('portable-user', 'en', 'done', 1, 1)`);
    const subject = new SqlitePortableArchiveOperationRepository(database);
    subject.createRequested({ operationId, userId: 'portable-user', createdAtMs: 10, expiresAtMs: 1_000 });
    expect(subject.beginPreparingCut(operationId, operationId, 11)).toBe(true);
    expect(subject.recordSnapshotIdentity(operationId, snapshotIdentity(), 12)).toBe(true);
    expect(subject.insertPins(operationId, defaultPins)).toBe(1);
    expect(markCutReady(subject, { pins: defaultPins, totalItems: 1, totalBytes: 7, nowMs: 13 })).toBe(true);

    expect(subject.listDatabaseReplacementCandidates({ limit: 128 })).toMatchObject([{ operationId, state: 'CUT_READY' }]);
    discardRestoredPortableArchiveOperations(database);
    expect(subject.find(operationId)).toBeNull();
    expect(database.get('SELECT 1 FROM dl_portable_content_pins')).toBeUndefined();
  });
});
