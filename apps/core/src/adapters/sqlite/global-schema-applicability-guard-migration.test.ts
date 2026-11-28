import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);
function version66() {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 66))
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(db, directory).at(-1)).toBe(66);
  db.run("INSERT INTO uc_users VALUES('synthetic-user','en','done',1,1)");
  db.run("INSERT INTO ev_programme(user_id,programme_id,created_at_ms,updated_at_ms) VALUES('synthetic-user','synthetic-programme',1,1)");
  const body = (id: string, json: string, parent: string | null = null) => {
    db.run(
      `INSERT INTO ev_candidates(candidate_id,programme_id,target,bundle_json,payload_digest,training_evaluation_id,
      prediction_json,rationale_code,binding_json,producer_version,created_at_ms,proposal_expires_at_ms)
      VALUES(?,'synthetic-programme','CONTEXT_SELECTION_V1','{}',?,'synthetic-training','{}','synthetic-history','{}','V1',1,1000)`,
      id,
      'a'.repeat(64),
    );
    db.run(
      `INSERT INTO ev_capability_bodies(candidate_id,capability_id,revision_id,parent_revision_id,role,manifest_json,
      manifest_digest,content_state,created_at_ms) VALUES(?,?,?,?, 'TASK_METHOD',?,?,'AVAILABLE',1)`,
      id,
      id,
      id,
      parent,
      json,
      'b'.repeat(64),
    );
  };
  body('parent', JSON.stringify({ syntheticHistoricalBody: true }));
  body('child', JSON.stringify({ originalWhitespace: '  retained  ' }), 'parent');
  return { db, body };
}

it('preserves exact historical manifests, digests, parent references and immutable constraints while adding bounded guard capacity', () => {
  const { db, body } = version66();
  const before = db.all('SELECT * FROM ev_capability_bodies ORDER BY candidate_id');
  expect(runMigrations(db, defaultMigrationsDir)).toEqual([67, 68, 69, 70, 71, 72, 73, 74, 75]);
  expect(db.all('SELECT * FROM ev_capability_bodies ORDER BY candidate_id')).toEqual(before);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  expect(db.all("SELECT name FROM sqlite_schema WHERE name LIKE '%v66%'")).toEqual([]);
  expect(db.all("SELECT name FROM sqlite_schema WHERE sql LIKE '%ev_capability_bodies_v66%'")).toEqual([]);
  expect(db.pragmaValue<number>('foreign_keys')).toBe(1);
  expect(() => db.run("UPDATE ev_capability_bodies SET manifest_json='{}' WHERE candidate_id='parent'")).toThrow('CAPABILITY_REVISION_IMMUTABLE');
  expect(() => db.run("UPDATE ev_capability_bodies SET manifest_digest=? WHERE candidate_id='parent'", 'c'.repeat(64))).toThrow(
    'CAPABILITY_REVISION_IMMUTABLE',
  );
  const maximum = JSON.stringify(' '.repeat(296 * 1024 - 2));
  body('maximum', maximum);
  expect(() => body('too-large', JSON.stringify(' '.repeat(296 * 1024 - 1)))).toThrow('CHECK constraint failed');
  expect(db.get('SELECT length(CAST(manifest_json AS BLOB)) AS bytes FROM ev_capability_bodies WHERE candidate_id=?', 'maximum')).toEqual({ bytes: 303104 });
});

it('rolls back the body rebuild and new Action columns together if schema67 publication fails, then safely retries', () => {
  const { db } = version66();
  const before = db.all("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
  const bodies = db.all('SELECT * FROM ev_capability_bodies ORDER BY candidate_id');
  db.exec(`CREATE TEMP TRIGGER reject_guard_publication BEFORE UPDATE OF schema_version ON sl_schema_metadata
    WHEN NEW.schema_version=67 BEGIN SELECT RAISE(ABORT,'synthetic guard publication failure'); END`);
  expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('synthetic guard publication failure');
  expect(db.all("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name")).toEqual(before);
  expect(db.all('SELECT * FROM ev_capability_bodies ORDER BY candidate_id')).toEqual(bodies);
  expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 66 });
  expect(db.pragmaValue<number>('foreign_keys')).toBe(1);
  db.exec('DROP TRIGGER reject_guard_publication');
  expect(runMigrations(db, defaultMigrationsDir)).toEqual([67, 68, 69, 70, 71, 72, 73, 74, 75]);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
});
