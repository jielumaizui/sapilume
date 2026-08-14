import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import {
  canonicalModelDestinationJson,
  freezeModelDestination,
} from '../../modules/user-control/user-control-contract.js';
import {
  READ_MODEL_CLAIM_DUE_SQL,
  READ_MODEL_FIRST_UNFINISHED_SQL,
  ReadModelStore,
} from '../../support/read-models/read-model-store.js';
import { HIVE_VIEWPORT_EDGES_SQL } from '../../support/read-models/cognition-hive-read-model.js';
import { GARDEN_SUMMARY_SQL } from '../../support/read-models/garden-summary-read-model.js';
import { SqliteCognitionRepository } from './cognition-repository.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { DUE_CONNECTOR_INBOX_SQL } from './source-evidence-sql.js';
import {
  GLOBAL_SCHEMA_FAMILY,
  GLOBAL_SCHEMA_PAYLOAD_KIND,
  SchemaFamilyError,
  runMigrations,
} from './migrations.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-schema-'));
  directories.push(directory);
  return directory;
}

function databaseAt(path: string): SqliteDatabase {
  const database = openDatabase(path, 1_000);
  databases.push(database);
  return database;
}

function databaseAtVersion2(): SqliteDatabase {
  const migrationDirectory = temporaryDirectory();
  for (const name of ['0001_global_baseline.sql', '0002_source_contract.sql']) {
    copyFileSync(join(defaultMigrationsDir, name), join(migrationDirectory, name));
  }
  const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, migrationDirectory)).toEqual([1, 2]);
  return database;
}

function databaseAtVersion3(): SqliteDatabase {
  const migrationDirectory = temporaryDirectory();
  for (const name of [
    '0001_global_baseline.sql',
    '0002_source_contract.sql',
    '0003_cognition_context_contract.sql',
  ]) {
    copyFileSync(join(defaultMigrationsDir, name), join(migrationDirectory, name));
  }
  const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, migrationDirectory)).toEqual([1, 2, 3]);
  return database;
}

function databaseAtVersion4(): SqliteDatabase {
  const migrationDirectory = temporaryDirectory();
  for (const name of [
    '0001_global_baseline.sql',
    '0002_source_contract.sql',
    '0003_cognition_context_contract.sql',
    '0004_projection_hive_cache_contract.sql',
  ]) {
    copyFileSync(join(defaultMigrationsDir, name), join(migrationDirectory, name));
  }
  const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, migrationDirectory)).toEqual([1, 2, 3, 4]);
  return database;
}

