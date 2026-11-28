import { afterEach, describe, expect, it } from 'vitest';
import {
  copyFileSync,
  createGlobalSchemaTestHarness,
  createHash,
  defaultMigrationsDir,
  join,
  ReadModelStore,
  runMigrations,
  SqliteCognitionRepository,
} from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

function seededV1Database() {
  const v1Directory = temporaryDirectory();
  copyFileSync(join(defaultMigrationsDir, '0001_global_baseline.sql'), join(v1Directory, '0001_global_baseline.sql'));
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
  const relationAuthoritySql = `SELECT relation_id, from_revision_id, to_revision_id, relation_type,
  admission_decision_id, created_by_operation_id, explanation, lifecycle_state, created_at_ms
  FROM cg_relations ORDER BY relation_id`;
  const preservedAuthority = {
    heads: database.all(
      `SELECT cognition_id, current_revision_id, lifecycle_state
     FROM cg_cognitions ORDER BY cognition_id`,
    ),
    relations: database.all(relationAuthoritySql),
    permissionGeneration: database.get(
      `SELECT current_generation FROM dl_data_use_generations
     WHERE use_kind = 'CONTEXT_DELIVERY'`,
    ),
    deletionGeneration: database.get(
      `SELECT generation FROM dl_deletion_generations
     WHERE target_type = 'USER' AND target_key = 'user-1'`,
    ),
  };

  return { database, preservedAuthority, relationAuthoritySql };
}

