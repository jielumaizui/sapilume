import { afterEach, describe, expect, it } from 'vitest';

import type { PortableArchiveFileIdentityV1 } from '../../composition/portable-archive-file-identity.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqlitePortableRestoreOperationRepository } from './portable-restore-operation-repository.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

const identity: PortableArchiveFileIdentityV1 = {
  schema: 'PORTABLE_ARCHIVE_FILE_IDENTITY_V1',
  platform: 'darwin',
  canonicalPathSha256: 'a'.repeat(64),
  deviceIdDecimal: '1',
  inodeDecimal: '2',
  sizeBytesDecimal: '3',
  mtimeNsDecimal: '4',
  archiveSha256: 'b'.repeat(64),
};

function repository() {
  const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  return { database, store: new SqlitePortableRestoreOperationRepository(database) };
}

describe('portable restore operation owner', () => {
  it('owns the exact preview through handed-off transition chain with CAS bindings', () => {
    const { store } = repository();
    const preview = store.createPreviewed({
      operationId: 'restore-1',
      userId: 'user-1',
      archiveFileIdentity: identity,
      expectedStoreRevision: 7,
      expectedActivePairRevision: 8,
      targetEmptyStateDigest: 'c'.repeat(64),
      targetRestoreEpoch: 4,
      nextRestoreEpoch: 9,
      createdAtMs: 10,
    });
    expect(preview.state).toBe('PREVIEWED');
    expect(preview.previewBindingDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(
      store.confirm({
        operationId: 'restore-1',
        expectedPreviewBindingDigest: 'd'.repeat(64),
        archiveFileIdentity: identity,
        targetEmptyStateDigest: 'c'.repeat(64),
        confirmedAtMs: 11,
      }),
    ).toBe(false);
    expect(
      store.confirm({
        operationId: 'restore-1',
        expectedPreviewBindingDigest: preview.previewBindingDigest,
        archiveFileIdentity: identity,
        targetEmptyStateDigest: 'c'.repeat(64),
        confirmedAtMs: 11,
      }),
    ).toBe(true);
    expect(
      store.beginStaging({
        operationId: 'restore-1',
        stagingDataGenerationId: 'data-generation-2',
        stagingGenerationPathToken: 'generation/path/token',
        nowMs: 10,
      }),
    ).toBe(false);
    expect(
      store.beginStaging({
        operationId: 'restore-1',
        stagingDataGenerationId: 'data-generation-2',
        stagingGenerationPathToken: 'generation/path/token',
        nowMs: 12,
      }),
    ).toBe(true);
    expect(store.markValidated('restore-1', 11)).toBe(false);
    expect(store.markValidated('restore-1', 13)).toBe(true);
    expect(store.prepareHandoff('restore-1', 'e'.repeat(64), 12)).toBe(false);
    expect(store.prepareHandoff('restore-1', 'e'.repeat(64), 14)).toBe(true);
    expect(store.markHandedOff('restore-1', 13)).toBe(false);
    expect(store.markHandedOff('restore-1', 15)).toBe(true);
    expect(store.find('restore-1')).toMatchObject({
      state: 'HANDED_OFF',
      confirmationBindingDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
      handoffDigest: 'e'.repeat(64),
      handedOffAtMs: 15,
    });
    expect(store.markHandedOff('restore-1', 16)).toBe(false);
  });

  it('keeps cleanup as the only post-staging failure path and clears staging identity before FAILED', () => {
    const { store } = repository();
    const preview = store.createPreviewed({
      operationId: 'restore-2',
      userId: 'user-1',
      archiveFileIdentity: identity,
      expectedStoreRevision: 0,
      expectedActivePairRevision: 0,
      targetEmptyStateDigest: 'f'.repeat(64),
      targetRestoreEpoch: 0,
      nextRestoreEpoch: 1,
      createdAtMs: 1,
    });
    store.confirm({
      operationId: 'restore-2',
      expectedPreviewBindingDigest: preview.previewBindingDigest,
      archiveFileIdentity: identity,
      targetEmptyStateDigest: 'f'.repeat(64),
      confirmedAtMs: 2,
    });
    store.beginStaging({
      operationId: 'restore-2',
      stagingDataGenerationId: 'staging-data',
      stagingGenerationPathToken: 'staging-token',
      nowMs: 3,
    });
    expect(store.markValidated('restore-2', 4)).toBe(true);
    expect(store.prepareHandoff('restore-2', 'e'.repeat(64), 5)).toBe(true);
    expect(store.markCleanupPending('restore-2', 'STAGING_VALIDATION_FAILED', 6)).toBe(true);
    expect(store.failAfterCleanup('restore-2', 'STAGING_VALIDATION_FAILED', 7)).toBe(true);
    expect(store.find('restore-2')).toMatchObject({
      state: 'FAILED',
      failureCode: 'STAGING_VALIDATION_FAILED',
      handoffDigest: null,
      stagingDataGenerationId: null,
      stagingGenerationPathToken: null,
      cleanupCompletedAtMs: 7,
    });
  });

  it('rejects persisted identity corruption instead of treating it as a new preview', () => {
    const { database, store } = repository();
    store.createPreviewed({
      operationId: 'restore-3',
      userId: 'user-1',
      archiveFileIdentity: identity,
      expectedStoreRevision: 0,
      expectedActivePairRevision: 0,
      targetEmptyStateDigest: '1'.repeat(64),
      targetRestoreEpoch: 0,
      nextRestoreEpoch: 1,
      createdAtMs: 1,
    });
    database.run(
      `UPDATE dl_portable_restore_operations SET archive_file_identity_json = ? WHERE operation_id = 'restore-3'`,
      JSON.stringify({ ...identity, unknown: true }),
    );
    expect(() => store.find('restore-3')).toThrow('PORTABLE_RESTORE_OPERATION_CORRUPT');
  });

  it('rejects regressing transition clocks and removes the sole user operation by exact CAS', () => {
    const { store } = repository();
    const preview = store.createPreviewed({
      operationId: 'restore-4',
      userId: 'user-1',
      archiveFileIdentity: identity,
      expectedStoreRevision: 0,
      expectedActivePairRevision: 0,
      targetEmptyStateDigest: '2'.repeat(64),
      targetRestoreEpoch: 0,
      nextRestoreEpoch: 1,
      createdAtMs: 10,
    });
    expect(
      store.confirm({
        operationId: preview.operationId,
        expectedPreviewBindingDigest: preview.previewBindingDigest,
        archiveFileIdentity: identity,
        targetEmptyStateDigest: preview.targetEmptyStateDigest,
        confirmedAtMs: 9,
      }),
    ).toBe(false);
    expect(store.findForUser('user-1')).toEqual(preview);
    expect(store.remove(preview.operationId, 'user-1', 9)).toBe(false);
    expect(store.remove(preview.operationId, 'user-1', preview.updatedAtMs)).toBe(true);
    expect(store.findForUser('user-1')).toBeNull();
  });
});