function seedRun(database: SqliteDatabase, runId: string, turnId: string): void {
  database.run(`INSERT OR IGNORE INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(`INSERT OR IGNORE INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
  database.run(
    `INSERT INTO ar_run_coordination_records (
       run_id, turn_id, agent_registration_id, connector_installation_id,
       agent_session_generation, native_session_id, native_turn_id,
       context_permission_generation, deletion_generation_observed,
       observability, state, created_at_ms
     ) VALUES (?, ?, 'agent-1', 'installation-1', 1, 'session-1', ?, 0, 0,
               'OBSERVABLE', 'OPEN', 1)`,
    runId,
    turnId,
    turnId,
  );
}

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('sapilume-global-v1 migration family', () => {
  it('creates one Project-free family and checksum ledger from a fresh database', () => {
    expect(createHash('sha256').update(
      readFileSync(join(defaultMigrationsDir, '0001_global_baseline.sql')),
    ).digest('hex')).toBe('825990b1e9af949f7d830655296af66a949b85b96d1563572fd6f5cc856a35a9');
    expect(basename(defaultMigrationsDir)).toBe('global-migrations');
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([]);
    expect(database.get('SELECT * FROM sl_schema_metadata')).toMatchObject({
      metadata_id: 1,
      schema_family: GLOBAL_SCHEMA_FAMILY,
      payload_kind: GLOBAL_SCHEMA_PAYLOAD_KIND,
      schema_version: 14,
    });

    const ledger = database.all<{
      version: number;
      name: string;
      sha256: string;
    }>('SELECT version, name, sha256 FROM sl_schema_migrations ORDER BY version');
    expect(ledger).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((version) => {
      const suffix = version === 1 ? 'global_baseline'
        : version === 2 ? 'source_contract'
          : version === 3 ? 'cognition_context_contract'
            : version === 4 ? 'projection_hive_cache_contract'
              : version === 5 ? 'web_discovery_contract'
                : version === 6 ? 'garden_summary_contract'
                  : version === 7 ? 'cognition_batch_head_contract'
                    : version === 8 ? 'data_use_scope_v2_contract'
                      : version === 9 ? 'source_representation_contract'
                        : version === 10 ? 'native_locator_contract'
                          : version === 11 ? 'directory_binding_contract'
                            : version === 12 ? 'conversation_history_contract'
                              : version === 13 ? 'human_readable_export_contract'
                                : 'role_aware_model_profile_contract';
      const name = `${String(version).padStart(4, '0')}_${suffix}.sql`;
      return {
        version,
        name,
        sha256: createHash('sha256').update(readFileSync(join(defaultMigrationsDir, name))).digest('hex'),
      };
    }));
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(database.get(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'app_projection_changes'`,
    )).toBeUndefined();
    expect(database.get(
      `SELECT name FROM sqlite_schema WHERE type = 'index'
       AND name = 'app_projection_work_space_due'`,
    )).toEqual({ name: 'app_projection_work_space_due' });
    expect(database.get(
      `SELECT name FROM sqlite_schema WHERE type = 'index'
       AND name = 'app_projection_work_scheduled'`,
    )).toEqual({ name: 'app_projection_work_scheduled' });
    expect(database.all(
      `SELECT name FROM sqlite_schema WHERE type = 'index'
       AND name IN ('app_projection_work_due', 'app_projection_work_incomplete_owner')`,
    )).toEqual([]);
    expect(database.get(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'app_source_metadata_fts'`,
    )).toEqual({ name: 'app_source_metadata_fts' });
    expect(database.get(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'app_workshop_fts'`,
    )).toEqual({ name: 'app_workshop_fts' });
    expect(database.get(
      `SELECT name FROM sqlite_schema WHERE type = 'index'
       AND name = 'cg_explicit_commands_active_target'`,
    )).toEqual({ name: 'cg_explicit_commands_active_target' });

    const projectAuthority = database.get<{ count: number }>(`
      SELECT COUNT(*) AS count
      FROM sqlite_schema, pragma_table_info(sqlite_schema.name)
      WHERE sqlite_schema.type IN ('table', 'view')
        AND sqlite_schema.name NOT LIKE 'sqlite_%'
        AND (
          lower(pragma_table_info.name) IN ('project', 'project_id', 'project_ids')
          OR lower(pragma_table_info.name) LIKE '%_project_id'
          OR lower(pragma_table_info.name) LIKE '%_project_ids'
        )
    `)?.count;
    expect(projectAuthority).toBe(0);
    expect(
      database
        .all<{ name: string; notnull: number }>('PRAGMA table_info(cg_coverage_segments)')
        .find((column) => column.name === 'overlap_revision_refs_json'),
    ).toMatchObject({ notnull: 0 });
    expect(database.get<{ sql: string }>(
      `SELECT sql FROM sqlite_schema WHERE type = 'table'
       AND name = 'ar_context_delivery_results'`,
    )?.sql).not.toContain("'TIMEOUT'");

    const projectionClaimPlan = () => database.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${READ_MODEL_CLAIM_DUE_SQL}`,
      1,
      1,
      1,
      1,
      'claim-token',
      1_001,
      1,
      100,
      100,
      100,
      100,
    ).map((row) => row.detail).join('\n');
    const projectionClaimPlanIsBounded = () => {
      const plan = projectionClaimPlan();
      return (plan.match(/app_projection_work_space_due/g)?.length ?? 0) >= 4
        && !/SCAN app_projection_work_receipts/u.test(plan);
    };
    expect(projectionClaimPlanIsBounded()).toBe(true);

    const gardenSummaryPlan = database
      .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${GARDEN_SUMMARY_SQL}`)
      .map((row) => row.detail).join('\n');
    expect(gardenSummaryPlan).toContain('SEARCH garden USING INTEGER PRIMARY KEY (rowid=?)');
    expect(gardenSummaryPlan).toContain(
      'SEARCH sources USING INDEX sqlite_autoindex_app_projection_watermarks_1 (projection_kind=?)',
    );
    database.exec('SAVEPOINT projection_claim_index_mutation');
    database.exec('DROP INDEX app_projection_work_space_due');
    expect(() => projectionClaimPlan()).toThrow(/no such index/u);
    database.exec('ROLLBACK TO projection_claim_index_mutation');
    database.exec('RELEASE projection_claim_index_mutation');
    expect(projectionClaimPlanIsBounded()).toBe(true);

    const projectionWatermarkPlan = () => database.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${READ_MODEL_FIRST_UNFINISHED_SQL}`,
      'SOURCES', 0,
    ).map((row) => row.detail).join('\n');
    expect(projectionWatermarkPlan()).toContain('app_projection_work_watermark');
    expect(projectionWatermarkPlan()).not.toContain('USE TEMP B-TREE');
    database.exec('SAVEPOINT projection_watermark_index_mutation');
    database.exec('DROP INDEX app_projection_work_watermark');
    expect(() => projectionWatermarkPlan()).toThrow(/no such index/u);
    database.exec('ROLLBACK TO projection_watermark_index_mutation');
    database.exec('RELEASE projection_watermark_index_mutation');

    const indexedPlans: Array<{
      index: string;
      sql: string;
      parameters?: readonly (string | number)[];
    }> = [
      {
        index: 'app_source_library_rows_agent_kind',
        sql: `SELECT source_id FROM app_source_library_rows
              WHERE origin_agent_id = ? AND source_kind = ?
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: ['agent-1', 'FILE', 50],
      },
      {
        index: 'app_source_library_rows_agent_received',
        sql: `SELECT source_id FROM app_source_library_rows
              WHERE origin_agent_id = ?
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: ['agent-1', 50],
      },
      {
        index: 'app_cognition_fts_work_incomplete_owner',
        sql: `SELECT MIN(owner_watermark) FROM app_cognition_fts_work_receipts
              WHERE status != 'done'`,
      },
      {
        index: 'cg_model_calls_workshop_page',
        sql: `SELECT model_call_id FROM cg_model_calls WHERE operation_id = ?
              ORDER BY created_at_ms, model_call_id LIMIT 101`,
      },
      {
        index: 'cg_interpretations_workshop_page',
        sql: `SELECT interpretation_id FROM cg_interpretations WHERE operation_id = ?
              ORDER BY created_at_ms, interpretation_id LIMIT 101`,
      },
      {
        index: 'cg_proposals_workshop_page',
        sql: `SELECT proposal_id FROM cg_proposals WHERE operation_id = ?
              ORDER BY created_at_ms, proposal_id LIMIT 101`,
      },
      {
        index: 'cg_admission_decisions_workshop_page',
        sql: `SELECT admission_decision_id FROM cg_admission_decisions WHERE operation_id = ?
              ORDER BY created_at_ms, admission_decision_id LIMIT 101`,
      },
      {
        index: 'cg_relation_candidates_operation',
        sql: `SELECT candidate_id FROM cg_relation_candidates WHERE operation_id = ?
              ORDER BY created_at_ms, candidate_id LIMIT 101`,
      },
      {
        index: 'cg_relation_candidates_accepted',
        sql: `SELECT candidate_id FROM cg_relation_candidates
              WHERE state = 'ACCEPTED' AND accepted_relation_id = ?`,
      },
      {
        index: 'cg_topic_memberships_cognition_page',
        sql: `SELECT topic_id FROM cg_topic_memberships
              WHERE cognition_id = ? AND membership_seq > 0 AND membership_seq <= 100
              ORDER BY membership_seq LIMIT 51`,
      },
      {
        index: 'cg_collection_items_cognition_page',
        sql: `SELECT collection_id FROM cg_collection_items
              WHERE cognition_id = ? AND item_seq > 0 AND item_seq <= 100
              ORDER BY item_seq LIMIT 51`,
      },
      {
        index: 'cg_delivery_exceptions_cognition_page',
        sql: `SELECT agent_registration_id FROM cg_delivery_exceptions
              WHERE cognition_id = ? AND exception_seq > 0 AND exception_seq <= 100
              ORDER BY exception_seq LIMIT 51`,
      },
      {
        index: 'cg_revisions_context_continuous',
        sql: `SELECT cognitive_revision_id FROM cg_revisions
              WHERE lifecycle_state = 'ACTIVE' AND cognition_type = 'UserDirective'
              ORDER BY created_at_ms DESC, cognitive_revision_id LIMIT 100`,
      },
      {
        index: 'ct_context_decisions_pack',
        sql: `SELECT decision_id FROM ct_context_decisions WHERE pack_id = ?
              ORDER BY created_at_ms, decision_id`,
      },
      {
        index: 'ct_context_decisions_cognition',
        sql: `SELECT pack_id FROM ct_context_decisions WHERE cognition_id = ?`,
      },
      {
        index: 'ct_context_pack_sources_source',
        sql: `SELECT pack_id FROM ct_context_pack_sources WHERE source_id = ?`,
      },
      {
        index: 'ct_context_packs_retention',
        sql: `SELECT pack_id FROM ct_context_packs WHERE created_at_ms < ?`,
      },
      {
        index: 'sqlite_autoindex_ar_context_delivery_results_2',
        sql: `SELECT delivery_id FROM ar_context_delivery_results WHERE run_id = ?`,
      },
      {
        index: 'app_source_library_rows_received',
        sql: `SELECT source_id FROM app_source_library_rows
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: [50],
      },
      {
        index: 'app_source_library_rows_kind',
        sql: `SELECT source_id FROM app_source_library_rows WHERE source_kind = ?
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: ['FILE', 50],
      },
      {
        index: 'app_source_library_rows_coverage',
        sql: `SELECT source_id FROM app_source_library_rows WHERE coverage_state = ?
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: ['WAITING', 50],
      },
      {
        index: 'app_source_library_rows_folder',
        sql: `SELECT source_id FROM app_source_library_rows WHERE folder_id = ?
              ORDER BY received_at_ms DESC, source_id DESC LIMIT ?`,
        parameters: ['folder-1', 50],
      },
      {
        index: 'app_cognition_workshop_rows_created',
        sql: `SELECT operation_id FROM app_cognition_workshop_rows
              WHERE rowid <= CAST(? AS INTEGER)
              ORDER BY created_at_ms DESC, operation_id DESC LIMIT ?`,
        parameters: ['100000', 50],
      },
      {
        index: 'app_cognition_workshop_rows_state_created',
        sql: `SELECT operation_id FROM app_cognition_workshop_rows
              WHERE rowid <= CAST(? AS INTEGER) AND state = ?
              ORDER BY created_at_ms DESC, operation_id DESC LIMIT ?`,
        parameters: ['100000', 'completed', 50],
      },
      {
        index: 'se_connector_inbox_claim_order',
        sql: DUE_CONNECTOR_INBOX_SQL,
        parameters: [100, 50],
      },
    ];
    const plans = new Map<string, string>();
    for (const { index, sql, parameters = sql.includes('?') ? ['fixture'] : [] } of indexedPlans) {
      const plan = database.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...parameters)
        .map((row) => row.detail)
        .join('\n');
      plans.set(index, plan);
      expect(plan, sql).toContain(index);
      expect(plan, sql).not.toContain('USE TEMP B-TREE');
    }
    for (const index of [
      'app_cognition_workshop_rows_created',
      'app_cognition_workshop_rows_state_created',
      'se_connector_inbox_claim_order',
    ]) {
      const fixture = indexedPlans.find((candidate) => candidate.index === index)!;
      database.exec('SAVEPOINT query_index_mutation');
      database.exec(`DROP INDEX ${index}`);
      if (index === 'se_connector_inbox_claim_order') {
        expect(() => database.all(
          `EXPLAIN QUERY PLAN ${fixture.sql}`,
          ...(fixture.parameters ?? []),
        )).toThrow(/no such index/u);
      } else {
        const mutated = database.all<{ detail: string }>(
          `EXPLAIN QUERY PLAN ${fixture.sql}`,
          ...(fixture.parameters ?? []),
        ).map((row) => row.detail).join('\n');
        expect(mutated).not.toContain(index);
        expect(mutated).not.toBe(plans.get(index));
      }
      database.exec('ROLLBACK TO query_index_mutation');
      database.exec('RELEASE query_index_mutation');
    }

    const hiveEdgePlan = database.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${HIVE_VIEWPORT_EDGES_SQL}`,
      '["cognition-1"]',
      2_400,
      2_400,
      2_400,
    ).map((row) => row.detail).join('\n');
    expect(hiveEdgePlan).toContain('app_cognition_hive_edges_from');
    expect(hiveEdgePlan).toContain('app_cognition_hive_edges_to');
    expect(hiveEdgePlan).not.toMatch(/SCAN app_cognition_hive_edges/);
    // The only temp sort merges two direction-indexed branches after each is
    // capped at 2,400 rows; it cannot grow with the full relation corpus.
    expect(hiveEdgePlan).toContain('USE TEMP B-TREE FOR ORDER BY');
  });

  it('stores exactly one internally consistent Context delivery fact per run', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    seedRun(database, 'run-1', 'turn-1');
    seedRun(database, 'run-2', 'turn-2');
    seedRun(database, 'run-3', 'turn-3');

    database.run(
      `INSERT INTO ar_context_delivery_results
         (delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms)
       VALUES ('delivery-1', 'run-1', 'INDEX_STALE', NULL, 1, 1)`,
    );
    expect(() => database.run(
      `INSERT INTO ar_context_delivery_results
         (delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms)
       VALUES ('delivery-duplicate', 'run-1', 'REJECTED', NULL, 1, 2)`,
    )).toThrow(/UNIQUE/);
    expect(() => database.run(
      `INSERT INTO ar_context_delivery_results
         (delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms)
       VALUES ('delivery-missing-pack', 'run-2', 'PREPARED', NULL, 1, 1)`,
    )).toThrow(/CHECK/);
    expect(() => database.run(
      `INSERT INTO ar_context_delivery_results
         (delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms)
       VALUES ('delivery-impossible-pack', 'run-3', 'UNAVAILABLE', 'pack-1', 1, 1)`,
    )).toThrow(/CHECK/);
  });

  it('converges duplicate active direct commands before enforcing one active target', () => {
    const database = databaseAtVersion4();
    database.run(
      `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
       VALUES ('cognition-1', NULL, 'ACTIVE', 1)`,
    );
    for (const suffix of ['a', 'b', 'c']) {
      database.run(
        `INSERT INTO cg_triggers (
           trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
         ) VALUES (?, 'EXPLICIT_COMMAND', 0, 'migration-test', 1, 10)`,
        `trigger-${suffix}`,
      );
      database.run(
        `INSERT INTO cg_operations (
           operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms
         ) VALUES (?, ?, 'received', 'sha256:migration', 10, 10)`,
        `operation-${suffix}`,
        `trigger-${suffix}`,
      );
    }
    database.run(
      `INSERT INTO cg_explicit_commands (
         command_id, operation_id, channel, command_kind, command_text,
         caller_idempotency_key, target_hint_json, created_at_ms
       ) VALUES
         ('command-a', 'operation-a', 'BROWSER', 'CORRECT', 'first', 'key-a',
          '{"kind":"COGNITION_ID","cognitionId":"cognition-1"}', 10),
         ('command-b', 'operation-b', 'BROWSER', 'FORGET', 'second', 'key-b',
          '{"kind":"COGNITION_ID","cognitionId":"cognition-1"}', 10)`,
    );
    database.run(
      `INSERT INTO app_cognition_workshop_rows (
         operation_id, state, created_at_ms, updated_at_ms, row_updated_at_ms
       ) VALUES
         ('operation-a', 'received', 10, 10, 10),
         ('operation-b', 'received', 10, 10, 10)`,
    );

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(database.all(
      `SELECT command_id, target_cognition_id, final_result, final_detail_code,
              finalized_at_ms IS NOT NULL AS finalized
       FROM cg_explicit_commands ORDER BY command_id`,
    )).toEqual([
      {
        command_id: 'command-a',
        target_cognition_id: 'cognition-1',
        final_result: null,
        final_detail_code: null,
        finalized: 0,
      },
      {
        command_id: 'command-b',
        target_cognition_id: 'cognition-1',
        final_result: 'CONFLICT_RETRY_REQUIRED',
        final_detail_code: 'COGNITION_TARGET_BUSY',
        finalized: 1,
      },
    ]);
    expect(database.get(
      `SELECT state, due_at_ms, waiting_deadline_ms, last_error_code, failure_code,
              claim_token, claimed_at_ms, lease_until_ms,
              finished_at_ms IS NOT NULL AS finished, terminal_at_ms IS NOT NULL AS terminal
       FROM cg_operations WHERE operation_id = 'operation-b'`,
    )).toEqual({
      state: 'conflict',
      due_at_ms: null,
      waiting_deadline_ms: null,
      last_error_code: 'COGNITION_TARGET_BUSY',
      failure_code: 'COGNITION_TARGET_BUSY',
      claim_token: null,
      claimed_at_ms: null,
      lease_until_ms: null,
      finished: 1,
      terminal: 1,
    });
    expect(database.get(
      `SELECT state, final_result, detail_code
       FROM app_cognition_workshop_rows WHERE operation_id = 'operation-b'`,
    )).toEqual({
      state: 'conflict',
      final_result: 'CONFLICT_RETRY_REQUIRED',
      detail_code: 'COGNITION_TARGET_BUSY',
    });
    expect(database.get(
      `SELECT text FROM app_workshop_fts
       WHERE operation_id = 'operation-b' AND artifact_kind = 'OPERATION'`,
    )).toEqual({
      text: 'conflict CONFLICT_RETRY_REQUIRED COGNITION_TARGET_BUSY COGNITION_TARGET_BUSY',
    });
    expect(() => database.run(
      `INSERT INTO cg_explicit_commands (
         command_id, operation_id, channel, command_kind, command_text,
         caller_idempotency_key, target_hint_json, target_cognition_id, created_at_ms
       ) VALUES (
         'command-c', 'operation-c', 'BROWSER', 'CORRECT', 'third', 'key-c',
         '{"kind":"COGNITION_ID","cognitionId":"cognition-1"}', 'cognition-1', 11
       )`,
    )).toThrow(/UNIQUE/);
  });

  it('migrates REMOTE profiles to role-aware destinations and zeroes LOCAL semantics (0014)', () => {
    const v13Directory = temporaryDirectory();
    for (const name of [
      '0001_global_baseline.sql',
      '0002_source_contract.sql',
      '0003_cognition_context_contract.sql',
      '0004_projection_hive_cache_contract.sql',
      '0005_web_discovery_contract.sql',
      '0006_garden_summary_contract.sql',
      '0007_cognition_batch_head_contract.sql',
      '0008_data_use_scope_v2_contract.sql',
      '0009_source_representation_contract.sql',
      '0010_native_locator_contract.sql',
      '0011_directory_binding_contract.sql',
      '0012_conversation_history_contract.sql',
      '0013_human_readable_export_contract.sql',
    ]) {
      copyFileSync(join(defaultMigrationsDir, name), join(v13Directory, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v13Directory)).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
    );
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(
      `INSERT INTO app_configuration_values (key, value_json, revision, updated_at_ms)
       VALUES ('cognition.model.timeout_ms', '45000', 1, 1)`,
    );
    database.run(
      `INSERT INTO uc_cognition_model_profiles (
         profile_id, adapter_kind, endpoint_url, model_id, processing_location,
         credential_ref, credential_fingerprint, input_budget_tokens,
         output_budget_tokens, state, generation, created_at_ms, updated_at_ms
       ) VALUES
         ('profile-remote', 'OPENAI_COMPATIBLE', 'https://models.example.com:8443/v1/chat/completions',
          'qwen3', 'REMOTE', 'cred-ref-1', 'sha256:aa', 4096, 1024, 'active', 3, 10, 20),
         ('profile-ipv6', 'OPENAI_COMPATIBLE', 'https://[2001:db8::1]:8443/v1/chat/completions',
          'qwen3', 'REMOTE', NULL, NULL, 4096, 1024, 'candidate', 1, 12, 22),
         ('profile-idn', 'OPENAI_COMPATIBLE', 'https://mödels.example.com/v1/chat/completions',
          'qwen3', 'REMOTE', 'cred-idn', 'sha256:bb', 4096, 1024, 'candidate', 1, 13, 23),
         ('profile-empty-port', 'OPENAI_COMPATIBLE', 'https://models.example.com:/v1/chat/completions',
          'qwen3', 'REMOTE', 'cred-ep', 'sha256:cc', 4096, 1024, 'candidate', 1, 14, 24),
         ('profile-bad-host', 'OPENAI_COMPATIBLE', 'https://:8443/v1/chat/completions',
          'qwen3', 'REMOTE', NULL, NULL, 4096, 1024, 'candidate', 1, 15, 25),
         ('profile-local', 'OPENAI_COMPATIBLE', 'http://127.0.0.1:11434/v1/chat/completions',
          'ollama', 'LOCAL', 'cred-local', 'sha256:dd', 4096, 1024, 'candidate', 1, 11, 21)`,
    );
    const destinationCorpus = [
      ['profile-default', 'https://models.example.com', null],
      ['profile-uppercase', 'https://MODELS.EXAMPLE.COM/v1/chat', null],
      ['profile-userinfo', 'https://user@models.example.com/v1', 'cred-userinfo'],
      ['profile-password', 'https://user:secret@models.example.com/v1', null],
      ['profile-query', 'https://models.example.com/v1?mode=fast', null],
      ['profile-fragment', 'https://models.example.com/v1#fragment', null],
      ['profile-space', 'https://models.example.com/v1 chat', null],
      ['profile-percent', 'https://models.example.com/v1/%63hat', null],
      ['profile-dot-segment', 'https://models.example.com/v1/../chat', null],
      ['profile-backslash', 'https://models.example.com/v1\\chat', null],
      ['profile-ip-number', 'https://127.1/v1/chat', null],
    ] as const;
    for (const [profileId, endpointUrl, credentialRef] of destinationCorpus) {
      database.run(
        `INSERT INTO uc_cognition_model_profiles (
           profile_id, adapter_kind, endpoint_url, model_id, processing_location,
           credential_ref, credential_fingerprint, input_budget_tokens,
           output_budget_tokens, state, generation, created_at_ms, updated_at_ms
         ) VALUES (?, 'OPENAI_COMPATIBLE', ?, 'qwen3', 'REMOTE', ?, ?,
                   4096, 1024, 'candidate', 1, 16, 26)`,
        profileId,
        endpointUrl,
        credentialRef,
        credentialRef === null ? null : 'sha256:ee',
      );
    }
    const localScope =
      '{"agent":{"mode":"ANY"},"source":{"mode":"ANY"},"operation":{"mode":"ANY"},' +
      '"processingLocation":{"mode":"EXACT","value":"LOCAL"},"provider":{"mode":"ANY"},' +
      '"profileGeneration":{"mode":"ANY"},"binding":{"mode":"ANY"}}';
    const remoteScope = localScope.replace('"LOCAL"', '"REMOTE"');
    database.run(
      `INSERT INTO dl_data_use_grants (
         permission_id, use_kind, user_id, scope_json, state, generation,
         retention_policy, created_at_ms, updated_at_ms
       ) VALUES
         ('grant-local', 'MODEL_PROCESSING', 'user-1', ?, 'granted', 1, 'KEEP_UNTIL_USER_DELETES', 1, 1),
         ('grant-remote', 'MODEL_PROCESSING', 'user-1', ?, 'granted', 1, 'KEEP_UNTIL_USER_DELETES', 1, 1)`,
      localScope,
      remoteScope,
    );
    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
       ) VALUES ('trigger-1', 'EXPLICIT_COMMAND', 0, 'migration-test', 1, 1)`,
    );
    database.run(
      `INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest, permission_snapshot_json,
         created_at_ms, updated_at_ms, terminal_at_ms
       ) VALUES
       (
         'operation-1', 'trigger-1', 'completed', 'sha256:migration-terminal',
         '{"generation":1,"matchedPermissionIds":["grant-local"],"providerId":"profile-local",' ||
         '"profileGeneration":1,"processingLocation":"LOCAL"}',
         1, 1, 1
       ),
       (
         'operation-2', 'trigger-1', 'retry_pending', 'sha256:migration-live',
         '{"generation":1,"matchedPermissionIds":["grant-local"],"providerId":"profile-local",' ||
         '"profileGeneration":1,"processingLocation":"LOCAL"}',
         2, 3, NULL
       )`,
    );
    database.run(
      `INSERT INTO cg_explicit_commands (
         command_id, operation_id, channel, command_kind, command_text,
         caller_idempotency_key, created_at_ms
       ) VALUES ('command-2', 'operation-2', 'BROWSER', 'REMEMBER', 'remember this', 'migration-2', 2)`,
    );
    database.run(
      `INSERT INTO cg_model_calls (
         model_call_id, operation_id, round_no, http_attempts, repair_used,
         latency_ms, status, error_code, created_at_ms
       ) VALUES ('model-call-1', 'operation-1', 1, 1, 0, 10, 'SUCCEEDED', NULL, 1)`,
    );

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([14]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);

    expect(database.all(
      `SELECT profile_id, model_role, state, generation, timeout_ms, capability_fingerprint
       FROM uc_cognition_model_profiles ORDER BY profile_id`,
    )).toEqual([
      {
        profile_id: 'profile-default',
        model_role: 'LLM',
        state: 'candidate',
        generation: 1,
        timeout_ms: 45_000,
        capability_fingerprint: null,
      },
      {
        profile_id: 'profile-remote',
        model_role: 'LLM',
        state: 'active',
        generation: 3,
        timeout_ms: 45_000,
        capability_fingerprint: null,
      },
      {
        profile_id: 'profile-uppercase',
        model_role: 'LLM',
        state: 'candidate',
        generation: 1,
        timeout_ms: 45_000,
        capability_fingerprint: null,
      },
    ]);
    expect(database.get(
      `SELECT key FROM app_configuration_values WHERE key = 'cognition.model.timeout_ms'`,
    )).toBeUndefined();
    // Forms that require a WHATWG parser are outside the immutable SQL subset.
    expect(database.get(
      `SELECT destination_json FROM uc_cognition_model_profiles WHERE profile_id = 'profile-ipv6'`,
    )).toBeUndefined();
    // IDN/empty-port/malformed/LOCAL rows are honestly deleted, and every
    // deleted row with a credential leaves a PENDING cleanup operation.
    expect(database.all(
      `SELECT cleanup_id, service, account, owner_kind, owner_id, status, attempt_count
       FROM uc_credential_cleanup_operations ORDER BY cleanup_id`,
    )).toEqual([
      {
        cleanup_id: 'migration-0014:profile-empty-port',
        service: 'com.sapilume.cognition-model.llm',
        account: 'cred-ep',
        owner_kind: 'MODEL_PROFILE',
        owner_id: 'profile-empty-port',
        status: 'PENDING',
        attempt_count: 0,
      },
      {
        cleanup_id: 'migration-0014:profile-idn',
        service: 'com.sapilume.cognition-model.llm',
        account: 'cred-idn',
        owner_kind: 'MODEL_PROFILE',
        owner_id: 'profile-idn',
        status: 'PENDING',
        attempt_count: 0,
      },
      {
        cleanup_id: 'migration-0014:profile-local',
        service: 'com.sapilume.cognition-model.llm',
        account: 'cred-local',
        owner_kind: 'MODEL_PROFILE',
        owner_id: 'profile-local',
        status: 'PENDING',
        attempt_count: 0,
      },
      {
        cleanup_id: 'migration-0014:profile-userinfo',
        service: 'com.sapilume.cognition-model.llm',
        account: 'cred-userinfo',
        owner_kind: 'MODEL_PROFILE',
        owner_id: 'profile-userinfo',
        status: 'PENDING',
        attempt_count: 0,
      },
    ]);
    expect(database.get(
      `SELECT destination_json FROM uc_cognition_model_profiles WHERE profile_id = 'profile-remote'`,
    )).toEqual({
      destination_json:
        '{"scheme":"https","host":"models.example.com","port":8443,' +
        '"basePath":"/v1/chat/completions","tls":"required","proxy":"none",' +
        '"redirect":"deny","transport":"https-fetch/1"}',
    });
    const migratedDestinations = database.all<{
      endpoint_url: string;
      destination_json: string;
    }>(`SELECT endpoint_url, destination_json FROM uc_cognition_model_profiles`);
    expect(migratedDestinations.length).toBeGreaterThan(0);
    for (const row of migratedDestinations) {
      const frozen = freezeModelDestination(row.endpoint_url);
      expect(frozen, row.endpoint_url).not.toBeNull();
      expect(row.destination_json, row.endpoint_url).toBe(
        canonicalModelDestinationJson(frozen!),
      );
    }
    expect(database.get<{ sql: string }>(
      `SELECT sql FROM sqlite_schema WHERE type = 'index'
       AND name = 'uc_cognition_model_profiles_single_active'`,
    )?.sql).toContain('model_role');
    expect(database.get<{ sql: string }>(
      `SELECT sql FROM sqlite_schema WHERE type = 'table'
       AND name = 'uc_cognition_model_profiles'`,
    )?.sql).not.toContain('processing_location');

    expect(database.all(
      `SELECT permission_id FROM dl_data_use_grants ORDER BY permission_id`,
    )).toEqual([{ permission_id: 'grant-remote' }]);
    const localSnapshot =
      '{"generation":1,"matchedPermissionIds":["grant-local"],"providerId":"profile-local",' +
      '"profileGeneration":1,"processingLocation":"LOCAL"}';
    expect(database.get(
      `SELECT state, permission_snapshot_json, failure_code
       FROM cg_operations WHERE operation_id = 'operation-1'`,
    )).toEqual({
      state: 'completed',
      permission_snapshot_json: localSnapshot,
      failure_code: null,
    });
    expect(database.get(
      `SELECT state, permission_snapshot_json, failure_code, claim_token, terminal_at_ms
       FROM cg_operations WHERE operation_id = 'operation-2'`,
    )).toEqual({
      state: 'failed',
      permission_snapshot_json: localSnapshot,
      failure_code: 'MODEL_PROFILE_SNAPSHOT_STALE_MIGRATION',
      claim_token: null,
      terminal_at_ms: 3,
    });
    expect(database.get(
      `SELECT final_result, final_detail_code, finalized_at_ms
       FROM cg_explicit_commands WHERE command_id = 'command-2'`,
    )).toEqual({
      final_result: 'FAILED',
      final_detail_code: 'MODEL_PROFILE_SNAPSHOT_STALE_MIGRATION',
      finalized_at_ms: 3,
    });
    expect(database.get(
      `SELECT model_role FROM cg_model_calls WHERE model_call_id = 'model-call-1'`,
    )).toEqual({ model_role: 'INTERPRETATION' });
  });

  it('upgrades an existing v1 database atomically without changing the published v1 migration', () => {
    const v1Directory = temporaryDirectory();
    copyFileSync(
      join(defaultMigrationsDir, '0001_global_baseline.sql'),
      join(v1Directory, '0001_global_baseline.sql'),
    );
    const path = join(temporaryDirectory(), 'sapilume.db');
    const database = databaseAt(path);
    expect(runMigrations(database, v1Directory)).toEqual([1]);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(
      `INSERT INTO se_sources
         (source_id, user_id, source_kind, stable_origin_key, source_generation,
          lifecycle_state, created_at_ms)
       VALUES ('source-1', 'user-1', 'FILE', ?, 1, 'ACTIVE', 1)`,
      Buffer.from('source-1'),
    );
    database.run(
      `INSERT INTO se_content_objects
         (content_id, sha256, byte_length, payload, created_at_ms)
       VALUES ('content-1', ?, 16, ?, 1)`,
      createHash('sha256').update('migration target').digest('hex'),
      Buffer.from('migration target'),
    );
    database.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, revision_seq, revision_kind, completeness,
          content_id, permission_generation_observed, deletion_generation_observed, committed_at_ms)
       VALUES ('source-revision-1', 'source-1', 1, 'FILE_IMPORTED', 'COMPLETE',
               'content-1', 0, 0, 1)`,
    );
    database.run(
      `INSERT INTO se_evidence
         (evidence_id, source_revision_id, role, fragment_ordinal, created_at_ms)
       VALUES ('evidence-1', 'source-revision-1', 'DOCUMENT', 0, 1)`,
    );
    database.run(
      `INSERT INTO se_evidence_spans
         (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
          quote_sha256, line_start, line_end, created_at_ms)
       VALUES ('span-1', 'evidence-1', 0, 16, ?, 1, 1, 1)`,
      createHash('sha256').update('migration target').digest('hex'),
    );
    database.run(
      `INSERT INTO se_import_receipts (
         import_request_id, user_id, source_id, file_origin_id, import_mode,
         original_sha256, canonical_sha256, created_at_ms
       ) VALUES ('import-1', 'user-1', 'source-1', 'file-origin-1', 'IMPORT_ONLY', ?, ?, 1)`,
      createHash('sha256').update('migration target').digest('hex'),
      createHash('sha256').update('migration target').digest('hex'),
    );
    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
       ) VALUES ('trigger-1', 'EXPLICIT_COMMAND', 0, 'migration-test', 1, 1)`,
    );
    database.run(
      `INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms
       ) VALUES ('operation-1', 'trigger-1', 'completed', 'sha256:migration', 1, 1, 1)`,
    );
    database.run(
      `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
       VALUES ('cognition-1', NULL, 'ACTIVE', 1)`,
    );
    database.run(
      `INSERT INTO cg_revisions (
         cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
         applicability_json, allowed_influence_json, temporal_validity, uncertainty,
         assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
       ) VALUES (
         'cognition-revision-1', 'cognition-1', 1, 'migration cognition', 'WorldClaim',
         '{}', '["RETRIEVAL"]', 'STANDING', 0.1,
         'AUTO_DERIVED', 'operation-1', 'ACTIVE', 1
       )`,
    );
    database.run(
      `UPDATE cg_cognitions SET current_revision_id = 'cognition-revision-1'
       WHERE cognition_id = 'cognition-1'`,
    );
    database.run(
      `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
       VALUES ('cognition-2', NULL, 'ACTIVE', 1)`,
    );
    database.run(
      `INSERT INTO cg_revisions (
         cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
         applicability_json, allowed_influence_json, temporal_validity, uncertainty,
         assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
       ) VALUES (
         'cognition-revision-2', 'cognition-2', 1, 'second cognition', 'WorldClaim',
         '{}', '["RETRIEVAL"]', 'STANDING', 0.1,
         'AUTO_DERIVED', 'operation-1', 'ACTIVE', 1
       )`,
    );
    database.run(
      `UPDATE cg_cognitions SET current_revision_id = 'cognition-revision-2'
       WHERE cognition_id = 'cognition-2'`,
    );
    database.run(
      `INSERT INTO cg_model_calls (
         model_call_id, operation_id, round_no, http_attempts, repair_used,
         latency_ms, status, error_code, created_at_ms
       ) VALUES ('model-call-1', 'operation-1', 1, 1, 0, 10, 'SUCCEEDED', NULL, 1)`,
    );
    database.run(
      `INSERT INTO cg_interpretations (
         interpretation_id, operation_id, model_call_id, round_no, statement,
         proposed_type, applicability_json, allowed_influence_json,
         temporal_validity, effective_from_ms, expires_at_ms, uncertainty,
         assertion_status, rationale_summary, target_span_refs_json,
         source_revision_refs_json, relation_kind, relation_revision_id, created_at_ms
       ) VALUES (
         'interpretation-1', 'operation-1', 'model-call-1', 1, 'migration cognition',
         'WorldClaim', '{}', '["RETRIEVAL"]', 'STANDING', NULL, NULL, 0.1,
         'AUTO_DERIVED', 'legacy relation metadata', '[]', '["source-revision-1"]',
         'NARROWS', 'cognition-revision-2', 1
       )`,
    );
    database.run(
      `INSERT INTO cg_admission_decisions (
         admission_decision_id, operation_id, proposal_id, decision, reason_code,
         explanation, result_cognition_id, result_revision_id, created_at_ms
       ) VALUES (
         'decision-1', 'operation-1', NULL, 'ACCEPT', 'MIGRATION_FIXTURE',
         NULL, 'cognition-1', 'cognition-revision-1', 1
       )`,
    );
    database.run(
      `INSERT INTO cg_relations (
         relation_id, from_revision_id, to_revision_id, relation_type,
         admission_decision_id, created_by_operation_id, explanation,
         lifecycle_state, created_at_ms
       ) VALUES (
         'relation-1', 'cognition-revision-1', 'cognition-revision-2', 'SUPPORTS',
         'decision-1', 'operation-1', 'fixture relation', 'ACTIVE', 1
       )`,
    );
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    database.run(
      `INSERT INTO ar_run_coordination_records (
         run_id, turn_id, agent_registration_id, connector_installation_id,
         agent_session_generation, native_session_id, native_turn_id, context_permission_generation,
         deletion_generation_observed, observability, state, created_at_ms
       ) VALUES (
         'legacy-timeout-run', 'legacy-timeout-turn', 'agent-1', 'installation-1', 1,
         'session-1', 'turn-1', 1, 0, 'OBSERVABLE', 'OPEN', 1
       )`,
    );
    database.run(
      `INSERT INTO ar_context_delivery_results (
         delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms
       ) VALUES ('legacy-timeout-delivery', 'legacy-timeout-run', 'TIMEOUT', NULL, 1500, 1)`,
    );
    database.run(
      `UPDATE dl_data_use_generations
       SET current_generation = 4, updated_at_ms = 1
       WHERE use_kind = 'CONTEXT_DELIVERY'`,
    );
    database.run(
      `INSERT INTO dl_data_use_grants (
         permission_id, use_kind, user_id, agent_registration_id, source_id,
         operation_id, processing_location, provider_id, profile_generation,
         state, generation, retention_policy, created_at_ms, updated_at_ms
       ) VALUES (
         'permission-1', 'CONTEXT_DELIVERY', 'user-1', 'agent-1', NULL,
         NULL, NULL, NULL, NULL, 'granted', 4, 'SESSION', 1, 1
       )`,
    );
    database.run(
      `INSERT INTO dl_deletion_generations
         (target_type, target_key, generation, updated_at_ms)
       VALUES ('USER', 'user-1', 7, 1)`,
    );
    const preservedAuthority = {
      heads: database.all(
        `SELECT cognition_id, current_revision_id, lifecycle_state
         FROM cg_cognitions ORDER BY cognition_id`,
      ),
      relations: database.all('SELECT * FROM cg_relations ORDER BY relation_id'),
      permissionGeneration: database.get(
        `SELECT current_generation FROM dl_data_use_generations
         WHERE use_kind = 'CONTEXT_DELIVERY'`,
      ),
      deletionGeneration: database.get(
        `SELECT generation FROM dl_deletion_generations
         WHERE target_type = 'USER' AND target_key = 'user-1'`,
      ),
    };

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 14 });
    expect(database.all('SELECT version FROM sl_schema_migrations ORDER BY version')).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
      { version: 4 },
      { version: 5 },
      { version: 6 },
      { version: 7 },
      { version: 8 },
      { version: 9 },
      { version: 10 },
      { version: 11 },
      { version: 12 },
      { version: 13 },
      { version: 14 },
    ]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'se_source_folders'"))
      .toEqual({ name: 'se_source_folders' });
    expect(database.get(
      `SELECT status, next_utf8_byte_offset, next_chunk_ordinal
       FROM se_exact_quote_index_work WHERE evidence_id = 'evidence-1'`,
    )).toEqual({ status: 'pending', next_utf8_byte_offset: 0, next_chunk_ordinal: 0 });
    expect(database.get('SELECT COUNT(*) AS count FROM se_exact_quote_documents'))
      .toEqual({ count: 1 });
    expect(database.get('SELECT COUNT(*) AS count FROM se_exact_quote_index'))
      .toEqual({ count: 0 });
    expect(database.get('SELECT watermark, active_head_count FROM cg_owner_state')).toEqual({
      watermark: 0,
      active_head_count: 2,
    });
    expect(database.all(
      `SELECT name FROM sqlite_schema
       WHERE type = 'trigger' AND name LIKE 'cg_cognitions_head_state_%'`,
    )).toEqual([]);
    expect(database.get(
      `SELECT name FROM sqlite_schema
       WHERE type = 'index' AND name = 'cg_revisions_created_operation'`,
    )).toEqual({ name: 'cg_revisions_created_operation' });
    expect(database.all(
      `SELECT cognition_id, current_statement_utf8_bytes
       FROM cg_cognitions ORDER BY cognition_id`,
    )).toEqual([
      { cognition_id: 'cognition-1', current_statement_utf8_bytes: 19 },
      { cognition_id: 'cognition-2', current_statement_utf8_bytes: 16 },
    ]);
    expect(database.get('SELECT context_watermark FROM cg_owner_state')).toEqual({
      context_watermark: 0,
    });
    expect(database.get('SELECT COUNT(*) AS count FROM cg_relation_candidates')).toEqual({ count: 0 });
    expect(database.get(
      `SELECT relation_kind, relation_revision_id, relation_confidence, relation_explanation
       FROM cg_interpretations WHERE interpretation_id = 'interpretation-1'`,
    )).toEqual({
      relation_kind: 'NARROWS',
      relation_revision_id: 'cognition-revision-2',
      relation_confidence: null,
      relation_explanation: null,
    });
    expect(database.get('SELECT COUNT(*) AS count FROM cg_topics')).toEqual({ count: 0 });
    expect(database.get('SELECT COUNT(*) AS count FROM cg_collections')).toEqual({ count: 0 });
    expect(database.get('SELECT COUNT(*) AS count FROM cg_delivery_exceptions')).toEqual({ count: 0 });
    expect(database.get(
      `SELECT COUNT(*) AS count FROM ar_run_coordination_records
       WHERE run_id = 'legacy-timeout-run'`,
    )).toEqual({ count: 0 });
    expect(database.all(
      `SELECT projection_kind, owner_kind, owner_object_id, owner_watermark, status
       FROM app_projection_work_receipts
       ORDER BY projection_kind, owner_watermark`,
    )).toEqual([
      {
        projection_kind: 'GARDEN', owner_kind: 'OPERATION',
        owner_object_id: 'operation-1', owner_watermark: 1, status: 'pending',
      },
      {
        projection_kind: 'GARDEN', owner_kind: 'COGNITION',
        owner_object_id: 'cognition-1', owner_watermark: 2, status: 'pending',
      },
      {
        projection_kind: 'GARDEN', owner_kind: 'COGNITION',
        owner_object_id: 'cognition-2', owner_watermark: 3, status: 'pending',
      },
      {
        projection_kind: 'HIVE', owner_kind: 'COGNITION',
        owner_object_id: 'cognition-1', owner_watermark: 1, status: 'pending',
      },
      {
        projection_kind: 'HIVE', owner_kind: 'COGNITION',
        owner_object_id: 'cognition-2', owner_watermark: 2, status: 'pending',
      },
      {
        projection_kind: 'HIVE', owner_kind: 'RELATION',
        owner_object_id: 'relation-1', owner_watermark: 3, status: 'pending',
      },
      {
        projection_kind: 'SOURCES', owner_kind: 'SOURCE',
        owner_object_id: 'source-1', owner_watermark: 1, status: 'pending',
      },
      {
        projection_kind: 'WORKSHOP', owner_kind: 'OPERATION',
        owner_object_id: 'operation-1', owner_watermark: 1, status: 'pending',
      },
    ]);
    expect(database.all(
      `SELECT projection_kind, owner_watermark, latest_written_owner_watermark,
              pending_count, processing_count, failed_count, backlog_count, readiness
       FROM app_projection_watermarks ORDER BY projection_kind`,
    )).toEqual([
      {
        projection_kind: 'GARDEN', owner_watermark: 0, latest_written_owner_watermark: 3,
        pending_count: 3, processing_count: 0, failed_count: 0, backlog_count: 3,
        readiness: 'UPDATING',
      },
      {
        projection_kind: 'HIVE', owner_watermark: 0, latest_written_owner_watermark: 3,
        pending_count: 3, processing_count: 0, failed_count: 0, backlog_count: 3,
        readiness: 'UPDATING',
      },
      {
        projection_kind: 'SOURCES', owner_watermark: 0, latest_written_owner_watermark: 1,
        pending_count: 1, processing_count: 0, failed_count: 0, backlog_count: 1,
        readiness: 'UPDATING',
      },
      {
        projection_kind: 'WORKSHOP', owner_watermark: 0, latest_written_owner_watermark: 1,
        pending_count: 1, processing_count: 0, failed_count: 0, backlog_count: 1,
        readiness: 'UPDATING',
      },
    ]);
    expect(database.get(
      `SELECT layout_version, next_position_seq FROM app_cognition_hive_layout_meta`,
    )).toEqual({ layout_version: 2, next_position_seq: 0 });
    expect(database.get(
      `SELECT permission_generation, deletion_generation
       FROM dl_owner_generation_watermarks WHERE metadata_id = 1`,
    )).toEqual({ permission_generation: 4, deletion_generation: 7 });
    expect(database.get<{ sql: string }>(
      `SELECT sql FROM sqlite_schema WHERE type = 'table'
       AND name = 'ar_context_delivery_results'`,
    )?.sql).not.toContain("'TIMEOUT'");
    expect({
      heads: database.all(
        `SELECT cognition_id, current_revision_id, lifecycle_state
         FROM cg_cognitions ORDER BY cognition_id`,
      ),
      relations: database.all('SELECT * FROM cg_relations ORDER BY relation_id'),
      permissionGeneration: database.get(
        `SELECT current_generation FROM dl_data_use_generations
         WHERE use_kind = 'CONTEXT_DELIVERY'`,
      ),
      deletionGeneration: database.get(
        `SELECT generation FROM dl_deletion_generations
         WHERE target_type = 'USER' AND target_key = 'user-1'`,
      ),
    }).toEqual(preservedAuthority);
    // The v1 grant row survives 0008 and 0011 as the semantically identical
    // seven-dimension V2 scope (binding backfilled as an explicit ANY).
    expect(database.all('SELECT * FROM dl_data_use_grants ORDER BY permission_id')).toEqual([{
      permission_id: 'permission-1',
      use_kind: 'CONTEXT_DELIVERY',
      user_id: 'user-1',
      scope_json: '{"agent":{"mode":"EXACT","value":"agent-1"},"source":{"mode":"ANY"},' +
        '"operation":{"mode":"ANY"},"processingLocation":{"mode":"ANY"},' +
        '"provider":{"mode":"ANY"},"profileGeneration":{"mode":"ANY"},"binding":{"mode":"ANY"}}',
      state: 'granted',
      generation: 4,
      retention_policy: 'SESSION',
      created_at_ms: 1,
      updated_at_ms: 1,
    }]);
    const expectedHeadDigest = createHash('sha256');
    for (const value of [
      'cognition-1',
      'cognition-revision-1',
      'cognition-2',
      'cognition-revision-2',
    ]) {
      const bytes = Buffer.from(value, 'utf8');
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(bytes.byteLength);
      expectedHeadDigest.update(length).update(bytes);
    }
    expect(new SqliteCognitionRepository(database, new ReadModelStore(database)).cognitionHeadIdentity())
      .toEqual({
        watermark: 0,
        activeHeadCount: 2,
        currentHeadDigest: expectedHeadDigest.digest('hex'),
      });
    expect(database.get(
      `SELECT display_name, folder_id, observed_path_hint, organization_revision
       FROM se_source_organizations WHERE source_id = 'source-1'`,
    )).toEqual({
      display_name: null,
      folder_id: null,
      observed_path_hint: null,
      organization_revision: 1,
    });
    // 0009 backfills exactly one text representation for the FILE revision.
    expect(database.get(
      `SELECT source_revision_id, parser_id, parser_version, input_byte_length,
              input_sha256, output_content_object_id, output_sha256, warnings_json
       FROM se_source_representations`,
    )).toEqual({
      source_revision_id: 'source-revision-1',
      parser_id: 'text',
      parser_version: 1,
      input_byte_length: 16,
      input_sha256: createHash('sha256').update('migration target').digest('hex'),
      output_content_object_id: 'content-1',
      output_sha256: createHash('sha256').update('migration target').digest('hex'),
      warnings_json: '[]',
    });
    // 0010 publishes the native locator contract: 1:1 coordinates per span.
    expect(database.get<{ sql: string }>(
      `SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'se_span_native_locators'`,
    )?.sql).toContain('REFERENCES se_evidence_spans');
    expect(
      database
        .all<{ name: string; notnull: number }>('PRAGMA table_info(se_span_native_locators)')
        .map((column) => ({ name: column.name, notnull: column.notnull })),
    ).toEqual([
      { name: 'evidence_span_id', notnull: 1 },
      { name: 'locator_json', notnull: 1 },
      { name: 'created_at_ms', notnull: 1 },
    ]);
    // 0011 publishes the directory binding contract: bindings, per-entry
    // receipts and owner-local scan operations, plus the DIRECTORY_SYNC kind.
    expect(database.get<{ sql: string }>(
      `SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'se_directory_bindings'`,
    )?.sql).toContain("CHECK (state IN ('ACTIVE', 'SUSPENDED', 'RETIRED'))");
    expect(database.get<{ sql: string }>(
      `SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'se_directory_entries'`,
    )?.sql).toContain('PRIMARY KEY (binding_id, relative_path)');
    expect(database.get<{ sql: string }>(
      `SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'se_directory_scan_operations'`,
    )?.sql).toContain('UNIQUE (binding_id, scan_generation)');
    expect(
      database
        .all<{ name: string }>('PRAGMA table_info(se_directory_scan_operations)')
        .map((column) => column.name),
    ).toEqual([
      'operation_id', 'binding_id', 'scan_generation', 'state', 'claim_token', 'lease_until_ms',
      'attempt_count', 'next_retry_at_ms', 'root_dev', 'root_ino', 'authorization_generation',
      'parser_fingerprint', 'deadline_at_ms', 'count_new', 'count_changed', 'count_moved',
      'count_missing', 'count_unsupported', 'count_gap', 'last_error_code', 'started_at_ms',
      'finished_at_ms', 'created_at_ms', 'updated_at_ms',
    ]);
    // 0013 publishes the human-readable export preview contract: one ACTIVE
    // preview per (user, request), a frozen owner cut digest and the
    // ACTIVE/CONFIRMED/EXPIRED lifecycle bound to an export operation id.
    expect(
      database
        .all<{ name: string; notnull: number }>('PRAGMA table_info(dl_export_previews)')
        .map((column) => ({ name: column.name, notnull: column.notnull })),
    ).toEqual([
      { name: 'preview_id', notnull: 0 },
      { name: 'request_id', notnull: 1 },
      { name: 'user_id', notnull: 1 },
      { name: 'include_evidence', notnull: 1 },
      { name: 'cut_digest', notnull: 1 },
      { name: 'cognition_count', notnull: 1 },
      { name: 'evidence_span_count', notnull: 1 },
      { name: 'estimated_bytes', notnull: 1 },
      { name: 'status', notnull: 1 },
      { name: 'created_at_ms', notnull: 1 },
      { name: 'expires_at_ms', notnull: 1 },
      { name: 'confirmed_at_ms', notnull: 0 },
      { name: 'export_operation_id', notnull: 0 },
    ]);
    expect(database.get<{ sql: string }>(
      `SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'dl_export_previews'`,
    )?.sql).toContain("CHECK (status IN ('ACTIVE', 'CONFIRMED', 'EXPIRED'))");
    expect(database.get(
      `SELECT name FROM sqlite_schema WHERE type = 'index'
       AND name = 'dl_export_previews_maintenance'`,
    )).toEqual({ name: 'dl_export_previews_maintenance' });
    expect(database.all<{ use_kind: string }>(
      `SELECT use_kind FROM dl_data_use_generations ORDER BY use_kind`,
    ).map((row) => row.use_kind)).toEqual([
      'CONTEXT_DELIVERY', 'DIRECTORY_SYNC', 'MODEL_PROCESSING',
      'NEW_CONVERSATION_CAPTURE', 'NEW_FILE_IMPORT',
    ]);
  });

  it('rolls back the entire v2 migration when its final statement fails', () => {
    const v1Directory = temporaryDirectory();
    copyFileSync(
      join(defaultMigrationsDir, '0001_global_baseline.sql'),
      join(v1Directory, '0001_global_baseline.sql'),
    );
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, v1Directory);
    const brokenDirectory = temporaryDirectory();
    copyFileSync(
      join(defaultMigrationsDir, '0001_global_baseline.sql'),
      join(brokenDirectory, '0001_global_baseline.sql'),
    );
    writeFileSync(
      join(brokenDirectory, '0002_source_contract.sql'),
      `${readFileSync(join(defaultMigrationsDir, '0002_source_contract.sql'), 'utf8')}\nSELECT * FROM missing_fault_table;\n`,
    );

    expect(() => runMigrations(database, brokenDirectory)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 1 });
    expect(database.all('SELECT version FROM sl_schema_migrations')).toEqual([{ version: 1 }]);
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'se_source_folders'"))
      .toBeUndefined();
  });

  it('backfills one text representation per FILE revision from receipt facts', () => {
    const v8Directory = temporaryDirectory();
    for (const name of [
      '0001_global_baseline.sql',
      '0002_source_contract.sql',
      '0003_cognition_context_contract.sql',
      '0004_projection_hive_cache_contract.sql',
      '0005_web_discovery_contract.sql',
      '0006_garden_summary_contract.sql',
      '0007_cognition_batch_head_contract.sql',
      '0008_data_use_scope_v2_contract.sql',
    ]) {
      copyFileSync(join(defaultMigrationsDir, name), join(v8Directory, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v8Directory)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const seedFileRevision = (input: {
      sourceId: string;
      revisionId: string;
      contentId: string;
      canonical: string;
      originalSha256: string | null;
      deletedAtMs: number | null;
    }) => {
      const canonicalSha256 = createHash('sha256').update(input.canonical, 'utf8').digest('hex');
      database.run(
        `INSERT INTO se_sources
           (source_id, user_id, source_kind, stable_origin_key, source_generation,
            lifecycle_state, created_at_ms)
         VALUES (?, 'user-1', 'FILE', ?, 1, ?, 1)`,
        input.sourceId,
        Buffer.from(input.sourceId),
        input.deletedAtMs === null ? 'ACTIVE' : 'CONTENT_REMOVED',
      );
      database.run(
        `INSERT INTO se_content_objects
           (content_id, sha256, byte_length, payload, created_at_ms, removed_at_ms)
         VALUES (?, ?, ?, ?, 1, ?)`,
        input.contentId,
        canonicalSha256,
        Buffer.byteLength(input.canonical, 'utf8'),
        input.deletedAtMs === null ? Buffer.from(input.canonical, 'utf8') : null,
        input.deletedAtMs,
      );
      database.run(
        `INSERT INTO se_source_revisions
           (source_revision_id, source_id, revision_seq, revision_kind, completeness,
            content_id, permission_generation_observed, deletion_generation_observed, committed_at_ms)
         VALUES (?, ?, 1, 'FILE_IMPORTED', 'COMPLETE', ?, 0, 0, 10)`,
        input.revisionId,
        input.sourceId,
        input.contentId,
      );
      database.run(
        `INSERT INTO se_evidence
           (evidence_id, source_revision_id, role, fragment_ordinal, created_at_ms)
         VALUES ('evidence-' || ?, ?, 'DOCUMENT', 0, 10)`,
        input.revisionId,
        input.revisionId,
      );
      database.run(
        `INSERT INTO se_evidence_spans
           (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
            quote_sha256, line_start, line_end, created_at_ms)
         VALUES ('span-' || ?, 'evidence-' || ?, 0, ?, ?, 1, 1, 10)`,
        input.revisionId,
        input.revisionId,
        Buffer.byteLength(input.canonical, 'utf8'),
        canonicalSha256,
      );
      database.run(
        `INSERT INTO se_import_receipts (
           import_request_id, user_id, source_id, source_revision_id,
           expected_source_revision_id, evidence_id, primary_evidence_span_id,
           file_origin_id, import_mode, original_sha256, canonical_sha256,
           distillation_operation_id, terminal_result, created_at_ms,
           completed_at_ms, source_deleted_at_ms
         ) VALUES ('import-' || ?, 'user-1', ?, ?, NULL, 'evidence-' || ?, 'span-' || ?,
                   'origin-' || ?, 'IMPORT_ONLY', ?, ?, NULL, NULL, 10, NULL, ?)`,
        input.revisionId,
        input.sourceId,
        input.revisionId,
        input.revisionId,
        input.revisionId,
        input.revisionId,
        input.originalSha256,
        input.deletedAtMs === null ? canonicalSha256 : null,
        input.deletedAtMs,
      );
    };
    // IDENTITY: the original bytes equal the canonical bytes.
    seedFileRevision({
      sourceId: 'source-plain',
      revisionId: 'revision-plain',
      contentId: 'content-plain',
      canonical: 'plain body',
      originalSha256: createHash('sha256').update('plain body', 'utf8').digest('hex'),
      deletedAtMs: null,
    });
    // BOM stripped: the receipt original hash covers the three extra BOM bytes.
    seedFileRevision({
      sourceId: 'source-bom',
      revisionId: 'revision-bom',
      contentId: 'content-bom',
      canonical: 'bom body',
      originalSha256: createHash('sha256')
        .update(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('bom body', 'utf8')]))
        .digest('hex'),
      deletedAtMs: null,
    });
    // Content removed: the receipt hashes were erased by the deletion.
    seedFileRevision({
      sourceId: 'source-gone',
      revisionId: 'revision-gone',
      contentId: 'content-gone',
      canonical: 'gone',
      originalSha256: null,
      deletedAtMs: 20,
    });
    database.run(
      `INSERT INTO se_sources
         (source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
          connector_installation_id, native_session_id, source_generation,
          lifecycle_state, created_at_ms)
       VALUES ('source-chat', 'user-1', 'AGENT_CONVERSATION', ?, 'agent-1',
               'installation-1', 'session-1', 1, 'ACTIVE', 1)`,
      Buffer.from('source-chat'),
    );
    database.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, revision_seq, revision_kind, completeness,
          permission_generation_observed, deletion_generation_observed, committed_at_ms)
       VALUES ('revision-chat', 'source-chat', 1, 'USER_PROMPT_SUBMITTED', 'COMPLETE', 1, 0, 10)`,
    );

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([9, 10, 11, 12, 13, 14]);

    const representations = database.all<{
      source_revision_id: string;
      parser_id: string;
      parser_version: number;
      input_byte_length: number;
      input_sha256: string;
      output_content_object_id: string;
      output_sha256: string;
      warnings_json: string;
      created_at_ms: number;
    }>(`SELECT source_revision_id, parser_id, parser_version, input_byte_length,
               input_sha256, output_content_object_id, output_sha256, warnings_json, created_at_ms
        FROM se_source_representations ORDER BY source_revision_id`);
    expect(representations).toEqual([
      {
        source_revision_id: 'revision-bom',
        parser_id: 'text',
        parser_version: 1,
        input_byte_length: Buffer.byteLength('bom body', 'utf8') + 3,
        input_sha256: createHash('sha256')
          .update(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('bom body', 'utf8')]))
          .digest('hex'),
        output_content_object_id: 'content-bom',
        output_sha256: createHash('sha256').update('bom body', 'utf8').digest('hex'),
        warnings_json: '["UTF8_BOM_STRIPPED"]',
        created_at_ms: 10,
      },
      {
        source_revision_id: 'revision-gone',
        parser_id: 'text',
        parser_version: 1,
        input_byte_length: 4,
        input_sha256: createHash('sha256').update('gone', 'utf8').digest('hex'),
        output_content_object_id: 'content-gone',
        output_sha256: createHash('sha256').update('gone', 'utf8').digest('hex'),
        warnings_json: '[]',
        created_at_ms: 10,
      },
      {
        source_revision_id: 'revision-plain',
        parser_id: 'text',
        parser_version: 1,
        input_byte_length: 10,
        input_sha256: createHash('sha256').update('plain body', 'utf8').digest('hex'),
        output_content_object_id: 'content-plain',
        output_sha256: createHash('sha256').update('plain body', 'utf8').digest('hex'),
        warnings_json: '[]',
        created_at_ms: 10,
      },
    ]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('refuses to backfill a representation for a FILE revision without an import receipt', () => {
    const v8Directory = temporaryDirectory();
    for (const name of [
      '0001_global_baseline.sql',
      '0002_source_contract.sql',
      '0003_cognition_context_contract.sql',
      '0004_projection_hive_cache_contract.sql',
      '0005_web_discovery_contract.sql',
      '0006_garden_summary_contract.sql',
      '0007_cognition_batch_head_contract.sql',
      '0008_data_use_scope_v2_contract.sql',
    ]) {
      copyFileSync(join(defaultMigrationsDir, name), join(v8Directory, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v8Directory)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(
      `INSERT INTO se_sources
         (source_id, user_id, source_kind, stable_origin_key, source_generation,
          lifecycle_state, created_at_ms)
       VALUES ('source-orphan', 'user-1', 'FILE', ?, 1, 'ACTIVE', 1)`,
      Buffer.from('source-orphan'),
    );
    database.run(
      `INSERT INTO se_content_objects
         (content_id, sha256, byte_length, payload, created_at_ms)
       VALUES ('content-orphan', ?, 6, ?, 1)`,
      createHash('sha256').update('orphan', 'utf8').digest('hex'),
      Buffer.from('orphan', 'utf8'),
    );
    database.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, revision_seq, revision_kind, completeness,
          content_id, permission_generation_observed, deletion_generation_observed, committed_at_ms)
       VALUES ('revision-orphan', 'source-orphan', 1, 'FILE_IMPORTED', 'COMPLETE',
               'content-orphan', 0, 0, 10)`,
    );

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 8 });
    expect(database.get(
      `SELECT name FROM sqlite_schema WHERE name = 'se_source_representations'`,
    )).toBeUndefined();
  });

  it.each([
    {
      name: 'duplicate delivery truth',
      expectedRows: 2,
      insert: (database: SqliteDatabase) => {
        seedRun(database, 'run-1', 'turn-1');
        database.run(
          `INSERT INTO ar_context_delivery_results
             (delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms)
           VALUES ('delivery-1', 'run-1', 'INDEX_STALE', NULL, 1, 1),
                  ('delivery-2', 'run-1', 'REJECTED', NULL, 2, 2)`,
        );
      },
    },
    {
      name: 'impossible outcome and pack pairing',
      expectedRows: 1,
      insert: (database: SqliteDatabase) => {
        seedRun(database, 'run-1', 'turn-1');
        database.run(
          `INSERT INTO ar_context_delivery_results
             (delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms)
           VALUES ('delivery-1', 'run-1', 'PREPARED', NULL, 1, 1)`,
        );
      },
    },
  ])('keeps schema v2 when migration finds $name', ({ expectedRows, insert }) => {
    const database = databaseAtVersion2();
    insert(database);

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 2 });
    expect(database.all('SELECT version FROM sl_schema_migrations ORDER BY version')).toEqual([
      { version: 1 },
      { version: 2 },
    ]);
    expect(database.get('SELECT COUNT(*) AS count FROM ar_context_delivery_results'))
      .toEqual({ count: expectedRows });
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'cg_topics'")).toBeUndefined();
  });

  it('rolls back every v3 change when the migration final statement fails', () => {
    const database = databaseAtVersion2();
    seedRun(database, 'timeout-run', 'timeout-turn');
    database.run(
      `INSERT INTO ar_context_delivery_results
         (delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms)
       VALUES ('timeout-delivery', 'timeout-run', 'TIMEOUT', NULL, 1, 1)`,
    );
    const brokenDirectory = temporaryDirectory();
    for (const name of [
      '0001_global_baseline.sql',
      '0002_source_contract.sql',
      '0003_cognition_context_contract.sql',
    ]) {
      copyFileSync(join(defaultMigrationsDir, name), join(brokenDirectory, name));
    }
    writeFileSync(
      join(brokenDirectory, '0003_cognition_context_contract.sql'),
      `${readFileSync(join(defaultMigrationsDir, '0003_cognition_context_contract.sql'), 'utf8')}\nSELECT * FROM missing_fault_table;\n`,
    );

    expect(() => runMigrations(database, brokenDirectory)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 2 });
    expect(database.all('SELECT version FROM sl_schema_migrations ORDER BY version')).toEqual([
      { version: 1 },
      { version: 2 },
    ]);
    expect(database.get(
      `SELECT outcome FROM ar_context_delivery_results WHERE delivery_id = 'timeout-delivery'`,
    )).toEqual({ outcome: 'TIMEOUT' });
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'cg_topics'")).toBeUndefined();
  });

  it('rolls back the v4 derived rebuild and leaves the v3 projection intact on failure', () => {
    const database = databaseAtVersion3();
    database.run(
      `INSERT INTO app_cognition_hive_cells (
         cognition_id, cognitive_revision_id, title, cognition_type,
         axial_q, axial_r, tile_q, tile_r, layout_version, row_updated_at_ms
       ) VALUES ('old-cell', 'old-revision', 'old title', 'WorldClaim', 7, -3, 0, -1, 1, 9)`,
    );
    database.run(
      `INSERT INTO app_projection_work_receipts (
         projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
         status, due_at_ms, created_at_ms
       ) VALUES ('HIVE', 'old-receipt', 'COGNITION', 'old-cell', 1, 'done', 0, 0)`,
    );
    const brokenDirectory = temporaryDirectory();
    for (const name of [
      '0001_global_baseline.sql',
      '0002_source_contract.sql',
      '0003_cognition_context_contract.sql',
      '0004_projection_hive_cache_contract.sql',
    ]) {
      copyFileSync(join(defaultMigrationsDir, name), join(brokenDirectory, name));
    }
    writeFileSync(
      join(brokenDirectory, '0004_projection_hive_cache_contract.sql'),
      `${readFileSync(join(defaultMigrationsDir, '0004_projection_hive_cache_contract.sql'), 'utf8')}\nSELECT * FROM missing_fault_table;\n`,
    );

    expect(() => runMigrations(database, brokenDirectory)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 3 });
    expect(database.all('SELECT version FROM sl_schema_migrations ORDER BY version')).toEqual([
      { version: 1 }, { version: 2 }, { version: 3 },
    ]);
    expect(database.get(
      `SELECT cognition_id, cognitive_revision_id, axial_q, axial_r
       FROM app_cognition_hive_cells WHERE cognition_id = 'old-cell'`,
    )).toEqual({ cognition_id: 'old-cell', cognitive_revision_id: 'old-revision', axial_q: 7, axial_r: -3 });
    expect(database.get(
      `SELECT receipt_id, status FROM app_projection_work_receipts WHERE receipt_id = 'old-receipt'`,
    )).toEqual({ receipt_id: 'old-receipt', status: 'done' });
    expect(database.all<{ name: string }>('PRAGMA table_info(app_cognition_hive_cells)')
      .some((column) => column.name === 'position_seq')).toBe(false);
    expect(database.get(
      `SELECT name FROM sqlite_schema WHERE name = 'dl_owner_generation_watermarks'`,
    )).toBeUndefined();
  });

  it('refuses a Project family before writing global metadata', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    database.exec(`CREATE TABLE uc_projects (project_id TEXT PRIMARY KEY)`);

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrowError(
      expect.objectContaining<Partial<SchemaFamilyError>>({ code: 'TEST_DATA_RESET_REQUIRED' }),
    );
    expect(
      database.get("SELECT name FROM sqlite_schema WHERE name = 'sl_schema_metadata'"),
    ).toBeUndefined();
  });

  it('refuses unknown, gapped, renamed or tampered ledgers', () => {
    const directory = temporaryDirectory();
    const database = databaseAt(join(directory, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);

    database.run(
      'UPDATE sl_schema_migrations SET name = ?, sha256 = ? WHERE version = 1',
      '0001_renamed.sql',
      '0'.repeat(64),
    );
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrowError(
      expect.objectContaining<Partial<SchemaFamilyError>>({ code: 'INCOMPATIBLE_SCHEMA_FAMILY' }),
    );

    const alternate = temporaryDirectory();
    writeFileSync(join(alternate, '0001_global_baseline.sql'), 'SELECT 1;\n');
    expect(() => runMigrations(database, alternate)).toThrowError(
      expect.objectContaining<Partial<SchemaFamilyError>>({ code: 'INCOMPATIBLE_SCHEMA_FAMILY' }),
    );
  });
});