describe('sapilume-global-v1 upgrade path', () => {
  it('upgrades an existing v1 database atomically without changing the published v1 migration', () => {
    const { database, preservedAuthority, relationAuthoritySql } = seededV1Database();
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41,
      42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    expect(database.get(`SELECT terminal_seq FROM cg_operations WHERE operation_id = 'operation-1'`)).toEqual({ terminal_seq: 1 });
    database.run(
      `INSERT INTO cg_operations (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms)
       VALUES ('operation-after-upgrade', 'trigger-1', 'completed', 'synthetic', 2, 2, 1)`,
    );
    expect(database.get(`SELECT terminal_seq FROM cg_operations WHERE operation_id = 'operation-after-upgrade'`)).toEqual({ terminal_seq: 2 });
    database.run(`DELETE FROM cg_operations WHERE operation_id = 'operation-after-upgrade'`);
    database.run(
      `INSERT INTO cg_operations (operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms)
       VALUES ('operation-after-delete', 'trigger-1', 'received', 'synthetic', 3, 3)`,
    );
    database.run(`UPDATE cg_operations SET state = 'failed', terminal_at_ms = 1 WHERE operation_id = 'operation-after-delete'`);
    expect(database.get(`SELECT terminal_seq FROM cg_operations WHERE operation_id = 'operation-after-delete'`)).toEqual({ terminal_seq: 3 });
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
      { version: 15 },
      { version: 16 },
      { version: 17 },
      { version: 18 },
      { version: 19 },
      { version: 20 },
      { version: 21 },
      { version: 22 },
      { version: 23 },
      { version: 24 },
      { version: 25 },
      { version: 26 },
      { version: 27 },
      { version: 28 },
      { version: 29 },
      { version: 30 },
      { version: 31 },
      { version: 32 },
      { version: 33 },
      { version: 34 },
      { version: 35 },
      { version: 36 },
      { version: 37 },
      { version: 38 },
      { version: 39 },
      { version: 40 },
      { version: 41 },
      { version: 42 },
      { version: 43 },
      { version: 44 },
      { version: 45 },
      { version: 46 },
      { version: 47 },
      { version: 48 },
      { version: 49 },
      { version: 50 },
      { version: 51 },
      { version: 52 },
      { version: 53 },
      { version: 54 },
      { version: 55 },
      { version: 56 },
      { version: 57 },
      { version: 58 },
      { version: 59 },
      { version: 60 },
      { version: 61 },
      { version: 62 },
      { version: 63 },
      { version: 64 },
      { version: 65 },
      { version: 66 },
      { version: 67 },
      { version: 68 },
      { version: 69 },
      { version: 70 },
      { version: 71 },
      { version: 72 },
      { version: 73 },
      { version: 74 },
      { version: 75 },
    ]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'se_source_folders'")).toEqual({
      name: 'se_source_folders',
    });
    expect(
      database.get(
        `SELECT status, next_utf8_byte_offset, next_chunk_ordinal
       FROM se_exact_quote_index_work WHERE evidence_id = 'evidence-1'`,
      ),
    ).toEqual({ status: 'pending', next_utf8_byte_offset: 0, next_chunk_ordinal: 0 });
    expect(database.get('SELECT COUNT(*) AS count FROM se_exact_quote_documents')).toEqual({ count: 1 });
    expect(database.get('SELECT COUNT(*) AS count FROM se_exact_quote_index')).toEqual({ count: 0 });
    expect(database.get('SELECT watermark, active_head_count FROM cg_owner_state')).toEqual({
      watermark: 0,
      active_head_count: 2,
    });
    expect(
      database.all(
        `SELECT name FROM sqlite_schema
       WHERE type = 'trigger' AND name LIKE 'cg_cognitions_head_state_%'`,
      ),
    ).toEqual([]);
    expect(
      database.get(
        `SELECT name FROM sqlite_schema
       WHERE type = 'index' AND name = 'cg_revisions_created_operation'`,
      ),
    ).toEqual({ name: 'cg_revisions_created_operation' });
    expect(
      database.all(
        `SELECT cognition_id, current_statement_utf8_bytes
       FROM cg_cognitions ORDER BY cognition_id`,
      ),
    ).toEqual([
      { cognition_id: 'cognition-1', current_statement_utf8_bytes: 19 },
      { cognition_id: 'cognition-2', current_statement_utf8_bytes: 16 },
    ]);
    expect(database.get('SELECT context_watermark FROM cg_owner_state')).toEqual({
      context_watermark: 0,
    });
    expect(database.get('SELECT COUNT(*) AS count FROM cg_relation_candidates')).toEqual({ count: 0 });
    expect(
      database.get(
        `SELECT historical_relation_kind, historical_relation_revision_id,
              historical_relation_confidence, historical_relation_explanation,
              relation_judgments_json
       FROM cg_interpretations WHERE interpretation_id = 'interpretation-1'`,
      ),
    ).toEqual({
      historical_relation_kind: 'NARROWS',
      historical_relation_revision_id: 'cognition-revision-2',
      historical_relation_confidence: null,
      historical_relation_explanation: null,
      relation_judgments_json: '[]',
    });
    expect(database.get('SELECT COUNT(*) AS count FROM cg_topics')).toEqual({ count: 0 });
    expect(database.get('SELECT COUNT(*) AS count FROM cg_collections')).toEqual({ count: 0 });
    expect(database.get('SELECT COUNT(*) AS count FROM cg_delivery_exceptions')).toEqual({ count: 0 });
    expect(
      database.get(
        `SELECT COUNT(*) AS count FROM ar_run_coordination_records
       WHERE run_id = 'legacy-timeout-run'`,
      ),
    ).toEqual({ count: 0 });
    expect(
      database.all(
        `SELECT projection_kind, owner_kind, owner_object_id, owner_watermark, status
       FROM app_projection_work_receipts
       ORDER BY projection_kind, owner_watermark`,
      ),
    ).toEqual([
      {
        projection_kind: 'GARDEN',
        owner_kind: 'OPERATION',
        owner_object_id: 'operation-1',
        owner_watermark: 1,
        status: 'pending',
      },
      {
        projection_kind: 'GARDEN',
        owner_kind: 'COGNITION',
        owner_object_id: 'cognition-1',
        owner_watermark: 2,
        status: 'pending',
      },
      {
        projection_kind: 'GARDEN',
        owner_kind: 'COGNITION',
        owner_object_id: 'cognition-2',
        owner_watermark: 3,
        status: 'pending',
      },
      {
        projection_kind: 'HIVE',
        owner_kind: 'COGNITION',
        owner_object_id: 'cognition-1',
        owner_watermark: 1,
        status: 'pending',
      },
      {
        projection_kind: 'HIVE',
        owner_kind: 'COGNITION',
        owner_object_id: 'cognition-2',
        owner_watermark: 2,
        status: 'pending',
      },
      {
        projection_kind: 'HIVE',
        owner_kind: 'RELATION',
        owner_object_id: 'relation-1',
        owner_watermark: 3,
        status: 'pending',
      },
      {
        projection_kind: 'SOURCES',
        owner_kind: 'SOURCE',
        owner_object_id: 'source-1',
        owner_watermark: 1,
        status: 'pending',
      },
      {
        projection_kind: 'WORKSHOP',
        owner_kind: 'OPERATION',
        owner_object_id: 'operation-1',
        owner_watermark: 1,
        status: 'pending',
      },
    ]);
    expect(
      database.all(
        `SELECT projection_kind, owner_watermark, latest_written_owner_watermark,
              pending_count, processing_count, failed_count, backlog_count, readiness
       FROM app_projection_watermarks ORDER BY projection_kind`,
      ),
    ).toEqual([
      {
        projection_kind: 'GARDEN',
        owner_watermark: 0,
        latest_written_owner_watermark: 3,
        pending_count: 3,
        processing_count: 0,
        failed_count: 0,
        backlog_count: 3,
        readiness: 'UPDATING',
      },
      {
        projection_kind: 'HIVE',
        owner_watermark: 0,
        latest_written_owner_watermark: 3,
        pending_count: 3,
        processing_count: 0,
        failed_count: 0,
        backlog_count: 3,
        readiness: 'UPDATING',
      },
      {
        projection_kind: 'SOURCES',
        owner_watermark: 0,
        latest_written_owner_watermark: 1,
        pending_count: 1,
        processing_count: 0,
        failed_count: 0,
        backlog_count: 1,
        readiness: 'UPDATING',
      },
      {
        projection_kind: 'WORKSHOP',
        owner_watermark: 0,
        latest_written_owner_watermark: 1,
        pending_count: 1,
        processing_count: 0,
        failed_count: 0,
        backlog_count: 1,
        readiness: 'UPDATING',
      },
    ]);
    expect(database.get(`SELECT layout_version, next_position_seq FROM app_cognition_hive_layout_meta`)).toEqual({
      layout_version: 2,
      next_position_seq: 0,
    });
    expect(
      database.get(
        `SELECT permission_generation, deletion_generation
       FROM dl_owner_generation_watermarks WHERE metadata_id = 1`,
      ),
    ).toEqual({ permission_generation: 4, deletion_generation: 7 });
    expect(
      database.get<{ sql: string }>(
        `SELECT sql FROM sqlite_schema WHERE type = 'table'
       AND name = 'ar_context_delivery_results'`,
      )?.sql,
    ).toContain("'TIMEOUT'");
    expect({
      heads: database.all(
        `SELECT cognition_id, current_revision_id, lifecycle_state
         FROM cg_cognitions ORDER BY cognition_id`,
      ),
      relations: database.all(relationAuthoritySql),
      permissionGeneration: database.get(
        `SELECT current_generation FROM dl_data_use_generations
         WHERE use_kind = 'CONTEXT_DELIVERY'`,
      ),
      deletionGeneration: database.get(
        `SELECT generation FROM dl_deletion_generations
         WHERE target_type = 'USER' AND target_key = 'user-1'`,
      ),
    }).toEqual(preservedAuthority);
    // The v1 grant row survives with every later dimension explicitly ANY.
    expect(database.all('SELECT * FROM dl_data_use_grants ORDER BY permission_id')).toEqual([
      {
        permission_id: 'permission-1',
        use_kind: 'CONTEXT_DELIVERY',
        user_id: 'user-1',
        scope_json:
          '{"agent":{"mode":"EXACT","value":"agent-1"},"source":{"mode":"ANY"},' +
          '"operation":{"mode":"ANY"},"processingLocation":{"mode":"ANY"},' +
          '"provider":{"mode":"ANY"},"profileGeneration":{"mode":"ANY"},"binding":{"mode":"ANY"},' +
          '"modelRole":{"mode":"ANY"},"modelPurpose":{"mode":"ANY"},' +
          '"destinationFingerprint":{"mode":"ANY"}}',
        state: 'granted',
        generation: 4,
        retention_policy: 'SESSION',
        created_at_ms: 1,
        updated_at_ms: 1,
      },
    ]);
    const expectedHeadDigest = createHash('sha256');
    for (const value of ['cognition-1', 'cognition-revision-1', 'cognition-2', 'cognition-revision-2']) {
      const bytes = Buffer.from(value, 'utf8');
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(bytes.byteLength);
      expectedHeadDigest.update(length).update(bytes);
    }
    expect(new SqliteCognitionRepository(database, new ReadModelStore(database)).cognitionHeadIdentity()).toEqual({
      watermark: 0,
      activeHeadCount: 2,
      currentHeadDigest: expectedHeadDigest.digest('hex'),
    });
    expect(
      database.get(
        `SELECT display_name, folder_id, observed_path_hint, organization_revision
       FROM se_source_organizations WHERE source_id = 'source-1'`,
      ),
    ).toEqual({
      display_name: null,
      folder_id: null,
      observed_path_hint: null,
      organization_revision: 1,
    });
    // 0009 backfills exactly one text representation for the FILE revision.
    expect(
      database.get(
        `SELECT source_revision_id, parser_id, parser_version, input_byte_length,
              input_sha256, output_content_object_id, output_sha256, warnings_json
       FROM se_source_representations`,
      ),
    ).toEqual({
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
    expect(database.get<{ sql: string }>(`SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'se_span_native_locators'`)?.sql).toContain(
      'REFERENCES se_evidence_spans',
    );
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
    expect(database.get<{ sql: string }>(`SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'se_directory_bindings'`)?.sql).toContain(
      "CHECK (state IN ('ACTIVE', 'SUSPENDED', 'RETIRED'))",
    );
    expect(database.get<{ sql: string }>(`SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'se_directory_entries'`)?.sql).toContain(
      'PRIMARY KEY (binding_id, relative_path)',
    );
    expect(database.get<{ sql: string }>(`SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'se_directory_scan_operations'`)?.sql).toContain(
      'UNIQUE (binding_id, scan_generation)',
    );
    expect(database.all<{ name: string }>('PRAGMA table_info(se_directory_scan_operations)').map((column) => column.name)).toEqual([
      'operation_id',
      'binding_id',
      'scan_generation',
      'state',
      'claim_token',
      'lease_until_ms',
      'attempt_count',
      'next_retry_at_ms',
      'root_dev',
      'root_ino',
      'authorization_generation',
      'parser_fingerprint',
      'deadline_at_ms',
      'count_new',
      'count_changed',
      'count_moved',
      'count_missing',
      'count_unsupported',
      'count_gap',
      'last_error_code',
      'started_at_ms',
      'finished_at_ms',
      'created_at_ms',
      'updated_at_ms',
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
    expect(database.get<{ sql: string }>(`SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'dl_export_previews'`)?.sql).toContain(
      "CHECK (status IN ('ACTIVE', 'CONFIRMED', 'EXPIRED'))",
    );
    expect(
      database.get(
        `SELECT name FROM sqlite_schema WHERE type = 'index'
       AND name = 'dl_export_previews_maintenance'`,
      ),
    ).toEqual({ name: 'dl_export_previews_maintenance' });
    expect(database.all<{ use_kind: string }>(`SELECT use_kind FROM dl_data_use_generations ORDER BY use_kind`).map((row) => row.use_kind)).toEqual([
      'CAPABILITY_EXECUTION',
      'CONTEXT_DELIVERY',
      'CONVERSATION_HISTORY_READ',
      'DIRECTORY_SYNC',
      'EVOLUTION_ANALYSIS',
      'EXTERNAL_PUBLIC_FETCH',
      'EXTERNAL_SEARCH_QUERY',
      'MODEL_PROCESSING',
      'NEW_CONVERSATION_CAPTURE',
      'NEW_FILE_IMPORT',
      'USER_COMMAND_CAPTURE',
    ]);
  });
});
