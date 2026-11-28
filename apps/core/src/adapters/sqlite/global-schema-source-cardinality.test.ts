import { copyFileSync, readdirSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { SourceLibraryReadModel } from '../../support/read-models/source-library-read-model.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);
const index = 'app_source_library_exact_cardinality';
const filters = { sourceKind: null, coverageState: null, folderId: null, originAgentId: null, receivedAfterMs: null, receivedBeforeMs: null };

it('atomically upgrades the exact count access path and preserves writes, deletion, rollback and restart', () => {
  const migrations = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 70)) {
    copyFileSync(join(defaultMigrationsDir, name), join(migrations, name));
  }
  const path = join(harness.temporaryDirectory(), 'synthetic.db');
  const db = harness.databaseAt(path);
  expect(runMigrations(db, migrations)).toHaveLength(70);
  const rows = new SourceLibraryReadModel(db);
  const insert = (id: string, received: number) =>
    db.run(
      `INSERT INTO app_source_library_rows
       (source_id,source_kind,latest_revision_id,latest_revision_seq,latest_revision_kind,display_name,
        received_at_ms,source_generation,lifecycle_state,evidence_span_count,referenced_operation_count,coverage_state,row_updated_at_ms)
       VALUES (?,'FILE',?,1,'FILE_IMPORTED','synthetic',?,1,'ACTIVE',1,0,'WAITING',1)`,
      id,
      `revision-${id}`,
      received,
    );
  insert('a', 1);
  insert('b', 2);
  const before = db.all('SELECT * FROM app_source_library_rows ORDER BY source_id');
  db.exec(`CREATE TRIGGER reject_cardinality_index BEFORE UPDATE OF schema_version ON sl_schema_metadata
    WHEN NEW.schema_version=71 BEGIN SELECT RAISE(ABORT,'synthetic cardinality migration failure'); END`);
  expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('synthetic cardinality migration failure');
  expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 70 });
  expect(db.get('SELECT max(version) AS version FROM sl_schema_migrations')).toEqual({ version: 70 });
  expect(db.get('SELECT name FROM sqlite_schema WHERE name=?', index)).toBeUndefined();
  expect(db.all('SELECT * FROM app_source_library_rows ORDER BY source_id')).toEqual(before);
  db.exec('DROP TRIGGER reject_cardinality_index');
  expect(runMigrations(db, defaultMigrationsDir)).toEqual([71, 72, 73, 74, 75]);
  expect(db.all('SELECT * FROM app_source_library_rows ORDER BY source_id')).toEqual(before);
  expect(db.all<{ detail: string }>('EXPLAIN QUERY PLAN SELECT COUNT(*) FROM app_source_library_rows').some((row) => row.detail.includes(index))).toBe(true);
  expect(rows.count(filters)).toBe(2);
  insert('c', 3);
  expect(rows.count(filters)).toBe(3);
  expect(rows.count({ ...filters, receivedAfterMs: 2, receivedBeforeMs: 3 })).toBe(1);
  db.run("UPDATE app_source_library_rows SET coverage_state='PROCESSED' WHERE source_id='c'");
  expect(rows.count({ ...filters, coverageState: 'PROCESSED' })).toBe(1);
  expect(() =>
    db.transaction(() => {
      db.run("DELETE FROM app_source_library_rows WHERE source_id='a'");
      insert('d', 4);
      throw new Error('rollback synthetic writes');
    }),
  ).toThrow('rollback synthetic writes');
  expect(rows.count(filters)).toBe(3);
  db.run("DELETE FROM app_source_library_rows WHERE source_id='a'");
  expect(rows.count(filters)).toBe(2);
  db.close();
  const reopened = harness.databaseAt(path);
  expect(runMigrations(reopened, defaultMigrationsDir)).toEqual([]);
  const restored = new SourceLibraryReadModel(reopened);
  expect(restored.count(filters)).toBe(2);
  reopened.run('DELETE FROM app_source_library_rows');
  expect(restored.count(filters)).toBe(0);
  expect(reopened.all('PRAGMA foreign_key_check')).toEqual([]);
});
