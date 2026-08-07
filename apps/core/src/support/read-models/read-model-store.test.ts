import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { ReadModelStore } from './read-model-store.js';

describe('ReadModelStore', () => {
  let dir: string;
  let db: SqliteDatabase;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-read-models-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('claims opaque work once and advances only its matching space watermark', () => {
    db.run(
      `INSERT INTO app_read_model_work_receipts (space, entity_kind, entity_id, status, created_at_ms)
       VALUES ('sources', 'SOURCE', 'source-1', 'pending', 1),
              ('hive', 'COGNITION', 'cognition-1', 'pending', 1)`,
    );
    const store = new ReadModelStore(db);
    const [claim] = store.claimDue(Date.now(), 1, 1_000);
    expect(claim).toMatchObject({ space: 'sources', entityId: 'source-1' });

    store.completeClaim(claim!, 20);

    expect(store.status('sources')).toMatchObject({ watermark: claim!.receiptSeq, pendingReceipts: 0 });
    expect(store.status('hive')).toMatchObject({ watermark: 0, pendingReceipts: 1 });
    expect(store.claimDue(Date.now(), 10, 1_000)).toHaveLength(1);
  });

  it('pages a large Project delta without skipping mutations at a numeric watermark boundary', () => {
    const store = new ReadModelStore(db);
    store.recordAppliedProjectionChanges({
      space: 'sources',
      entityKind: 'SOURCE',
      entityId: 'delete-operation-1',
      appliedAtMs: 20,
      changes: Array.from({ length: 201 }, (_, index) => ({
        projectId: 'project-1',
        entityId: `source-${index + 1}`,
        kind: 'delete' as const,
      })),
    });

    const first = store.receiptChanges('sources', 'project-1', 0, 200);
    const second = store.receiptChanges('sources', 'project-1', first.watermark, 200);

    expect(first.changes).toHaveLength(200);
    expect(second.changes).toHaveLength(1);
    expect(second.watermark).toBe(store.status('sources').watermark);
    expect(
      new Set([...first.changes, ...second.changes].map((change) => change.entityId)).size,
    ).toBe(201);
  });
});
