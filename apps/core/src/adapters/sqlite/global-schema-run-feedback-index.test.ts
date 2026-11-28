import { copyFileSync, readdirSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteAgentRuntimeRepository } from './agent-runtime-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

it('publishes the feedback index atomically and keeps distinct counts correct through writes and bounded deletion', () => {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 68)) {
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  }
  const path = join(harness.temporaryDirectory(), 'feedback.db');
  const db = harness.databaseAt(path);
  expect(runMigrations(db, directory)).toHaveLength(68);
  db.run("INSERT INTO uc_users VALUES ('user', 'en', 'done', 1, 1)");
  db.run("INSERT INTO uc_agent_registrations VALUES ('agent', 'codex', 'primary', 1, 1)");
  db.run(`INSERT INTO ar_run_coordination_records
    (run_id,run_key,turn_id,restore_epoch,fidelity,agent_registration_id,connector_installation_id,
     agent_session_generation,native_session_id,native_turn_id,initial_context_eligible,
     context_permission_generation,deletion_generation_observed,observability,state,created_at_ms,last_observed_at_ms)
    VALUES ('run','key','turn',0,'TURN_BOUNDED','agent','install',1,'session','turn',0,0,0,'OBSERVABLE','OPEN',1,1)`);
  const insert = (id: number, source: string) =>
    db.run(
      `INSERT INTO ar_run_fact_links
    (link_id,run_id,exposure_id,kind,source_id,source_revision_id,evidence_span_id,command_id,created_at_ms)
    VALUES (?, 'run',NULL,'USER_FEEDBACK',?,'revision','span',?,?)`,
      `link-${id}`,
      source,
      `command-${id}`,
      id,
    );
  db.run(
    `INSERT INTO ar_run_fact_links
    (link_id,run_id,exposure_id,kind,source_id,source_revision_id,evidence_span_id,native_session_id,native_turn_id,created_at_ms)
    VALUES ('source-link','run',NULL,'SOURCE_TURN','source-c','revision','span','session','turn',0)`,
  );
  insert(1, 'source-a');
  insert(2, 'source-a');
  const before = db.all('SELECT * FROM ar_run_fact_links ORDER BY link_id');
  const schemaObjectsSql = "SELECT name FROM sqlite_schema WHERE type IN ('index','trigger') ORDER BY name";
  const schemaObjectsBefore = db.all<{ name: string }>(schemaObjectsSql).map((row) => row.name);
  const ownedSchemaCountSql = `SELECT count(*) AS count FROM sqlite_schema
    WHERE type IN ('index','trigger') AND name NOT LIKE 'sqlite_autoindex_%'`;
  expect(db.get(ownedSchemaCountSql)).toEqual({ count: 321 });
  const policyIndexBefore = db.get("SELECT sql FROM sqlite_schema WHERE name='ar_p4_policy_evaluation'");
  const runsBefore = db.all('SELECT * FROM ar_run_coordination_records');
  db.exec(`CREATE TRIGGER reject_index BEFORE UPDATE OF schema_version ON sl_schema_metadata
    WHEN NEW.schema_version=69 BEGIN
      SELECT RAISE(ABORT,'synthetic index failure');
    END`);
  expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('synthetic index failure');
  expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 68 });
  expect(db.get("SELECT name FROM sqlite_schema WHERE name='ar_run_fact_links_feedback_run_source_idx'")).toBeUndefined();
  expect(db.all<{ name: string }>(schemaObjectsSql).map((row) => row.name)).toEqual([...schemaObjectsBefore, 'reject_index'].sort());
  expect(db.all('SELECT * FROM ar_run_fact_links ORDER BY link_id')).toEqual(before);
  expect(db.get("SELECT sql FROM sqlite_schema WHERE name='ar_p4_policy_evaluation'")).toEqual(policyIndexBefore);
  db.exec('DROP TRIGGER reject_index');
  expect(runMigrations(db, defaultMigrationsDir)).toEqual([69, 70, 71, 72, 73, 74, 75]);
  expect(db.all<{ name: string }>(schemaObjectsSql).map((row) => row.name)).toEqual(
    [
      ...schemaObjectsBefore,
      'ar_run_fact_links_feedback_run_source_idx',
      'se_sources_native_capture_origin',
      'app_source_library_exact_cardinality',
      'se_connector_native_event_immutable',
      'cg_cognitions_active_heads',
    ].sort(),
  );
  expect(db.get(ownedSchemaCountSql)).toEqual({ count: 326 });
  expect(db.all('SELECT * FROM ar_run_fact_links ORDER BY link_id')).toEqual(before);
  expect(db.all('SELECT * FROM ar_run_coordination_records')).toEqual(runsBefore);
  expect(db.get<{ sql: string }>("SELECT sql FROM sqlite_schema WHERE name='ar_p4_policy_evaluation'")?.sql).toContain(
    'WHERE policy_evaluation_id IS NOT NULL',
  );
  expect(
    db
      .all<{ detail: string }>('EXPLAIN QUERY PLAN SELECT run_id FROM ar_run_coordination_records WHERE policy_evaluation_id=?', 'evaluation')
      .map((row) => row.detail)
      .join('\n'),
  ).toContain('COVERING INDEX ar_p4_policy_evaluation');
  const repository = new SqliteAgentRuntimeRepository(db);
  expect(repository.feedbackCountsForRuns(['run']).get('run')).toBe(1);
  insert(3, 'source-b');
  expect(repository.feedbackCountsForRuns(['run']).get('run')).toBe(2);
  const plan = db
    .all<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT run_id, COUNT(DISTINCT source_id) FROM ar_run_fact_links WHERE kind='USER_FEEDBACK' AND run_id IN (?) GROUP BY run_id",
      'run',
    )
    .map((row) => row.detail)
    .join('\n');
  expect(plan).toContain('COVERING INDEX ar_run_fact_links_feedback_run_source_idx');
  expect(plan).not.toContain('TEMP B-TREE');
  db.run("DELETE FROM ar_run_fact_links WHERE link_id='link-1'");
  expect(repository.feedbackCountsForRuns(['run']).get('run')).toBe(2);
  expect(repository.deleteRunBatch('run', 1)).toBe(false);
  expect(repository.deleteRunBatch('run', 1)).toBe(false);
  expect(repository.deleteRunBatch('run', 1)).toBe(true);
  expect(repository.feedbackCountsForRuns(['run']).size).toBe(0);
  expect(runMigrations(db, defaultMigrationsDir)).toEqual([]);
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  db.close();
  const reopened = harness.databaseAt(path);
  expect(runMigrations(reopened, defaultMigrationsDir)).toEqual([]);
  expect(new SqliteAgentRuntimeRepository(reopened).feedbackCountsForRuns(['run']).size).toBe(0);
  expect(reopened.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
});
