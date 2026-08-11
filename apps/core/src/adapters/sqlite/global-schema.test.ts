import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { SqliteCognitionRepository } from './cognition-repository.js';
import { openDatabase, type SqliteDatabase } from './database.js';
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

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([1, 2, 3]);
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([]);
    expect(database.get('SELECT * FROM sl_schema_metadata')).toMatchObject({
      metadata_id: 1,
      schema_family: GLOBAL_SCHEMA_FAMILY,
      payload_kind: GLOBAL_SCHEMA_PAYLOAD_KIND,
      schema_version: 3,
    });

    const ledger = database.all<{
      version: number;
      name: string;
      sha256: string;
    }>('SELECT version, name, sha256 FROM sl_schema_migrations ORDER BY version');
    expect(ledger).toEqual([1, 2, 3].map((version) => {
      const name = `000${version}_${version === 1 ? 'global_baseline' : version === 2 ? 'source_contract' : 'cognition_context_contract'}.sql`;
      return {
        version,
        name,
        sha256: createHash('sha256').update(readFileSync(join(defaultMigrationsDir, name))).digest('hex'),
      };
    }));
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);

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

    const projectionClaimPlan = database.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN
       SELECT projection_kind, receipt_id
       FROM app_projection_work_receipts
       WHERE status = 'pending' AND due_at_ms <= ?
       ORDER BY due_at_ms, owner_watermark, receipt_id
       LIMIT ?`,
      1,
      100,
    ).map((row) => row.detail).join('\n');
    expect(projectionClaimPlan).toContain('app_projection_work_due');
    expect(projectionClaimPlan).not.toContain('USE TEMP B-TREE');
    expect(projectionClaimPlan).not.toMatch(/SCAN app_projection_work_receipts/);

    const indexedPlans = [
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
    ];
    for (const { index, sql } of indexedPlans) {
      const parameters = sql.includes('?') ? ['fixture'] : [];
      const plan = database.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...parameters)
        .map((row) => row.detail)
        .join('\n');
      expect(plan, sql).toContain(index);
      expect(plan, sql).not.toContain('USE TEMP B-TREE');
    }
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
      grants: database.all('SELECT * FROM dl_data_use_grants ORDER BY permission_id'),
      permissionGeneration: database.get(
        `SELECT current_generation FROM dl_data_use_generations
         WHERE use_kind = 'CONTEXT_DELIVERY'`,
      ),
      deletionGeneration: database.get(
        `SELECT generation FROM dl_deletion_generations
         WHERE target_type = 'USER' AND target_key = 'user-1'`,
      ),
    };

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([2, 3]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 3 });
    expect(database.all('SELECT version FROM sl_schema_migrations ORDER BY version')).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
    ]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'se_source_folders'"))
      .toEqual({ name: 'se_source_folders' });
    expect(database.get(
      `SELECT status, next_utf8_byte_offset, next_chunk_ordinal
       FROM se_exact_quote_index_work WHERE evidence_id = 'evidence-1'`,
    )).toEqual({ status: 'pending', next_utf8_byte_offset: 0, next_chunk_ordinal: 0 });
    expect(database.get('SELECT COUNT(*) AS count FROM se_exact_quote_documents'))
      .toEqual({ count: 0 });
    expect(database.get('SELECT watermark, active_head_count FROM cg_owner_state')).toEqual({
      watermark: 0,
      active_head_count: 2,
    });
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
      grants: database.all('SELECT * FROM dl_data_use_grants ORDER BY permission_id'),
      permissionGeneration: database.get(
        `SELECT current_generation FROM dl_data_use_generations
         WHERE use_kind = 'CONTEXT_DELIVERY'`,
      ),
      deletionGeneration: database.get(
        `SELECT generation FROM dl_deletion_generations
         WHERE target_type = 'USER' AND target_key = 'user-1'`,
      ),
    }).toEqual(preservedAuthority);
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
