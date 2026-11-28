import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function databaseAtVersion47() {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= 47)
    .sort())
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, directory)).toHaveLength(47);
  database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  return database;
}

describe('migration 0048 P5 external search local admission', () => {
  it('preserves existing grants and command receipts while adding two denied-by-default uses', () => {
    const database = databaseAtVersion47();
    database.run(
      `INSERT INTO dl_data_use_grants
       (permission_id, use_kind, user_id, scope_json, state, generation, retention_policy, created_at_ms, updated_at_ms)
       VALUES ('grant-old', 'NEW_CONVERSATION_CAPTURE', 'user-1', ?, 'granted', 1, 'KEEP_UNTIL_USER_DELETES', 1, 1)`,
      JSON.stringify({
        agent: { mode: 'ANY' },
        source: { mode: 'ANY' },
        operation: { mode: 'ANY' },
        processingLocation: { mode: 'ANY' },
        provider: { mode: 'ANY' },
        profileGeneration: { mode: 'ANY' },
        binding: { mode: 'ANY' },
        modelRole: { mode: 'ANY' },
        modelPurpose: { mode: 'ANY' },
        destinationFingerprint: { mode: 'ANY' },
      }),
    );
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    expect(database.get("SELECT state FROM dl_data_use_grants WHERE permission_id = 'grant-old'")).toEqual({ state: 'granted' });
    expect(
      database.all<{ use_kind: string; current_generation: number }>(
        "SELECT use_kind, current_generation FROM dl_data_use_generations WHERE use_kind LIKE 'EXTERNAL_%' ORDER BY use_kind",
      ),
    ).toEqual([
      { use_kind: 'EXTERNAL_PUBLIC_FETCH', current_generation: 0 },
      { use_kind: 'EXTERNAL_SEARCH_QUERY', current_generation: 0 },
    ]);
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'dl_external_search_authorizations'")).toEqual({
      name: 'dl_external_search_authorizations',
    });
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rolls the rebuilt grant and command tables back if schema publication fails', () => {
    const database = databaseAtVersion47();
    database.exec(
      `CREATE TEMP TRIGGER reject_schema_48 BEFORE UPDATE OF schema_version ON sl_schema_metadata
       WHEN NEW.schema_version = 48 BEGIN SELECT RAISE(ABORT, 'synthetic schema 48 failure'); END`,
    );
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic schema 48 failure');
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 47 });
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'dl_external_search_authorizations'")).toBeUndefined();
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'dl_data_use_generations_v47'")).toBeUndefined();
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
