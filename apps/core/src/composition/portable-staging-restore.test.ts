import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteCognitionPortableExportRepository } from '../adapters/sqlite/cognition-portable-export-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { SqliteModelProfileRepository } from '../adapters/sqlite/model-profile-repository.js';
import { SqlitePortableArchiveOperationRepository } from '../adapters/sqlite/portable-archive-operation-repository.js';
import { SqliteSourceEvidencePortableExportRepository } from '../adapters/sqlite/source-evidence-portable-export-repository.js';
import { portableSourceStableOriginKey } from '../adapters/sqlite/source-evidence-portable-restore-repository.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { SourceExactQuoteIndexWork } from '../modules/source-evidence/source-exact-quote-index-work.js';
import { SourceWebCommitService } from '../modules/source-evidence/source-web-commit-service.js';
import { freezeModelDestination } from '../modules/user-control/user-control-contract.js';
import { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { OwnerWorkRegistry } from '../support/durable-work/owner-work-registry.js';
import { SqliteCognitionLexicalStore } from '../support/lexical-index/cognition-lexical-store.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { SourceLibraryReadModel } from '../support/read-models/source-library-read-model.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../test-support/global-schema-test-support.js';
import { MemoryPortableInventoryJournal, MemoryPortableRelationshipIndex, portableTestArchive } from '../test-support/portable-archive-test-support.js';
import { commitReadableWebFixture } from '../test-support/readable-web-source-fixture.js';
import { commitFileFixture } from '../test-support/source-evidence-fixture.js';
import { openDatabase as openPlatformDatabase } from './database-platform-policy.js';
import { PortableArchiveExportCoordinator } from './portable-archive-export.js';
import * as portableArchiveReader from './portable-archive-reader.js';
import { restorePortableArchiveToStaging, verifyPortableOwnerReferences } from './portable-staging-restore.js';
import { baselineReadModelPublication } from './read-model-publication.js';
import { createSourceEvidencePersistenceComposition } from './source-evidence-persistence-composition.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(() => {
  try {
    harness.cleanup();
  } finally {
    vi.useRealTimers();
  }
});

async function restoreSuccessfully(input: Parameters<typeof restorePortableArchiveToStaging>[0]) {
  const restoring = restorePortableArchiveToStaging(input);
  await expect(restoring).resolves.toMatchObject({ checks: { portableRoundTripCheck: 'PASSED' } });
  return restoring;
}

function exportRunner(admissionGate: ApplicationAdmissionGate): DurableWorkRunner {
  return new DurableWorkRunner({
    registry: new OwnerWorkRegistry(),
    admissionGate,
    lanes: {
      CAPTURE: { claimLimit: 1, concurrency: 1 },
      MODEL: { claimLimit: 1, concurrency: 1 },
      MAINTENANCE: { claimLimit: 1, concurrency: 1 },
    },
    onUnexpectedFailure: () => undefined,
  });
}

