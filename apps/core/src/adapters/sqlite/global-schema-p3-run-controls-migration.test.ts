import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function migrationDirectoryThrough(version: number) {
  const migrationDirectory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= version)
    .sort()) {
    copyFileSync(join(defaultMigrationsDir, name), join(migrationDirectory, name));
  }
  return migrationDirectory;
}

function databaseAtVersion35() {
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, migrationDirectoryThrough(35))).toHaveLength(35);
  return database;
}

function seedRun(database: ReturnType<typeof databaseAtVersion35>): void {
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
  database.run(
    `INSERT INTO ar_run_coordination_records (
       run_id, run_key, turn_id, restore_epoch, revision, fidelity,
       agent_registration_id, connector_installation_id, agent_session_generation,
       native_session_id, native_turn_id, initial_context_eligible,
       context_permission_generation, deletion_generation_observed,
       observability, state, created_at_ms, last_observed_at_ms
     ) VALUES ('run-1', 'run-key-1', 'turn-1', 0, 1, 'TURN_BOUNDED',
               'agent-1', 'installation-1', 1, 'session-1', 'native-turn-1',
               1, 1, 0, 'OBSERVABLE', 'OPEN', 1, 1)`,
  );
  database.run(
    `INSERT INTO ar_context_delivery_results (
       exposure_id, run_id, request_id, attempt_no, request_kind, base_exposure_id,
       request_fingerprint, status, outcome, detail_code, context_pack_identity, duration_ms,
       context_permission_generation, deletion_generation_observed, agent_session_generation,
       handoff, created_at_ms, settled_at_ms
     ) VALUES ('exposure-1', 'run-1', 'request-1', 1, 'INITIAL', NULL, 'request-1',
               'SETTLED', 'TIMEOUT', 'CONTEXT_DEADLINE_EXCEEDED', NULL, 1500,
               1, 0, 1, 'NOT_ATTEMPTED', 1, 2)`,
  );
}

describe('P3 Run user-controls migration', () => {
  it('preserves Run children and adds only bounded end and dismissal state', () => {
    const database = databaseAtVersion35();
    seedRun(database);

    expect(runMigrations(database, migrationDirectoryThrough(36))).toEqual([36]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 36 });
    expect(database.get(`SELECT end_command_id, dismissed_reasons FROM ar_run_coordination_records WHERE run_id='run-1'`)).toEqual({
      end_command_id: null,
      dismissed_reasons: '[]',
    });
    expect(database.get(`SELECT run_id FROM ar_context_delivery_results WHERE exposure_id='exposure-1'`)).toEqual({ run_id: 'run-1' });
    expect(
      database
        .all<{ name: string }>(`PRAGMA index_list('ar_run_coordination_records')`)
        .map(({ name }) => name)
        .filter((name) => !name.startsWith('sqlite_autoindex_'))
        .sort(),
    ).toEqual(['ar_run_agent_created_idx', 'ar_run_agent_state_created_idx', 'ar_run_created_idx', 'ar_run_open_observable_idx', 'ar_run_state_created_idx']);
    expect(() =>
      database.run(
        `UPDATE ar_run_coordination_records
         SET state='ENDED', close_reason='USER_END_COORDINATION', closed_at_ms=3,
             end_command_id='11111111-1111-4111-8111-111111111111',
             dismissed_reasons='["DELIVERY_ACCESS_UNAVAILABLE","CONTEXT_ATTEMPT_FAILED"]'
         WHERE run_id='run-1'`,
      ),
    ).not.toThrow();
    expect(() => database.run(`UPDATE ar_run_coordination_records SET dismissed_reasons='["UNKNOWN"]' WHERE run_id='run-1'`)).toThrow();
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rolls the Run rebuild back when schema publication fails', () => {
    const database = databaseAtVersion35();
    seedRun(database);
    const schema = database.all(`SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name`);
    database.exec(`CREATE TEMP TRIGGER reject_schema_36 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 36 BEGIN SELECT RAISE(ABORT, 'synthetic schema publication failure'); END`);

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic schema publication failure');
    expect(database.all(`SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name`)).toEqual(schema);
    expect(database.get(`SELECT schema_version FROM sl_schema_metadata`)).toEqual({ schema_version: 35 });
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('restores connection pragmas when the rebuild fails before its SQL cleanup', () => {
    const database = databaseAtVersion35();
    const execute = database.exec.bind(database);
    vi.spyOn(database, 'exec').mockImplementation((sql) => {
      if (sql.includes('P3-04: AgentRuntime-owned end coordination')) {
        execute('PRAGMA legacy_alter_table = ON');
        throw new Error('synthetic rebuild failure before pragma cleanup');
      }
      execute(sql);
    });

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic rebuild failure before pragma cleanup');
    expect(database.pragmaValue<number>('legacy_alter_table')).toBe(0);
    expect(database.pragmaValue<number>('foreign_keys')).toBe(1);
    expect(database.get(`SELECT schema_version FROM sl_schema_metadata`)).toEqual({ schema_version: 35 });
  });
});
