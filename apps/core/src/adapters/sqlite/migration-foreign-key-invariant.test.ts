import { afterEach, expect, it } from 'vitest';
import {
  copyFileSync,
  createGlobalSchemaTestHarness,
  defaultMigrationsDir,
  join,
  readFileSync,
  runMigrations,
  writeFileSync,
} from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

it.each(['', ' WITHOUT ROWID'])('rejects composite orphan rows during a foreign-key-off rebuild%s and preserves the previous generation', (storage) => {
  const migrations = harness.temporaryDirectory();
  copyFileSync(join(defaultMigrationsDir, '0001_global_baseline.sql'), join(migrations, '0001_global_baseline.sql'));
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'synthetic.db'));
  expect(runMigrations(db, migrations)).toEqual([1]);
  const original = readFileSync(join(defaultMigrationsDir, '0002_source_contract.sql'), 'utf8');
  const tables = `
    CREATE TABLE "check parent" (a TEXT, b TEXT, PRIMARY KEY (a, b));
    CREATE TABLE "check child" (
      id TEXT PRIMARY KEY, a TEXT, b TEXT,
      FOREIGN KEY (a, b) REFERENCES "check parent" (a, b)
    )${storage};`;
  const migrationPath = join(migrations, '0002_source_contract.sql');
  const publish = (parent: string) =>
    writeFileSync(
      migrationPath,
      `-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF\n${original}\n${tables}\n${parent}\nINSERT INTO "check child" VALUES ('child', 'a', 'b');`,
    );
  publish('');

  expect(() => runMigrations(db, migrations)).toThrow('foreign key invariant failed after migration 2');
  expect(db.pragmaValue<number>('foreign_keys')).toBe(1);
  expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 1 });
  expect(db.all('SELECT version FROM sl_schema_migrations')).toEqual([{ version: 1 }]);
  expect(db.get("SELECT name FROM sqlite_schema WHERE name = 'check child'")).toBeUndefined();

  publish("INSERT INTO \"check parent\" VALUES ('a', 'b');");
  expect(runMigrations(db, migrations)).toEqual([2]);
  expect(db.pragmaValue<number>('foreign_keys')).toBe(1);
  expect(db.all('SELECT * FROM "check child"')).toEqual([{ id: 'child', a: 'a', b: 'b' }]);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
});