describe('portable staging restore', () => {
  it.each(['OPENAI_COMPATIBLE', 'OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const)(
    'round trips %s and JSON mode only as an untrusted candidate',
    async (adapterKind) => {
      const sourceDataDir = temporaryDirectory();
      const sourceDatabase = databaseAt(join(sourceDataDir, 'sapilume.db'));
      runMigrations(sourceDatabase, defaultMigrationsDir);
      sourceDatabase.run("INSERT INTO uc_users VALUES ('archive-user', 'en', 'done', 1, 1)");
      const endpointUrl = 'https://models.example/request';
      const limits = { kind: 'LLM' as const, inputBudgetTokens: 8192, outputBudgetTokens: 2048, timeoutMs: 30000, structuredOutput: 'json_object' as const };
      new SqliteModelProfileRepository(sourceDatabase).insertProfile({
        profileId: 'profile-1',
        role: 'LLM',
        adapterKind,
        endpointUrl,
        modelId: 'exact-model',
        destination: freezeModelDestination(endpointUrl)!,
        limits,
        credentialRef: 'private-ref',
        credentialFingerprint: 'private-fingerprint',
        capabilityFingerprint: 'private-capability',
        state: 'active',
        generation: 4,
        createdAtMs: 1,
        updatedAtMs: 2,
      });
      const admissionGate = new ApplicationAdmissionGate();
      const exporter = new PortableArchiveExportCoordinator({
        liveDatabase: sourceDatabase,
        operationStore: new SqlitePortableArchiveOperationRepository(sourceDatabase),
        admissionGate,
        durableWorkRunner: exportRunner(admissionGate),
        dataDir: sourceDataDir,
        sqliteBusyTimeoutMs: 1000,
        nowMs: () => 10,
      });
      const preview = await exporter.createPreview({
        operationId: '3e720f31-0933-412d-94d2-f17b16cb8fa4',
        userId: 'archive-user',
        nowMs: 10,
        expiresAtMs: 100,
      });
      const archivePath = join(temporaryDirectory(), 'protocol.sappa');
      await exporter.export({ operationId: preview.operationId, passphrase: 'protocol portable passphrase', destinationPath: archivePath, nowMs: 11 });
      const restored = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
      runMigrations(restored, defaultMigrationsDir);
      await restoreSuccessfully({
        database: restored,
        readModelPublication: baselineReadModelPublication,
        chunks: [readFileSync(archivePath)],
        passphrase: 'protocol portable passphrase',
        inventory: new MemoryPortableInventoryJournal(),
        relationships: new MemoryPortableRelationshipIndex(),
        restoredAtMs: 12,
        targetRestoreEpoch: 0,
        installation: { installationId: 'installation-1', controlCenterPort: 43119, dataGenerationId: 'generation-1', activePairBindingId: 'binding-1' },
      });
      expect(new SqliteModelProfileRepository(restored).findProfileById('profile-1')).toMatchObject({
        adapterKind,
        limits,
        endpointUrl,
        state: 'candidate',
        generation: 1,
        credentialRef: null,
        credentialFingerprint: null,
        capabilityFingerprint: null,
      });
      expect(restored.all('PRAGMA foreign_key_check')).toEqual([]);
    },
  );
  it('archives a readable Web Source but restores it without a live search or cognition trust receipt', async () => {
    const sourceDataDir = temporaryDirectory();
    const sourceDatabase = databaseAt(join(sourceDataDir, 'sapilume.db'));
    runMigrations(sourceDatabase, defaultMigrationsDir);
    sourceDatabase.run("INSERT INTO uc_users VALUES ('archive-user', 'en', 'done', 1, 1)");
    const nowMs = Date.UTC(2026, 8, 23, 4, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(nowMs);
    const web = commitReadableWebFixture(
      sourceDatabase,
      new SourceWebCommitService(createSourceEvidencePersistenceComposition(sourceDatabase, new ReadModelStore(sourceDatabase)).repository),
      'archive-user',
      nowMs,
    );
    const exportGate = new ApplicationAdmissionGate();
    const exportCoordinator = new PortableArchiveExportCoordinator({
      liveDatabase: sourceDatabase,
      operationStore: new SqlitePortableArchiveOperationRepository(sourceDatabase),
      admissionGate: exportGate,
      durableWorkRunner: exportRunner(exportGate),
      dataDir: sourceDataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: () => nowMs + 1,
    });
    const preview = await exportCoordinator.createPreview({
      operationId: '3e720f31-0933-412d-94d2-f17b16cb8fa4',
      userId: 'archive-user',
      nowMs: nowMs + 1,
      expiresAtMs: nowMs + 100,
    });
    const archivePath = join(temporaryDirectory(), 'web.sappa');
    await exportCoordinator.export({ operationId: preview.operationId, passphrase: 'web portable passphrase', destinationPath: archivePath, nowMs: nowMs + 2 });
    vi.setSystemTime(nowMs + 3);
    sourceDatabase.run('UPDATE se_web_source_receipts SET expires_at_ms = ? WHERE source_id = ?', Date.now() - 1, web.sourceId);
    expect(() => [...new SqliteSourceEvidencePortableExportRepository(sourceDatabase).originFacts()]).toThrow(
      'Expired Web content must be removed before portable export',
    );
    await expect(
      exportCoordinator.createPreview({
        operationId: '8ed994de-d1f6-4949-96ee-19a80bbd7ef4',
        userId: 'archive-user',
        nowMs: nowMs + 3,
        expiresAtMs: nowMs + 100,
      }),
    ).rejects.toThrow('portable archive cut could not be prepared');

    const restoredDataDir = temporaryDirectory();
    const restored = databaseAt(join(restoredDataDir, 'sapilume.db'));
    runMigrations(restored, defaultMigrationsDir);
    await restoreSuccessfully({
      database: restored,
      readModelPublication: baselineReadModelPublication,
      chunks: [readFileSync(archivePath)],
      passphrase: 'web portable passphrase',
      inventory: new MemoryPortableInventoryJournal(),
      relationships: new MemoryPortableRelationshipIndex(),
      restoredAtMs: nowMs + 3,
      targetRestoreEpoch: 0,
      installation: {
        installationId: 'installation-web-1',
        controlCenterPort: 43119,
        dataGenerationId: 'data-generation-web-1',
        activePairBindingId: 'binding-web-1',
      },
    });
    expect(restored.get('SELECT source_kind, portable_origin_id FROM se_sources WHERE source_id = ?', web.sourceId)).toEqual({
      source_kind: 'WEB',
      portable_origin_id: expect.any(String),
    });
    expect(restored.get('SELECT COUNT(*) AS count FROM se_web_source_receipts')).toEqual({ count: 0 });
    expect(restored.get('SELECT canonical_url, publisher, expires_at_ms FROM se_portable_web_sources WHERE source_id = ?', web.sourceId)).toEqual({
      canonical_url: 'https://example.org/report',
      publisher: 'Example Institute',
      expires_at_ms: nowMs + 30 * 86_400_000,
    });
    expect(
      restored
        .get<{ payload: Buffer }>(
          `SELECT content.payload FROM se_content_objects AS content
       JOIN se_source_revisions AS revision ON revision.content_id = content.content_id
       WHERE revision.source_id = ?`,
          web.sourceId,
        )
        ?.payload.toString('utf8'),
    ).toBe('Public report paragraph.');
    restored.run('UPDATE se_portable_web_sources SET content_sha256 = ? WHERE source_id = ?', 'b'.repeat(64), web.sourceId);
    expect(() => verifyPortableOwnerReferences(restored)).toThrow('PORTABLE_STAGING_OWNER_REFERENTIAL_INVALID');
    restored.run('UPDATE se_portable_web_sources SET content_sha256 = ? WHERE source_id = ?', web.contentSha256, web.sourceId);
    const restoredSource = new SourceEvidence(createSourceEvidencePersistenceComposition(restored, new ReadModelStore(restored)).repository, {
      deletionBarrierFor: () => null,
    });
    expect(restoredSource.read({ mode: 'EXACT_SPANS', purpose: 'AUTOMATIC_COVERAGE', evidenceSpanIds: [web.evidenceSpanIds[0]!] }).spans[0]).toMatchObject({
      quote: '',
      eligibleForCognition: false,
    });
    sourceDatabase.run('UPDATE se_web_source_receipts SET expires_at_ms = ? WHERE source_id = ?', nowMs + 30 * 86_400_000, web.sourceId);
    for (const [database, provenance] of [
      [sourceDatabase, 'LIVE_RECEIPT'],
      [restored, 'PORTABLE_UNTRUSTED'],
    ] as const) {
      const persistence = createSourceEvidencePersistenceComposition(database, new ReadModelStore(database));
      const lifecycle = new SqliteDataLifecycleRepository(database, new ReadModelStore(database));
      const source = new SourceEvidence(persistence.repository, new DataLifecycle(lifecycle));
      const read = () => source.read({ mode: 'EXACT_SPANS', purpose: 'USER_INSPECTION', evidenceSpanIds: [...web.evidenceSpanIds] }).spans[0];
      const expected = {
        quote: 'Public report paragraph.',
        eligibleForCognition: provenance === 'LIVE_RECEIPT',
        eligibleForContext: provenance === 'LIVE_RECEIPT',
      };
      expect(read()).toMatchObject(expected);
      const library = new SourceLibraryReadModel(database);
      library.applySources([web.sourceId], nowMs + 3);
      expect(library.row(web.sourceId)).toMatchObject({ sourceKind: 'WEB', lifecycleState: 'ACTIVE' });
      expect(source.inspectSource(web.sourceId)).toMatchObject({ web: { provenance, expiresAtMs: nowMs + 30 * 86_400_000 }, spans: [expected] });
      for (const purpose of ['AUTOMATIC_COVERAGE', 'EXPLICIT_COMMAND', 'COGNITION_CONSOLIDATION', 'CONTEXT_ELIGIBILITY', 'CONTEXT_PACKAGING'] as const) {
        expect(source.read({ mode: 'EXACT_SPANS', purpose, evidenceSpanIds: [...web.evidenceSpanIds] }).spans[0]).toMatchObject(
          provenance === 'LIVE_RECEIPT' ? expected : { quote: '', eligibleForCognition: false, eligibleForContext: false },
        );
      }
      if (provenance === 'PORTABLE_UNTRUSTED') {
        expect(source.readSourceRecord(web.sourceId)).toBeNull();
        expect(() => source.evidenceProvenance(web.evidenceSpanIds)).toThrow('provenance projection requires exact eligible spans');
        expect(source.read({ mode: 'AROUND_REVISION', purpose: 'LOCAL_CONTEXT', sourceRevisionId: web.sourceRevisionId, window: 0 }).spans[0]).toMatchObject({
          quote: '',
          eligibleForContext: false,
        });
      }
      const table = provenance === 'LIVE_RECEIPT' ? 'se_web_source_receipts' : 'se_portable_web_sources';
      const cases = [
        ['expiry boundary', `UPDATE ${table} SET expires_at_ms = ${Date.now()} WHERE source_id = ?`, false],
        ['already expired', `UPDATE ${table} SET expires_at_ms = ${Date.now() - 1} WHERE source_id = ?`, false],
        ['delete pending', "UPDATE se_sources SET lifecycle_state = 'DELETE_PENDING' WHERE source_id = ?", false],
        ['content removed', "UPDATE se_sources SET lifecycle_state = 'CONTENT_REMOVED' WHERE source_id = ?", false],
        [
          'missing payload',
          `UPDATE se_content_objects SET payload = NULL, removed_at_ms = 1
           WHERE content_id IN (SELECT content_id FROM se_source_revisions WHERE source_id = ?)`,
          false,
        ],
        ['corrupt provenance digest', `UPDATE ${table} SET content_sha256 = '${'b'.repeat(64)}' WHERE source_id = ?`, true],
        [
          'corrupt payload',
          `UPDATE se_content_objects SET payload = CAST('corrupt report' AS BLOB)
           WHERE content_id IN (SELECT content_id FROM se_source_revisions WHERE source_id = ?)`,
          true,
        ],
      ] as const;
      for (const [label, sql, corrupt] of cases) {
        database.exec('SAVEPOINT web_read_matrix');
        try {
          database.run(sql, web.sourceId);
          if (corrupt) {
            expect(read, label).toThrowError(expect.objectContaining({ code: 'SOURCE_EVIDENCE_STATE_CORRUPT' }));
            expect(() => source.inspectSource(web.sourceId), label).toThrow();
          } else {
            expect(read(), label).toMatchObject({ quote: '', eligibleForCognition: false, eligibleForContext: false });
            expect(source.inspectSource(web.sourceId), label).toBeNull();
          }
        } finally {
          database.exec('ROLLBACK TO web_read_matrix; RELEASE web_read_matrix');
        }
        expect(read(), `restored ${label}`).toMatchObject(expected);
      }
      database.exec('SAVEPOINT web_tombstone');
      try {
        lifecycle.insertSourceTombstone({ sourceId: web.sourceId, generation: 1, sourceGeneration: 1, nowMs });
        expect(read()).toMatchObject({ quote: '', eligibleForCognition: false, eligibleForContext: false });
        expect(source.inspectSource(web.sourceId)).toBeNull();
      } finally {
        database.exec('ROLLBACK TO web_tombstone; RELEASE web_tombstone');
      }
    }
    expect(restored.get('SELECT COUNT(*) AS count FROM se_web_source_receipts')).toEqual({ count: 0 });
    expect(restored.get('SELECT COUNT(*) AS count FROM dl_data_use_grants')).toEqual({ count: 0 });
    const reexportGate = new ApplicationAdmissionGate();
    const reexport = new PortableArchiveExportCoordinator({
      liveDatabase: restored,
      operationStore: new SqlitePortableArchiveOperationRepository(restored),
      admissionGate: reexportGate,
      durableWorkRunner: exportRunner(reexportGate),
      dataDir: restoredDataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: () => nowMs + 4,
    });
    const secondPreview = await reexport.createPreview({
      operationId: '82787889-a999-43ac-a649-20f5abc47cbc',
      userId: 'archive-user',
      nowMs: nowMs + 4,
      expiresAtMs: nowMs + 100,
    });
    await reexport.export({
      operationId: secondPreview.operationId,
      passphrase: 'second web portable passphrase',
      destinationPath: join(temporaryDirectory(), 'web-reexport.sappa'),
      nowMs: nowMs + 5,
    });
    vi.setSystemTime(nowMs + 6);
    restored.run('UPDATE se_portable_web_sources SET expires_at_ms = ? WHERE source_id = ?', Date.now() - 1, web.sourceId);
    expect(() => [...new SqliteSourceEvidencePortableExportRepository(restored).originFacts()]).toThrow(
      'Expired Web content must be removed before portable export',
    );
  });

  describe('restored FILE revision chain', () => {
    let prepared: Awaited<ReturnType<typeof prepareRestoredFile>>;
    async function prepareRestoredFile() {
      const originalDataDir = temporaryDirectory();
      const original = databaseAt(join(originalDataDir, 'sapilume.db'));
      runMigrations(original, defaultMigrationsDir);
      original.run(`INSERT INTO uc_users VALUES ('archive-user', 'en', 'done', 1, 1)`);
      const originalSourceEvidence = new SourceEvidence(createSourceEvidencePersistenceComposition(original, new ReadModelStore(original)).repository, {
        deletionBarrierFor: () => null,
      });
      const imported = await commitFileFixture(originalSourceEvidence, {
        importRequestId: 'native-import-1',
        fileOriginId: 'native-file-origin-1',
        userId: 'archive-user',
        mode: 'IMPORT_ONLY',
        displayName: 'portable.txt',
        permissionGeneration: 0,
        originalBytes: Buffer.from('portable original'),
        target: null,
        receivedAtMs: 2,
      });
      const firstAdmissionGate = new ApplicationAdmissionGate();
      const firstExport = new PortableArchiveExportCoordinator({
        liveDatabase: original,
        operationStore: new SqlitePortableArchiveOperationRepository(original),
        admissionGate: firstAdmissionGate,
        durableWorkRunner: exportRunner(firstAdmissionGate),
        dataDir: originalDataDir,
        sqliteBusyTimeoutMs: 1_000,
        nowMs: () => 3,
      });
      const firstPreview = await firstExport.createPreview({
        operationId: 'ee89d357-fd76-4c31-aef5-216e80005716',
        userId: 'archive-user',
        nowMs: 3,
        expiresAtMs: 100,
      });
      const firstArchivePath = join(temporaryDirectory(), 'first.sappa');
      await firstExport.export({
        operationId: firstPreview.operationId,
        passphrase: 'first portable passphrase',
        destinationPath: firstArchivePath,
        nowMs: 4,
      });

      const restoredDataDir = temporaryDirectory();
      const restored = databaseAt(join(restoredDataDir, 'sapilume.db'));
      runMigrations(restored, defaultMigrationsDir);
      await restoreSuccessfully({
        database: restored,
        readModelPublication: baselineReadModelPublication,
        chunks: [readFileSync(firstArchivePath)],
        passphrase: 'first portable passphrase',
        inventory: new MemoryPortableInventoryJournal(),
        relationships: new MemoryPortableRelationshipIndex(),
        restoredAtMs: 5,
        targetRestoreEpoch: 0,
        installation: {
          installationId: 'installation-file-update-1',
          controlCenterPort: 43119,
          dataGenerationId: 'data-generation-file-update-1',
          activePairBindingId: 'binding-file-update-1',
        },
      });
      return { imported, restored, restoredDataDir };
    }
    beforeEach(async () => {
      prepared = await prepareRestoredFile();
    });
    it('continues canonical Source provenance and re-exports the updated revision chain', async () => {
      const { imported, restored, restoredDataDir } = prepared;
      const restoredSource = restored.get<{ stable_origin_key: Buffer; portable_origin_id: string }>(
        `SELECT stable_origin_key, portable_origin_id FROM se_sources WHERE source_id = ?`,
        imported.sourceId,
      )!;
      expect(restored.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_import_receipts`)?.count).toBe(0);

      const restoredSourceEvidence = new SourceEvidence(createSourceEvidencePersistenceComposition(restored, new ReadModelStore(restored)).repository, {
        deletionBarrierFor: () => null,
      });
      const updated = await commitFileFixture(restoredSourceEvidence, {
        importRequestId: 'portable-update-1',
        fileOriginId: null,
        userId: 'archive-user',
        mode: 'IMPORT_ONLY',
        displayName: 'portable.txt',
        permissionGeneration: 0,
        originalBytes: Buffer.from('portable updated'),
        target: {
          sourceId: imported.sourceId,
          expectedSourceRevisionId: imported.sourceRevisionId,
        },
        receivedAtMs: 6,
      });
      expect(updated.sourceId).toBe(imported.sourceId);
      expect(restored.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_sources`)?.count).toBe(1);
      expect(
        restored.get(
          `SELECT parent_source_revision_id, revision_seq, origin, portable_origin_id
         FROM se_source_revisions WHERE source_revision_id = ?`,
          updated.sourceRevisionId,
        ),
      ).toEqual({
        parent_source_revision_id: imported.sourceRevisionId,
        revision_seq: 2,
        origin: 'PORTABLE_RESTORE',
        portable_origin_id: restoredSource.portable_origin_id,
      });
      expect(restored.get(`SELECT source_id, file_origin_id FROM se_import_receipts WHERE import_request_id = 'portable-update-1'`)).toEqual({
        source_id: imported.sourceId,
        file_origin_id: `source:${restoredSource.stable_origin_key.toString('base64url')}`,
      });

      const secondAdmissionGate = new ApplicationAdmissionGate();
      const secondExport = new PortableArchiveExportCoordinator({
        liveDatabase: restored,
        operationStore: new SqlitePortableArchiveOperationRepository(restored),
        admissionGate: secondAdmissionGate,
        durableWorkRunner: exportRunner(secondAdmissionGate),
        dataDir: restoredDataDir,
        sqliteBusyTimeoutMs: 1_000,
        nowMs: () => 7,
      });
      const secondPreview = await secondExport.createPreview({
        operationId: 'f777cb72-f19f-42e3-826e-76f9094df8f0',
        userId: 'archive-user',
        nowMs: 7,
        expiresAtMs: 100,
      });
      const secondArchivePath = join(temporaryDirectory(), 'second.sappa');
      await secondExport.export({
        operationId: secondPreview.operationId,
        passphrase: 'second portable passphrase',
        destinationPath: secondArchivePath,
        nowMs: 8,
      });

      const final = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
      runMigrations(final, defaultMigrationsDir);
      await restoreSuccessfully({
        database: final,
        readModelPublication: baselineReadModelPublication,
        chunks: [readFileSync(secondArchivePath)],
        passphrase: 'second portable passphrase',
        inventory: new MemoryPortableInventoryJournal(),
        relationships: new MemoryPortableRelationshipIndex(),
        restoredAtMs: 9,
        targetRestoreEpoch: 0,
        installation: {
          installationId: 'installation-file-update-2',
          controlCenterPort: 43120,
          dataGenerationId: 'data-generation-file-update-2',
          activePairBindingId: 'binding-file-update-2',
        },
      });
      expect(final.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_sources`)?.count).toBe(1);
      expect(final.get<{ count: number }>(`SELECT COUNT(*) AS count FROM se_source_revisions`)?.count).toBe(2);
      expect(
        final
          .get<{ payload: Buffer }>(
            `SELECT content.payload
         FROM se_source_revisions AS revision
         JOIN se_content_objects AS content ON content.content_id = revision.content_id
         WHERE revision.source_id = ?
         ORDER BY revision.revision_seq DESC LIMIT 1`,
            imported.sourceId,
          )
          ?.payload.toString(),
      ).toBe('portable updated');
    });
  });

  it('rejects a relation shape that the canonical database owner cannot store', async () => {
    await expect(
      portableTestArchive('portable restore passphrase', {
        relationTargetRevisionId: 'cognitive-revision-1',
      }),
    ).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_SEMANTIC_INVALID' });
  });

  it.each([null, '', 'why'])('restores and re-exports the canonical relation explanation value %j unchanged', async (explanation) => {
    const dataDir = temporaryDirectory();
    const database = databaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);

    const receipt = await restoreSuccessfully({
      database,
      readModelPublication: baselineReadModelPublication,
      chunks: [await portableTestArchive('portable restore passphrase', { relationExplanation: explanation })],
      passphrase: 'portable restore passphrase',
      inventory: new MemoryPortableInventoryJournal(),
      relationships: new MemoryPortableRelationshipIndex(),
      restoredAtMs: 10,
      targetRestoreEpoch: 0,
      installation: {
        installationId: `installation-${explanation === null ? 'null' : explanation === '' ? 'empty' : 'text'}`,
        controlCenterPort: 43119,
        dataGenerationId: `data-generation-${explanation === null ? 'null' : explanation === '' ? 'empty' : 'text'}`,
        activePairBindingId: `binding-${explanation === null ? 'null' : explanation === '' ? 'empty' : 'text'}`,
      },
    });

    expect(receipt.checks.portableRoundTripCheck).toBe('PASSED');
    expect(database.get('SELECT explanation FROM cg_relations WHERE relation_id = ?', 'relation-1')).toEqual({ explanation });
    expect([...new SqliteCognitionPortableExportRepository(database).relations()]).toEqual([
      expect.objectContaining({ relationId: 'relation-1', explanation }),
    ]);
  });

  it('restores canonical owners transactionally and rebuilds local owner watermarks', async () => {
    const dataDir = temporaryDirectory();
    const database = databaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    const receipt = await restoreSuccessfully({
      database,
      readModelPublication: baselineReadModelPublication,
      chunks: [await portableTestArchive()],
      passphrase: 'portable restore passphrase',
      inventory: new MemoryPortableInventoryJournal(),
      relationships: new MemoryPortableRelationshipIndex(),
      restoredAtMs: 10,
      targetRestoreEpoch: 0,
      installation: {
        installationId: 'installation-1',
        controlCenterPort: 43119,
        dataGenerationId: 'data-generation-1',
        activePairBindingId: 'binding-1',
      },
    });

    expect(receipt.restoreEpoch).toBe(5);
    expect(receipt.checks).toEqual({
      quickCheck: 'PASSED',
      foreignKeyCheck: 'PASSED',
      ownerReferentialCheck: 'PASSED',
      portableRoundTripCheck: 'PASSED',
      dbBindingCheck: 'PASSED',
    });
    expect(database.get(`SELECT user_id FROM uc_users`)).toEqual({ user_id: 'archive-user' });
    expect(database.get<{ payload: Buffer }>(`SELECT payload FROM se_content_objects WHERE content_id = 'content-1'`)?.payload.toString()).toBe(
      'portable content',
    );
    expect(database.get(`SELECT origin_agent_id, connector_installation_id, native_session_id, portable_origin_id FROM se_sources`)).toEqual({
      origin_agent_id: null,
      connector_installation_id: null,
      native_session_id: null,
      portable_origin_id: 'a'.repeat(43),
    });
    expect(database.get(`SELECT exported_at_ms FROM se_portable_origins`)).toEqual({ exported_at_ms: 2 });
    expect(database.get<{ stable_origin_key: Buffer }>(`SELECT stable_origin_key FROM se_sources`)?.stable_origin_key).toEqual(
      portableSourceStableOriginKey('FILE', 'a'.repeat(43), 'source-1'),
    );
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_operations`)?.count).toBe(0);
    expect(database.get(`SELECT source_id, latest_revision_id FROM app_source_library_rows`)).toEqual({
      source_id: 'source-1',
      latest_revision_id: 'revision-1',
    });
    expect(database.get(`SELECT status FROM se_exact_quote_index_work`)).toEqual({ status: 'done' });
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);
    if (process.platform === 'win32') {
      database.transaction(() => {
        for (const sequence of [2, 9, 10, 11, 99, 100, 1000, 9001]) {
          const key = `ordering-${sequence}`;
          database.run(
            `INSERT INTO cg_topics (topic_id, display_name, state, authorized_by_user_id, created_at_ms, updated_at_ms)
            VALUES (?, 'Ordering', 'CONFIRMED', 'archive-user', 11, 11)`,
            key,
          );
          database.run(
            `INSERT INTO cg_topic_memberships (membership_seq, topic_id, cognition_id, created_at_ms)
            VALUES (?, ?, 'cognition-1', 11)`,
            sequence,
            key,
          );
          database.run(
            `INSERT INTO cg_collections (collection_id, display_name, authorized_by_user_id, created_at_ms, updated_at_ms)
            VALUES (?, 'Ordering', 'archive-user', 11, 11)`,
            key,
          );
          database.run(
            `INSERT INTO cg_collection_items (item_seq, collection_id, cognition_id, created_at_ms)
            VALUES (?, ?, 'cognition-1', 11)`,
            sequence,
            key,
          );
        }
      });
    }

    const admissionGate = new ApplicationAdmissionGate();
    const reexport = new PortableArchiveExportCoordinator({
      liveDatabase: database,
      operationStore: new SqlitePortableArchiveOperationRepository(database),
      admissionGate,
      durableWorkRunner: exportRunner(admissionGate),
      dataDir,
      sqliteBusyTimeoutMs: 1_000,
      nowMs: () => 20,
    });
    const preparingPreview = reexport.createPreview({
      operationId: '02a64b76-2f99-4d63-bfff-acde70dd5af0',
      userId: 'archive-user',
      nowMs: 20,
      expiresAtMs: 100,
    });
    await expect(preparingPreview).resolves.toMatchObject({ operationId: '02a64b76-2f99-4d63-bfff-acde70dd5af0' });
    const preview = await preparingPreview;
    const reexportPath = join(temporaryDirectory(), 'reexport.sappa');
    await reexport.export({
      operationId: preview.operationId,
      passphrase: 'second portable passphrase',
      destinationPath: reexportPath,
      nowMs: 21,
    });

    const second = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(second, defaultMigrationsDir);
    await restoreSuccessfully({
      database: second,
      readModelPublication: baselineReadModelPublication,
      chunks: [readFileSync(reexportPath)],
      passphrase: 'second portable passphrase',
      inventory: new MemoryPortableInventoryJournal(),
      relationships: new MemoryPortableRelationshipIndex(),
      restoredAtMs: 30,
      targetRestoreEpoch: 0,
      installation: {
        installationId: 'installation-2',
        controlCenterPort: 43120,
        dataGenerationId: 'data-generation-2',
        activePairBindingId: 'binding-2',
      },
    });
    expect(second.get(`SELECT current_revision_id FROM cg_cognitions WHERE cognition_id = 'cognition-1'`)).toEqual({
      current_revision_id: 'cognitive-revision-2',
    });
    expect(second.get(`SELECT from_revision_id, to_revision_id FROM cg_relations WHERE relation_id = 'relation-1'`)).toEqual({
      from_revision_id: 'cognitive-revision-1',
      to_revision_id: 'cognitive-revision-2',
    });
    expect(second.get(`SELECT portable_origin_id, created_by_operation_id FROM cg_revisions WHERE cognitive_revision_id = 'cognitive-revision-2'`)).toEqual({
      portable_origin_id: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      created_by_operation_id: null,
    });
    if (process.platform === 'win32') {
      expect(second.all('SELECT * FROM cg_topic_memberships ORDER BY membership_seq')).toEqual(
        database.all('SELECT * FROM cg_topic_memberships ORDER BY membership_seq'),
      );
      expect(second.all('SELECT * FROM cg_collection_items ORDER BY item_seq')).toEqual(database.all('SELECT * FROM cg_collection_items ORDER BY item_seq'));
      expect(second.all('PRAGMA foreign_key_check')).toEqual([]);
    }
  });

  it.each([
    { archiveEpoch: 9, targetRestoreEpoch: 0, expectedRestoreEpoch: 10 },
    { archiveEpoch: 99, targetRestoreEpoch: 0, expectedRestoreEpoch: 100 },
    { archiveEpoch: 9, targetRestoreEpoch: 99, expectedRestoreEpoch: 100 },
  ])(
    'compares the canonical round-trip projection when epoch $archiveEpoch advances to $expectedRestoreEpoch',
    async ({ archiveEpoch, targetRestoreEpoch, expectedRestoreEpoch }) => {
      const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
      runMigrations(database, defaultMigrationsDir);
      const receipt = await restoreSuccessfully({
        database,
        readModelPublication: baselineReadModelPublication,
        chunks: [await portableTestArchive('portable restore passphrase', { restoreEpoch: archiveEpoch })],
        passphrase: 'portable restore passphrase',
        inventory: new MemoryPortableInventoryJournal(),
        relationships: new MemoryPortableRelationshipIndex(),
        restoredAtMs: 10,
        targetRestoreEpoch,
        installation: {
          installationId: `installation-${archiveEpoch}-${targetRestoreEpoch}`,
          controlCenterPort: 43119,
          dataGenerationId: `data-generation-${archiveEpoch}-${targetRestoreEpoch}`,
          activePairBindingId: `binding-${archiveEpoch}-${targetRestoreEpoch}`,
        },
      });

      expect(receipt.restoreEpoch).toBe(expectedRestoreEpoch);
      expect(receipt.checks.portableRoundTripCheck).toBe('PASSED');
      expect(database.get(`SELECT restore_epoch FROM sl_schema_metadata`)).toEqual({ restore_epoch: expectedRestoreEpoch });
    },
  );

  it('rolls back every staging write when archive authentication fails', async () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    await expect(
      restorePortableArchiveToStaging({
        database,
        readModelPublication: baselineReadModelPublication,
        chunks: [await portableTestArchive()],
        passphrase: 'wrong but valid passphrase',
        inventory: new MemoryPortableInventoryJournal(),
        relationships: new MemoryPortableRelationshipIndex(),
        restoredAtMs: 10,
        targetRestoreEpoch: 0,
        installation: {
          installationId: 'installation-1',
          controlCenterPort: 43119,
          dataGenerationId: 'data-generation-1',
          activePairBindingId: 'binding-1',
        },
      }),
    ).rejects.toThrow();
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM uc_users`)?.count).toBe(0);
    expect(database.get(`SELECT restore_epoch FROM sl_schema_metadata`)).toEqual({ restore_epoch: 0 });
  });
  it.each(['archive', 'owner-receipts', 'owner-receipts-timer', 'exact-quote', 'lexical-receipts', 'lexical-index', 'read-model', 'commit'] as const)(
    'rolls back every staging table when cancelled at %s and permits a fresh restore',
    async (phase) => {
      const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'), openPlatformDatabase);
      runMigrations(database, defaultMigrationsDir);
      const tables = database.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
      const snapshot = () => tables.map(({ name }) => [name, database.all(`SELECT * FROM "${name.replaceAll('"', '""')}"`)]);
      const before = snapshot();
      const controller = new AbortController();
      const reason = new Error(`cancel at ${phase}`);
      const abort = () => controller.abort(reason);
      let scheduled: ReturnType<typeof setImmediate> | undefined;
      let recordedBatches = 0;
      let observedSignal: AbortSignal | undefined;
      const chunks = [await portableTestArchive('portable restore passphrase', { sourceCount: phase === 'owner-receipts-timer' ? 1_000 : 1 })];
      const input = {
        database,
        readModelPublication: {
          ...baselineReadModelPublication,
          sourceSelection: {
            ...baselineReadModelPublication.sourceSelection,
            cte: (...args: Parameters<typeof baselineReadModelPublication.sourceSelection.cte>) => {
              if (phase === 'read-model') abort();
              return baselineReadModelPublication.sourceSelection.cte(...args);
            },
          },
        },
        chunks,
        passphrase: 'portable restore passphrase',
        restoredAtMs: 10,
        targetRestoreEpoch: 0,
        installation: {
          installationId: 'cancel-installation',
          controlCenterPort: 43119,
          dataGenerationId: 'cancel-data',
          activePairBindingId: 'cancel-binding',
        },
      };
      if (phase === 'archive') {
        const read = portableArchiveReader.readPortableArchive;
        vi.spyOn(portableArchiveReader, 'readPortableArchive').mockImplementation(async (options) => {
          const receipt = await read(options);
          abort();
          return receipt;
        });
      } else if (phase === 'owner-receipts' || phase === 'owner-receipts-timer') {
        const record = ReadModelStore.prototype.recordOwnerChanges;
        vi.spyOn(ReadModelStore.prototype, 'recordOwnerChanges').mockImplementation(function (this: ReadModelStore, changes) {
          const result = record.call(this, changes);
          recordedBatches += 1;
          if (phase === 'owner-receipts') abort();
          else if (scheduled === undefined) scheduled = setImmediate(abort);
          return result;
        });
      } else if (phase === 'exact-quote') {
        const execute = SourceExactQuoteIndexWork.prototype.executeClaim;
        vi.spyOn(SourceExactQuoteIndexWork.prototype, 'executeClaim').mockImplementation(async function (this: SourceExactQuoteIndexWork, claim, signal) {
          observedSignal = signal;
          const result = await execute.call(this, claim, signal);
          abort();
          return result;
        });
      } else if (phase === 'lexical-receipts') {
        const run = database.runMany.bind(database);
        vi.spyOn(database, 'runMany').mockImplementation((sql, rows) => {
          const result = run(sql, rows);
          if (sql.includes('INSERT INTO app_cognition_fts_work_receipts')) abort();
          return result;
        });
      } else if (phase === 'lexical-index') {
        const complete = SqliteCognitionLexicalStore.prototype.completeClaims;
        vi.spyOn(SqliteCognitionLexicalStore.prototype, 'completeClaims').mockImplementation(function (this: SqliteCognitionLexicalStore, claims, nowMs) {
          const result = complete.call(this, claims, nowMs);
          abort();
          return result;
        });
      } else if (phase === 'commit') {
        const assertBinding = SqliteInstallationRepository.prototype.assertActivePairBinding;
        vi.spyOn(SqliteInstallationRepository.prototype, 'assertActivePairBinding').mockImplementation(function (this: SqliteInstallationRepository, binding) {
          assertBinding.call(this, binding);
          abort();
        });
      }
      try {
        await expect(
          restorePortableArchiveToStaging({
            ...input,
            inventory: new MemoryPortableInventoryJournal(),
            relationships: new MemoryPortableRelationshipIndex(),
            signal: controller.signal,
          }),
        ).rejects.toBe(reason);
        expect(controller.signal.aborted).toBe(true);
        if (phase === 'owner-receipts-timer') expect(recordedBatches).toBe(1);
        if (phase === 'exact-quote') expect(observedSignal).toBe(controller.signal);
        expect(database.inTransaction).toBe(false);
        expect(snapshot()).toEqual(before);
        expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
      } finally {
        if (scheduled !== undefined) clearImmediate(scheduled);
        vi.restoreAllMocks();
      }
      const receipt = await restoreSuccessfully({
        ...input,
        readModelPublication: baselineReadModelPublication,
        inventory: new MemoryPortableInventoryJournal(),
        relationships: new MemoryPortableRelationshipIndex(),
      });
      expect(receipt.checks.dbBindingCheck).toBe('PASSED');
      expect(database.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual({ count: phase === 'owner-receipts-timer' ? 1_000 : 1 });
    },
  );
});
