import { join } from 'node:path';
import { openDatabase } from '../src/composition/database-platform-policy.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import { appendCanonicalHiveComponent } from './hive-performance-fixture.js';
import { buildCanonicalSourceCorpus } from './source-performance-fixture.js';

const BATCH_SIZE = 1_000;

export async function buildCanonicalWebCorpus(dataDir: string, count: number): Promise<void> {
  await buildCanonicalSourceCorpus(dataDir, count);
  const database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
  try {
    const store = new ReadModelStore(database);
    database.transaction(() => {
      database.run(
        `INSERT INTO cg_triggers (
           trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
         ) VALUES ('hive-performance-trigger', 'EXPLICIT_COMMAND', 0, 'p1r08-web-performance-v1', 1, 1)`,
      );
      database.run(
        `INSERT INTO cg_operations (
           operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms
         ) VALUES (
           'hive-performance-operation', 'hive-performance-trigger', 'completed',
           'p1r08-web-performance', 1, 1, 1
         )`,
      );
    });
    for (let offset = 0; offset < count; offset += BATCH_SIZE) {
      const rows = Array.from({ length: Math.min(BATCH_SIZE, count - offset) }, (_, index) => {
        const ordinal = offset + index + 10_000;
        return {
          triggerId: `web-trigger-${ordinal}`,
          operationId: `web-operation-${ordinal}`,
          ordinal,
        };
      });
      const payload = JSON.stringify(rows);
      database.transaction(() => {
        database.run(
          `INSERT INTO cg_triggers (
             trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
           )
           SELECT json_extract(value, '$.triggerId'), 'EXPLICIT_COMMAND', 0,
                  'p1r08-web-performance-v1', 1, json_extract(value, '$.ordinal')
           FROM json_each(?)`,
          payload,
        );
        database.run(
          `INSERT INTO cg_operations (
             operation_id, trigger_id, state, input_digest, interpretation_rounds,
             created_at_ms, updated_at_ms, terminal_at_ms
           )
           SELECT json_extract(value, '$.operationId'), json_extract(value, '$.triggerId'),
                  'completed', 'p1r08-web-performance', 1,
                  json_extract(value, '$.ordinal'), json_extract(value, '$.ordinal'),
                  json_extract(value, '$.ordinal')
           FROM json_each(?)`,
          payload,
        );
        store.recordOwnerChanges(
          rows.map((row) => ({
            space: 'workshop' as const,
            ownerKind: 'OPERATION',
            ownerObjectId: row.operationId,
            dueAtMs: 0,
            createdAtMs: row.ordinal,
            summaryDelta: 0,
          })),
        );
      });
    }
    appendCanonicalHiveComponent({
      database,
      store,
      prefix: 'web',
      startOrdinal: 20_000,
      count,
      relationKind: 'chain',
    });
    database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    database.close();
  }
}
