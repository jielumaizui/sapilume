import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../test-support/global-schema-test-support.js';
import { SqlitePortableArchiveOperationRepository } from '../adapters/sqlite/portable-archive-operation-repository.js';
import { portableSourceStableOriginKey } from '../adapters/sqlite/source-evidence-portable-restore-repository.js';
import { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { OwnerWorkRegistry } from '../support/durable-work/owner-work-registry.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { MemoryPortableInventoryJournal, MemoryPortableRelationshipIndex, portableTestArchive } from '../test-support/portable-archive-test-support.js';
import { PortableArchiveExportCoordinator } from './portable-archive-export.js';
import { baselineReadModelPublication } from './read-model-publication.js';
import { restorePortableArchiveToStaging } from './portable-staging-restore.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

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
  it('rejects a relation shape that the canonical database owner cannot store', async () => {
    await expect(
      portableTestArchive('portable restore passphrase', {
        relationTargetRevisionId: 'cognitive-revision-1',
      }),
    ).rejects.toMatchObject({ code: 'PORTABLE_ARCHIVE_SEMANTIC_INVALID' });
  });

  it('restores canonical owners transactionally and rebuilds local owner watermarks', async () => {
    const dataDir = temporaryDirectory();
    const database = databaseAt(join(dataDir, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    const receipt = await restorePortableArchiveToStaging({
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
    const preview = await reexport.createPreview({
      operationId: '02a64b76-2f99-4d63-bfff-acde70dd5af0',
      userId: 'archive-user',
      nowMs: 20,
      expiresAtMs: 100,
    });
    const reexportPath = join(temporaryDirectory(), 'reexport.sappa');
    await reexport.export({
      operationId: preview.operationId,
      passphrase: 'second portable passphrase',
      destinationPath: reexportPath,
      nowMs: 21,
    });

    const second = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(second, defaultMigrationsDir);
    await restorePortableArchiveToStaging({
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
  });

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
});
