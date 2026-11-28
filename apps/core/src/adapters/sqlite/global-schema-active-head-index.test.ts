import { copyFileSync, readdirSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

it('atomically adds the covering head index without changing canonical rows or owner state, and survives reopen', () => {
  const migrations = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 73)) {
    copyFileSync(join(defaultMigrationsDir, name), join(migrations, name));
  }
  const path = join(harness.temporaryDirectory(), 'heads.db');
  const db = harness.databaseAt(path);
  expect(runMigrations(db, migrations)).toHaveLength(73);
  db.exec(`
    INSERT INTO cg_triggers (trigger_id,kind,observed_deletion_generation,processor_version,priority,created_at_ms)
      VALUES ('trigger-1','EXPLICIT_COMMAND',0,'test',1,1);
    INSERT INTO cg_operations (operation_id,trigger_id,operation_kind,model_purpose,state,input_digest,created_at_ms,updated_at_ms,terminal_at_ms)
      VALUES ('operation-1','trigger-1','INTERPRETATION','COGNITION_INTERPRETATION','completed','sha256:test',1,1,1);
    INSERT INTO cg_cognitions (cognition_id,current_revision_id,lifecycle_state,created_at_ms)
      VALUES ('head',NULL,'ACTIVE',1),('empty',NULL,'ACTIVE',1),('withdrawn',NULL,'WITHDRAWN',1);
    INSERT INTO cg_revisions (cognitive_revision_id,cognition_id,revision_no,statement,cognition_type,applicability_json,
      allowed_influence_json,temporal_validity,uncertainty,assertion_status,created_by_operation_id,lifecycle_state,created_at_ms)
      VALUES ('revision','head',1,'Synthetic head','UserDecision',
      '{"summary":"synthetic","activities":[],"objects":[],"toolsTechnologies":[],"environments":[],"audiences":[]}',
      '["RETRIEVAL"]','STANDING',0,'USER_CONFIRMED','operation-1','ACTIVE',1);
    UPDATE cg_cognitions SET current_revision_id='revision' WHERE cognition_id='head';
  `);
  const heads = () => db.all('SELECT * FROM cg_cognitions ORDER BY cognition_id');
  const owners = () => db.all('SELECT * FROM cg_owner_state');
  const beforeHeads = heads();
  const beforeOwners = owners();
  db.exec(`CREATE TRIGGER reject_head_index BEFORE UPDATE OF schema_version ON sl_schema_metadata
    WHEN NEW.schema_version=74 BEGIN SELECT RAISE(ABORT,'synthetic head index failure'); END`);
  expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('synthetic head index failure');
  expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 73 });
  expect(db.all("SELECT name FROM sqlite_schema WHERE name='cg_cognitions_active_heads'")).toEqual([]);
  expect(heads()).toEqual(beforeHeads);
  expect(owners()).toEqual(beforeOwners);
  db.exec('DROP TRIGGER reject_head_index');
  expect(runMigrations(db, defaultMigrationsDir)).toEqual([74, 75]);
  expect(heads()).toEqual(beforeHeads);
  expect(owners()).toEqual(beforeOwners);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  db.close();
  const reopened = harness.databaseAt(path);
  expect(runMigrations(reopened, defaultMigrationsDir)).toEqual([]);
  expect(reopened.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
  expect(
    reopened
      .all<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT cognition_id,current_revision_id FROM cg_cognitions
        WHERE lifecycle_state='ACTIVE' AND current_revision_id IS NOT NULL ORDER BY cognition_id`,
      )
      .map((row) => row.detail)
      .join('\n'),
  ).toContain('COVERING INDEX cg_cognitions_active_heads');
});
