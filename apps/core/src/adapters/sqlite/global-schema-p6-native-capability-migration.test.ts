import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

it('rolls the native request owner, both origin rebuilds and continuation admission back if version 56 cannot publish', () => {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= 55))
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(db, directory).at(-1)).toBe(55);
  const before = db.all("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
  db.exec(`CREATE TEMP TRIGGER reject_native_publication BEFORE UPDATE ON sl_schema_metadata
    WHEN NEW.schema_version = 56 BEGIN SELECT RAISE(ABORT, 'native publication rejected'); END`);
  expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('native publication rejected');
  expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 55 });
  expect(db.all("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name")).toEqual(before);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
});
