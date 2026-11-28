import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function databaseAtVersion48() {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= 48)
    .sort())
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, directory)).toHaveLength(48);
  database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  return database;
}

describe('migration 0049 P5 guarded external evidence operation', () => {
  it('adds the SourceEvidence owners and expands WEB/gap contracts without losing prior rows', () => {
    const database = databaseAtVersion48();
    database.run(
      `INSERT INTO app_configuration_values (key, value_json, revision, updated_at_ms)
       VALUES ('p5.external_search_profile', ?, 1, 1)`,
      JSON.stringify({ generation: 1, confirmedCreditAllowance: { pools: [{ quotaPoolRef: 'default', remainingCredits: 1_000 }] } }),
    );
    database.run(
      `INSERT INTO se_sources (
         source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
         connector_installation_id, native_session_id, portable_origin_id,
         source_generation, lifecycle_state, created_at_ms
       ) VALUES ('source-old', 'user-1', 'FILE', x'01', NULL, NULL, NULL, NULL, 1, 'ACTIVE', 1)`,
    );
    database.run(
      `INSERT INTO se_source_revisions (
         source_revision_id, source_id, parent_source_revision_id, revision_seq,
         revision_kind, completeness, content_id, cwd_hint, native_turn_id,
         portable_origin_id, permission_generation_observed, deletion_generation_observed,
         occurred_at_ms, captured_at_ms, committed_at_ms, origin
       ) VALUES ('revision-old', 'source-old', NULL, 1, 'FILE_IMPORTED', 'COMPLETE', NULL,
                 NULL, NULL, NULL, 0, 0, NULL, 1, 1, 'LIVE')`,
    );

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    const profile = database.get<{ value_json: string; revision: number }>(
      "SELECT value_json, revision FROM app_configuration_values WHERE key = 'p5.external_search_profile'",
    );
    expect(profile?.revision).toBe(1);
    expect(JSON.parse(profile!.value_json)).toMatchObject({ generation: 1, confirmedCreditAllowance: null });
    expect(database.get("SELECT source_kind FROM se_sources WHERE source_id = 'source-old'")).toEqual({ source_kind: 'FILE' });
    expect(database.get("SELECT revision_kind FROM se_source_revisions WHERE source_revision_id = 'revision-old'")).toEqual({
      revision_kind: 'FILE_IMPORTED',
    });
    expect(
      database.all<{ name: string }>(
        `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (
           'se_external_search_operations', 'se_external_search_attempts',
           'se_external_search_results', 'se_external_search_budget_buckets',
           'se_external_search_circuits', 'se_external_search_pool_usage',
           'se_web_source_receipts'
         ) ORDER BY name`,
      ),
    ).toEqual([
      { name: 'se_external_search_attempts' },
      { name: 'se_external_search_budget_buckets' },
      { name: 'se_external_search_circuits' },
      { name: 'se_external_search_operations' },
      { name: 'se_external_search_pool_usage' },
      { name: 'se_external_search_results' },
      { name: 'se_web_source_receipts' },
    ]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('accepts only the new canonical WEB and unresolved gap values', () => {
    const database = databaseAtVersion48();
    runMigrations(database, defaultMigrationsDir);
    database.run(
      `INSERT INTO se_sources (
         source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
         connector_installation_id, native_session_id, portable_origin_id,
         source_generation, lifecycle_state, created_at_ms
       ) VALUES ('web-source', 'user-1', 'WEB', x'02', NULL, NULL, NULL, NULL, 1, 'ACTIVE', 1)`,
    );
    database.run(
      `INSERT INTO se_source_revisions (
         source_revision_id, source_id, parent_source_revision_id, revision_seq,
         revision_kind, completeness, content_id, cwd_hint, native_turn_id,
         portable_origin_id, permission_generation_observed, deletion_generation_observed,
         occurred_at_ms, captured_at_ms, committed_at_ms, origin
       ) VALUES ('web-revision', 'web-source', NULL, 1, 'WEB_FETCH_V1', 'COMPLETE', NULL,
                 NULL, NULL, NULL, 1, 0, NULL, 1, 1, 'LIVE')`,
    );
    expect(database.get("SELECT source_kind FROM se_sources WHERE source_id = 'web-source'")).toEqual({ source_kind: 'WEB' });
    expect(() =>
      database.run(
        `INSERT INTO se_sources (
           source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
           connector_installation_id, native_session_id, portable_origin_id,
           source_generation, lifecycle_state, created_at_ms
         ) VALUES ('bad-source', 'user-1', 'URL', x'03', NULL, NULL, NULL, NULL, 1, 'ACTIVE', 1)`,
      ),
    ).toThrow();
  });

  it('rolls the complete schema batch back when publication fails', () => {
    const database = databaseAtVersion48();
    database.exec(
      `CREATE TEMP TRIGGER reject_schema_49 BEFORE UPDATE OF schema_version ON sl_schema_metadata
       WHEN NEW.schema_version = 49 BEGIN SELECT RAISE(ABORT, 'synthetic schema 49 failure'); END`,
    );
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic schema 49 failure');
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 48 });
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'se_external_search_operations'")).toBeUndefined();
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'se_sources_v48'")).toBeUndefined();
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
