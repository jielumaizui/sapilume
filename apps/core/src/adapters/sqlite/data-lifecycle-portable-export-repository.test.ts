import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteDataLifecyclePortableExportRepository } from './data-lifecycle-portable-export-repository.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('DataLifecycle portable export snapshot port', () => {
  it('exports only restore epoch and deterministic deletion facts', () => {
    const database = databaseAt(join(temporaryDirectory(), 'portable-data-lifecycle.db'));
    runMigrations(database, defaultMigrationsDir);
    database.exec(`
      INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1);
      INSERT INTO se_sources (
        source_id, user_id, source_kind, stable_origin_key, source_generation, lifecycle_state, created_at_ms
      ) VALUES ('source-1', 'user-1', 'FILE', X'01', 2, 'ACTIVE', 1);
      INSERT INTO dl_deletion_generations VALUES ('source', 'source-1', 3, 10);
      INSERT INTO dl_deletion_generations VALUES ('USER', 'user-1', 1, 11);
      INSERT INTO dl_deletion_tombstones (
        tombstone_id, target_type, target_key, generation, source_generation, source_id, created_at_ms
      ) VALUES ('tombstone-1', 'source', 'source-1', 3, 2, 'source-1', 12);
    `);
    database.run('UPDATE sl_schema_metadata SET restore_epoch = 5 WHERE metadata_id = 1');
    const subject = new SqliteDataLifecyclePortableExportRepository(database);

    expect(subject.restoreEpoch()).toEqual({ restoreEpoch: 5 });
    expect([...subject.deletionGenerations()]).toEqual([
      { targetType: 'USER', targetKey: 'user-1', generation: 1, updatedAtMs: 11 },
      { targetType: 'source', targetKey: 'source-1', generation: 3, updatedAtMs: 10 },
    ]);
    expect([...subject.deletionTombstones()]).toEqual([
      {
        tombstoneId: 'tombstone-1',
        targetType: 'source',
        targetKey: 'source-1',
        generation: 3,
        sourceGeneration: 2,
        sourceId: 'source-1',
        createdAtMs: 12,
      },
    ]);
  });
});
