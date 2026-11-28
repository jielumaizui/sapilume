import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalDataUseScopeJson, dataUseScopeAllAny } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function databaseAtVersion34() {
  const migrationDirectory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((name) => /^00(?:0[1-9]|[12][0-9]|3[0-4])_.+\.sql$/u.test(name))
    .sort()) {
    copyFileSync(join(defaultMigrationsDir, name), join(migrationDirectory, name));
  }
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, migrationDirectory)).toHaveLength(34);
  return database;
}

function seedVersion34Rows(database: ReturnType<typeof databaseAtVersion34>): void {
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
  database.run(
    `INSERT INTO dl_data_use_grants (
       permission_id, use_kind, user_id, scope_json, state, generation,
       retention_policy, created_at_ms, updated_at_ms
     ) VALUES (?, 'NEW_CONVERSATION_CAPTURE', 'user-1', ?, 'granted', 1,
               'KEEP_UNTIL_USER_DELETES', 1, 1)`,
    'grant-existing',
    canonicalDataUseScopeJson(dataUseScopeAllAny()),
  );
  database.run(
    `INSERT INTO ar_run_coordination_records (
       run_id, run_key, turn_id, restore_epoch, fidelity,
       agent_registration_id, connector_installation_id,
       agent_session_generation, native_session_id, native_turn_id,
       initial_context_eligible, context_permission_generation, deletion_generation_observed,
       observability, state, created_at_ms, last_observed_at_ms
     ) VALUES ('run-1', 'run-key-1', 'turn-1', 0, 'TURN_BOUNDED',
               'agent-1', 'installation-1', 1, 'session-1', 'native-turn-1',
               0, 1, 0, 'OBSERVABLE', 'OPEN', 1, 1)`,
  );
  database.run(
    `INSERT INTO ar_run_fact_links (
       link_id, run_id, exposure_id, kind, source_id, source_revision_id,
       evidence_span_id, native_session_id, native_turn_id,
       cognition_id, cognitive_revision_id, ordinal, created_at_ms
     ) VALUES ('source-link-1', 'run-1', NULL, 'SOURCE_TURN', 'source-1', 'revision-1',
               'span-1', 'session-1', 'native-turn-1', NULL, NULL, NULL, 1)`,
  );
}

describe('P3 Run feedback migration', () => {
  it('preserves existing grants and fact links while adding only the feedback branches', () => {
    const database = databaseAtVersion34();
    seedVersion34Rows(database);

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72,
      73, 74, 75,
    ]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    expect(database.get(`SELECT permission_id, use_kind FROM dl_data_use_grants WHERE permission_id='grant-existing'`)).toEqual({
      permission_id: 'grant-existing',
      use_kind: 'NEW_CONVERSATION_CAPTURE',
    });
    expect(database.get(`SELECT link_id, kind FROM ar_run_fact_links WHERE link_id='source-link-1'`)).toEqual({
      link_id: 'source-link-1',
      kind: 'SOURCE_TURN',
    });
    expect(database.get(`SELECT current_generation FROM dl_data_use_generations WHERE use_kind='USER_COMMAND_CAPTURE'`)).toEqual({
      current_generation: 0,
    });
    expect(database.all<{ name: string }>(`SELECT name FROM pragma_table_info('ar_run_fact_links')`).map(({ name }) => name)).toContain('command_id');

    const insertFeedback = (commandId: string | null, sourceId: string | null) =>
      database.run(
        `INSERT INTO ar_run_fact_links (
           link_id, run_id, exposure_id, kind, source_id, source_revision_id,
           evidence_span_id, command_id, created_at_ms
         ) VALUES (?, 'run-1', NULL, 'USER_FEEDBACK', ?, 'revision-feedback',
                   'span-feedback', ?, 2)`,
        `feedback:${commandId ?? 'missing'}`,
        sourceId,
        commandId,
      );
    expect(() => insertFeedback('11111111-1111-4111-8111-111111111111', 'source-feedback')).not.toThrow();
    expect(() => insertFeedback(null, 'source-feedback-2')).toThrow();
    expect(() => insertFeedback('22222222-2222-4222-8222-222222222222', null)).toThrow();
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rolls every rebuild back when schema publication fails', () => {
    const database = databaseAtVersion34();
    seedVersion34Rows(database);
    const schema = database.all(`SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name`);
    const ledger = database.all(`SELECT * FROM sl_schema_migrations ORDER BY version`);
    database.exec(`CREATE TEMP TRIGGER reject_schema_35 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 35 BEGIN SELECT RAISE(ABORT, 'synthetic schema publication failure'); END`);

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic schema publication failure');
    expect(database.all(`SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name`)).toEqual(schema);
    expect(database.all(`SELECT * FROM sl_schema_migrations ORDER BY version`)).toEqual(ledger);
    expect(database.get(`SELECT schema_version FROM sl_schema_metadata`)).toEqual({ schema_version: 34 });
    expect(database.pragmaValue<number>('foreign_keys')).toBe(1);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
