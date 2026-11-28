import { afterEach, describe, expect, it } from 'vitest';
import { createCognitionModelResolver } from '../../composition/cognition-model-resolver.js';
import type { CognitionModelPort } from '../../modules/cognition/cognition-model-port.js';
import {
  basename,
  canonicalModelDestinationJson,
  copyFileSync,
  createGlobalSchemaTestHarness,
  createHash,
  DUE_CONNECTOR_INBOX_SQL,
  defaultMigrationsDir,
  freezeModelDestination,
  GARDEN_SUMMARY_SQL,
  GLOBAL_SCHEMA_FAMILY,
  GLOBAL_SCHEMA_PAYLOAD_KIND,
  HIVE_VIEWPORT_EDGES_SQL,
  join,
  READ_MODEL_CLAIM_DUE_SQL,
  READ_MODEL_FIRST_UNFINISHED_SQL,
  readFileSync,
  runMigrations,
} from '../../test-support/global-schema-test-support.js';
import { SqliteModelProfileRepository } from './model-profile-repository.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, databaseAtVersion4, seedRun, temporaryDirectory } = harness;
afterEach(harness.cleanup);

const GLOBAL_MIGRATION_NAMES = [
  'global_baseline',
  'source_contract',
  'cognition_context_contract',
  'projection_hive_cache_contract',
  'web_discovery_contract',
  'garden_summary_contract',
  'cognition_batch_head_contract',
  'data_use_scope_v2_contract',
  'source_representation_contract',
  'native_locator_contract',
  'directory_binding_contract',
  'conversation_history_contract',
  'human_readable_export_contract',
  'role_aware_model_profile_contract',
  'remote_model_data_use_contract',
  'embedding_vector_generation',
  'hybrid_retrieval_trace',
  'conversation_episode_contract',
  'cognition_consolidation_operation',
  'semantic_relation_multi_head_merge',
  'cognition_quality_moc',
  'cognition_model_receipt_binding',
  'retrieval_eligibility_snapshot',
  'remote_reranker',
  'context_exact_evidence_packaging',
  'evidence_answer_qualification',
  'conversation_history_discovery',
  'p2_connector_continuity',
  'portable_archive_operations',
  'installation_lifecycle_binding',
  'portable_restore',
  'model_profile_and_diagnostics_contract',
  'durable_conversation_acceptance_order',
  'p3_run_context_history',
  'p3_run_feedback',
  'p3_run_user_controls',
  'p4_feedback_context_facts',
  'p4_context_evolution',
  'p4_context_remote_evaluation',
  'p4_cognition_evolution',
  'p4_model_route_activation',
  'p4_nudge_target',
  'p5_judgment_standard',
  'p5_evidence_proposal_and_gap',
  'p5_decision_support',
  'p5_judgment_feedback',
  'p5_judgment_review',
  'p5_external_search_admission',
  'p5_external_evidence_operation',
  'p5_decision_delivery_policy',
  'p5_relevance_model_settlement',
  'llm_protocols',
  'p6_problem_action_execution',
  'p6_capability_training',
  'p6_capability_validation',
  'p6_native_capability_requests',
  'p6_adaptive_cognition',
  'p6_autonomous_operation',
  'p6_learning_methods',
  'p6_capability_lineage_lookup',
  'p6_generated_task_workflows',
  'problem_episode_association',
  'context_decision_index_locality',
  'conversation_capture_generation',
  'external_search_cut_redaction',
  'hook_conversation_cut',
  'capability_applicability_guard',
  'portable_archive_current',
  'run_history_indexes',
  'conversation_capture_integrity_index',
  'source_library_cardinality',
  'native_message_identity',
  'unfinished_projection_watermark',
  'cognition_active_head_covering_index',
  'directory_smb_object_witness',
] as const;

function databaseAtVersion31() {
  const migrationDirectory = temporaryDirectory();
  for (const [index, suffix] of GLOBAL_MIGRATION_NAMES.slice(0, 31).entries()) {
    const version = index + 1;
    const name = `${String(version).padStart(4, '0')}_${suffix}.sql`;
    copyFileSync(join(defaultMigrationsDir, name), join(migrationDirectory, name));
  }
  const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, migrationDirectory)).toHaveLength(31);
  return database;
}

function insertLlmProfile(
  database: ReturnType<typeof databaseAt>,
  input: { profileId: string; state: 'candidate' | 'verified' | 'active' | 'retired'; generation: number; capabilityFingerprint: string | null },
): void {
  const endpointUrl = 'https://models.example.com/v1/chat/completions';
  const destination = canonicalModelDestinationJson(freezeModelDestination(endpointUrl)!);
  database.run(
    `INSERT INTO uc_cognition_model_profiles (
       profile_id, model_role, adapter_kind, endpoint_url, model_id,
       destination_json, credential_ref, credential_fingerprint, limits_json,
       capability_fingerprint, state, generation, created_at_ms, updated_at_ms
     ) VALUES (?, 'LLM', 'OPENAI_COMPATIBLE', ?, 'model', ?, NULL, NULL, ?, ?, ?, ?, 1, 1)`,
    input.profileId,
    endpointUrl,
    destination,
    JSON.stringify({ kind: 'LLM', inputBudgetTokens: 4096, outputBudgetTokens: 1024, timeoutMs: 30_000 }),
    input.capabilityFingerprint,
    input.state,
    input.generation,
  );
}

describe('sapilume-global-v1 current schema', () => {
  it('creates one Project-free family and checksum ledger from a fresh database', () => {
    expect(
      createHash('sha256')
        .update(readFileSync(join(defaultMigrationsDir, '0001_global_baseline.sql')))
        .digest('hex'),
    ).toBe('825990b1e9af949f7d830655296af66a949b85b96d1563572fd6f5cc856a35a9');
    expect(basename(defaultMigrationsDir)).toBe('global-migrations');
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41,
      42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([]);
    expect(database.get('SELECT * FROM sl_schema_metadata')).toMatchObject({
      metadata_id: 1,
      schema_family: GLOBAL_SCHEMA_FAMILY,
      payload_kind: GLOBAL_SCHEMA_PAYLOAD_KIND,
      schema_version: 75,
    });

    const ledger = database.all<{
      version: number;
      name: string;
      sha256: string;
    }>('SELECT version, name, sha256 FROM sl_schema_migrations ORDER BY version');
    expect(ledger).toEqual(
      GLOBAL_MIGRATION_NAMES.map((suffix, index) => {
        const version = index + 1;
        const name = `${String(version).padStart(4, '0')}_${suffix}.sql`;
        return {
          version,
          name,
          sha256: createHash('sha256')
            .update(readFileSync(join(defaultMigrationsDir, name)))
            .digest('hex'),
        };
      }),
    );
    expect(
      database.all<{ name: string }>(
        `SELECT name FROM pragma_table_info('se_connector_turns')
       WHERE name IN ('native_cursor', 'continuity_gap_code', 'continuity_gap_after_cursor')
       ORDER BY name`,
      ),
    ).toEqual([{ name: 'continuity_gap_after_cursor' }, { name: 'continuity_gap_code' }, { name: 'native_cursor' }]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(database.get(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'app_projection_changes'`)).toBeUndefined();
    expect(
      database.get(
        `SELECT name FROM sqlite_schema WHERE type = 'index'
       AND name = 'app_projection_work_space_due'`,
      ),
    ).toEqual({ name: 'app_projection_work_space_due' });
    expect(
      database.get(
        `SELECT name FROM sqlite_schema WHERE type = 'index'
       AND name = 'app_projection_work_scheduled'`,
      ),
    ).toEqual({ name: 'app_projection_work_scheduled' });
    expect(
      database.all(
        `SELECT name FROM sqlite_schema WHERE type = 'index'
       AND name IN ('app_projection_work_due', 'app_projection_work_incomplete_owner')`,
      ),
    ).toEqual([]);
    expect(database.get(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'app_source_metadata_fts'`)).toEqual({
      name: 'app_source_metadata_fts',
    });
    expect(database.get(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'app_workshop_fts'`)).toEqual({
      name: 'app_workshop_fts',
    });
    expect(
      database.get(
        `SELECT name FROM sqlite_schema WHERE type = 'index'
       AND name = 'cg_explicit_commands_active_target'`,
      ),
    ).toEqual({ name: 'cg_explicit_commands_active_target' });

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
      database.all<{ name: string; notnull: number }>('PRAGMA table_info(cg_coverage_segments)').find((column) => column.name === 'overlap_revision_refs_json'),
    ).toMatchObject({ notnull: 0 });
    expect(
      database.get<{ sql: string }>(
        `SELECT sql FROM sqlite_schema WHERE type = 'table'
       AND name = 'ar_context_delivery_results'`,
      )?.sql,
    ).toContain("'TIMEOUT'");

    const projectionClaimPlan = () =>
      database
        .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${READ_MODEL_CLAIM_DUE_SQL}`, 1, 1, 1, 1, 'claim-token', 1_001, 1, 100, 100, 100, 100)
        .map((row) => row.detail)
        .join('\n');
    const projectionClaimPlanIsBounded = () => {
      const plan = projectionClaimPlan();
      return (plan.match(/app_projection_work_space_due/g)?.length ?? 0) >= 4 && !/SCAN app_projection_work_receipts/u.test(plan);
    };
    expect(projectionClaimPlanIsBounded()).toBe(true);

    const gardenSummaryPlan = database
      .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${GARDEN_SUMMARY_SQL}`)
      .map((row) => row.detail)
      .join('\n');
    expect(gardenSummaryPlan).toContain('SEARCH garden USING INTEGER PRIMARY KEY (rowid=?)');
    expect(gardenSummaryPlan).toContain('SEARCH sources USING INDEX sqlite_autoindex_app_projection_watermarks_1 (projection_kind=?)');
    database.exec('SAVEPOINT projection_claim_index_mutation');
    database.exec('DROP INDEX app_projection_work_space_due');
    expect(() => projectionClaimPlan()).toThrow(/no such index/u);
    database.exec('ROLLBACK TO projection_claim_index_mutation');
    database.exec('RELEASE projection_claim_index_mutation');
    expect(projectionClaimPlanIsBounded()).toBe(true);

    const projectionWatermarkPlan = () =>
      database
        .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${READ_MODEL_FIRST_UNFINISHED_SQL}`, 'SOURCES', 0)
        .map((row) => row.detail)
        .join('\n');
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
        index: 'ct_context_decisions_pack_cognition',
        sql: `SELECT pack_id FROM ct_context_decisions WHERE pack_id = ? AND cognition_id = ?`,
        parameters: ['pack-1', 'cognition-1'],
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
        index: 'ar_context_exposure_run_attempt_idx',
        sql: `SELECT exposure_id FROM ar_context_delivery_results WHERE run_id = ? ORDER BY attempt_no`,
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
        parameters: [100, 100, 50],
      },
    ];
    const plans = new Map<string, string>();
    for (const { index, sql, parameters = sql.includes('?') ? ['fixture'] : [] } of indexedPlans) {
      const plan = database
        .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...parameters)
        .map((row) => row.detail)
        .join('\n');
      plans.set(index, plan);
      expect(plan, sql).toContain(index);
      expect(plan, sql).not.toContain('USE TEMP B-TREE');
    }
    for (const index of ['app_cognition_workshop_rows_created', 'app_cognition_workshop_rows_state_created', 'se_connector_inbox_claim_order']) {
      const fixture = indexedPlans.find((candidate) => candidate.index === index)!;
      database.exec('SAVEPOINT query_index_mutation');
      database.exec(`DROP INDEX ${index}`);
      if (index === 'se_connector_inbox_claim_order') {
        expect(() => database.all(`EXPLAIN QUERY PLAN ${fixture.sql}`, ...(fixture.parameters ?? []))).toThrow(/no such index/u);
      } else {
        const mutated = database
          .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${fixture.sql}`, ...(fixture.parameters ?? []))
          .map((row) => row.detail)
          .join('\n');
        expect(mutated).not.toContain(index);
        expect(mutated).not.toBe(plans.get(index));
      }
      database.exec('ROLLBACK TO query_index_mutation');
      database.exec('RELEASE query_index_mutation');
    }

    const hiveEdgePlan = database
      .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${HIVE_VIEWPORT_EDGES_SQL}`, '["cognition-1"]', 2_400, 2_400, 2_400)
      .map((row) => row.detail)
      .join('\n');
    expect(hiveEdgePlan).toContain('app_cognition_hive_edges_from');
    expect(hiveEdgePlan).toContain('app_cognition_hive_edges_to');
    expect(hiveEdgePlan).not.toMatch(/SCAN app_cognition_hive_edges/);
    // The only temp sort merges two direction-indexed branches after each is
    // capped at 2,400 rows; it cannot grow with the full relation corpus.
    expect(hiveEdgePlan).toContain('USE TEMP B-TREE FOR ORDER BY');
  });

  it('moves receipt-less verified and active profiles to a new candidate generation (0032)', async () => {
    const database = databaseAtVersion31();
    insertLlmProfile(database, { profileId: 'candidate-null', state: 'candidate', generation: 1, capabilityFingerprint: null });
    insertLlmProfile(database, { profileId: 'verified-null', state: 'verified', generation: 2, capabilityFingerprint: null });
    insertLlmProfile(database, { profileId: 'active-null', state: 'active', generation: 3, capabilityFingerprint: null });
    insertLlmProfile(database, { profileId: 'retired-null', state: 'retired', generation: 4, capabilityFingerprint: null });

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69,
      70, 71, 72, 73, 74, 75,
    ]);
    expect(
      database.all(
        `SELECT profile_id, state, generation, capability_fingerprint
         FROM uc_cognition_model_profiles ORDER BY profile_id`,
      ),
    ).toEqual([
      { profile_id: 'active-null', state: 'candidate', generation: 4, capability_fingerprint: null },
      { profile_id: 'candidate-null', state: 'retired', generation: 2, capability_fingerprint: null },
      { profile_id: 'retired-null', state: 'retired', generation: 4, capability_fingerprint: null },
      { profile_id: 'verified-null', state: 'candidate', generation: 3, capability_fingerprint: null },
    ]);

    let adapterRequested = false;
    const resolver = createCognitionModelResolver({
      profiles: () => new SqliteModelProfileRepository(database).listProfiles(),
      readCredential: async () => null,
      adapterFor: () => {
        adapterRequested = true;
        return {} as CognitionModelPort;
      },
    });
    await expect(resolver(null)).resolves.toBeNull();
    expect(adapterRequested).toBe(false);
  });

  it('preserves an active profile that already has a capability receipt (0032)', async () => {
    const database = databaseAtVersion31();
    const capabilityFingerprint = `sha256:${'c'.repeat(64)}`;
    insertLlmProfile(database, { profileId: 'active-capable', state: 'active', generation: 5, capabilityFingerprint });

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69,
      70, 71, 72, 73, 74, 75,
    ]);
    const repository = new SqliteModelProfileRepository(database);
    expect(repository.listProfiles()[0]).toMatchObject({
      profileId: 'active-capable',
      state: 'active',
      generation: 5,
      capabilityFingerprint,
    });
    const adapter = {} as CognitionModelPort;
    const resolver = createCognitionModelResolver({
      profiles: () => repository.listProfiles(),
      readCredential: async () => null,
      adapterFor: () => adapter,
    });
    await expect(resolver(null)).resolves.toMatchObject({
      adapter,
      profileId: 'active-capable',
      profileGeneration: 5,
      capabilityFingerprint,
    });
  });

  it('stores bounded, internally consistent Context Exposures per Run', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);
    seedRun(database, 'run-1', 'turn-1');
    seedRun(database, 'run-2', 'turn-2');
    seedRun(database, 'run-3', 'turn-3');

    database.run(
      `INSERT INTO ar_context_delivery_results
         (exposure_id, run_id, request_id, attempt_no, request_kind, base_exposure_id,
          request_fingerprint, status, outcome, detail_code, context_pack_identity, duration_ms,
          context_permission_generation, deletion_generation_observed, agent_session_generation,
          handoff, created_at_ms, settled_at_ms)
       VALUES ('exposure-1', 'run-1', 'request-1', 1, 'INITIAL', NULL,
               'fingerprint-1', 'SETTLED', 'INDEX_STALE', 'INDEX_STALE', NULL, 1,
               1, 0, 1, 'NOT_ATTEMPTED', 1, 1)`,
    );
    database.run(
      `INSERT INTO ar_context_delivery_results
         (exposure_id, run_id, request_id, attempt_no, request_kind, base_exposure_id,
          request_fingerprint, status, outcome, detail_code, context_pack_identity, duration_ms,
          context_permission_generation, deletion_generation_observed, agent_session_generation,
          handoff, created_at_ms, settled_at_ms)
       VALUES ('exposure-2', 'run-1', 'request-2', 2, 'EXPLICIT_REFRESH', 'exposure-1',
               'fingerprint-2', 'SETTLED', 'TIMEOUT', 'CONTEXT_DEADLINE_EXCEEDED', NULL, 1500,
               1, 0, 1, 'NOT_ATTEMPTED', 2, 2)`,
    );
    expect(() =>
      database.run(
        `INSERT INTO ar_context_delivery_results
         (exposure_id, run_id, request_id, attempt_no, request_kind, base_exposure_id,
          request_fingerprint, status, outcome, context_pack_identity, duration_ms,
          context_permission_generation, deletion_generation_observed, agent_session_generation,
          handoff, created_at_ms, settled_at_ms)
       VALUES ('exposure-duplicate', 'run-1', 'request-duplicate', 2, 'EXPLICIT_REFRESH', 'exposure-1',
               'duplicate', 'SETTLED', 'REJECTED', NULL, 1, 1, 0, 1, 'NOT_ATTEMPTED', 2, 2)`,
      ),
    ).toThrow(/UNIQUE/);
    expect(() =>
      database.run(
        `INSERT INTO ar_context_delivery_results
         (exposure_id, run_id, request_id, attempt_no, request_kind, base_exposure_id,
          request_fingerprint, status, outcome, context_pack_identity, duration_ms,
          context_permission_generation, deletion_generation_observed, agent_session_generation,
          handoff, created_at_ms, settled_at_ms)
       VALUES ('exposure-missing-pack', 'run-2', 'request-missing-pack', 1, 'INITIAL', NULL,
               'missing-pack', 'SETTLED', 'PREPARED', NULL, 1, 1, 0, 1, 'UNCONFIRMED', 1, 1)`,
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      database.run(
        `INSERT INTO ar_context_delivery_results
         (exposure_id, run_id, request_id, attempt_no, request_kind, base_exposure_id,
          request_fingerprint, status, outcome, context_pack_identity, duration_ms,
          context_permission_generation, deletion_generation_observed, agent_session_generation,
          handoff, created_at_ms, settled_at_ms)
       VALUES ('exposure-impossible-pack', 'run-3', 'request-impossible-pack', 1, 'INITIAL', NULL,
               'impossible-pack', 'SETTLED', 'UNAVAILABLE', 'pack-1', 1, 1, 0, 1, 'NOT_ATTEMPTED', 1, 1)`,
      ),
    ).toThrow(/CHECK/);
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

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44,
      45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(
      database.all(
        `SELECT command_id, target_cognition_id, final_result, final_detail_code,
              finalized_at_ms IS NOT NULL AS finalized
       FROM cg_explicit_commands ORDER BY command_id`,
      ),
    ).toEqual([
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
    expect(
      database.get(
        `SELECT state, due_at_ms, waiting_deadline_ms, last_error_code, failure_code,
              claim_token, claimed_at_ms, lease_until_ms,
              finished_at_ms IS NOT NULL AS finished, terminal_at_ms IS NOT NULL AS terminal
       FROM cg_operations WHERE operation_id = 'operation-b'`,
      ),
    ).toEqual({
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
    expect(
      database.get(
        `SELECT state, final_result, detail_code
       FROM app_cognition_workshop_rows WHERE operation_id = 'operation-b'`,
      ),
    ).toEqual({
      state: 'conflict',
      final_result: 'CONFLICT_RETRY_REQUIRED',
      detail_code: 'COGNITION_TARGET_BUSY',
    });
    expect(
      database.get(
        `SELECT text FROM app_workshop_fts
       WHERE operation_id = 'operation-b' AND artifact_kind = 'OPERATION'`,
      ),
    ).toEqual({
      text: 'conflict CONFLICT_RETRY_REQUIRED COGNITION_TARGET_BUSY COGNITION_TARGET_BUSY',
    });
    expect(() =>
      database.run(
        `INSERT INTO cg_explicit_commands (
         command_id, operation_id, channel, command_kind, command_text,
         caller_idempotency_key, target_hint_json, target_cognition_id, created_at_ms
       ) VALUES (
         'command-c', 'operation-c', 'BROWSER', 'CORRECT', 'third', 'key-c',
         '{"kind":"COGNITION_ID","cognitionId":"cognition-1"}', 'cognition-1', 11
       )`,
      ),
    ).toThrow(/UNIQUE/);
  });

  it('migrates REMOTE destinations and limits retained LLM backups after 0041', async () => {
    const migrationDirectory = temporaryDirectory();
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
      copyFileSync(join(defaultMigrationsDir, name), join(migrationDirectory, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, migrationDirectory)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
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
      ['profile-ip-hex', 'https://0x7f000001/v1/chat', null],
      ['profile-ip-octal', 'https://0177.0.0.1/v1/chat', null],
      ['profile-ip-decimal', 'https://2130706433/v1/chat', null],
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
       ),
       (
         'operation-3', 'trigger-1', 'retry_pending', 'sha256:migration-remote-legacy',
         '{"generation":1,"matchedPermissionIds":["grant-remote"],"providerId":"profile-remote",' ||
         '"profileGeneration":3,"processingLocation":"REMOTE",' ||
         '"destinationFingerprint":"sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",' ||
         '"capabilityFingerprint":"sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}',
         4, 5, NULL
       )`,
    );
    database.run(
      `INSERT INTO cg_explicit_commands (
         command_id, operation_id, channel, command_kind, command_text,
         caller_idempotency_key, created_at_ms
       ) VALUES
         ('command-2', 'operation-2', 'BROWSER', 'REMEMBER', 'remember this', 'migration-2', 2),
         ('command-3', 'operation-3', 'BROWSER', 'REMEMBER', 'remember remote', 'migration-3', 4)`,
    );
    database.run(
      `INSERT INTO cg_model_calls (
         model_call_id, operation_id, round_no, http_attempts, repair_used,
         latency_ms, status, error_code, created_at_ms
       ) VALUES ('model-call-1', 'operation-1', 1, 1, 0, 10, 'SUCCEEDED', NULL, 1)`,
    );
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51,
      52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    const expectedRetainedProfileIds = [
      'profile-remote',
      'profile-ipv6',
      'profile-idn',
      'profile-empty-port',
      ...destinationCorpus.filter(([, endpointUrl]) => freezeModelDestination(endpointUrl) !== null).map(([profileId]) => profileId),
    ].sort();
    const retainedBackupIds = new Set(['profile-backslash', 'profile-remote']);
    expect(
      database.all(
        `SELECT profile_id, model_role, state, generation,
              json_extract(limits_json, '$.timeoutMs') AS timeout_ms,
              capability_fingerprint
       FROM uc_cognition_model_profiles ORDER BY profile_id`,
      ),
    ).toEqual(
      expectedRetainedProfileIds.map((profileId) => ({
        profile_id: profileId,
        model_role: 'LLM',
        state: retainedBackupIds.has(profileId) ? 'candidate' : 'retired',
        generation: profileId === 'profile-remote' ? 4 : retainedBackupIds.has(profileId) ? 1 : 2,
        timeout_ms: 45_000,
        capability_fingerprint: null,
      })),
    );
    expect(database.get(`SELECT key FROM app_configuration_values WHERE key = 'cognition.model.timeout_ms'`)).toBeUndefined();
    // Forms accepted only by the canonical WHATWG owner are restored inside
    // the immutable 0014 transaction; malformed/LOCAL rows are deleted. Every
    // deleted row with a credential leaves a PENDING cleanup operation.
    const cleanups = database.all<{
      cleanup_id: string;
      service: string;
      account: string;
      owner_kind: string;
      owner_id: string;
      status: string;
      attempt_count: number;
    }>(`SELECT cleanup_id, service, account, owner_kind, owner_id, status, attempt_count
       FROM uc_credential_cleanup_operations ORDER BY account`);
    expect(new Set(cleanups.map(({ cleanup_id }) => cleanup_id)).size).toBe(cleanups.length);
    expect(cleanups.map(({ cleanup_id: _cleanupId, ...row }) => row)).toEqual([
      {
        service: 'com.sapilume.cognition-model.llm',
        account: 'cred-ep',
        owner_kind: 'MODEL_PROFILE',
        owner_id: 'profile-empty-port',
        status: 'PENDING',
        attempt_count: 0,
      },
      {
        service: 'com.sapilume.cognition-model.llm',
        account: 'cred-idn',
        owner_kind: 'MODEL_PROFILE',
        owner_id: 'profile-idn',
        status: 'PENDING',
        attempt_count: 0,
      },
      {
        service: 'com.sapilume.cognition-model.llm',
        account: 'cred-local',
        owner_kind: 'MODEL_PROFILE',
        owner_id: 'profile-local',
        status: 'PENDING',
        attempt_count: 0,
      },
      {
        service: 'com.sapilume.cognition-model.llm',
        account: 'cred-userinfo',
        owner_kind: 'MODEL_PROFILE',
        owner_id: 'profile-userinfo',
        status: 'PENDING',
        attempt_count: 0,
      },
    ]);
    expect(database.get(`SELECT destination_json FROM uc_cognition_model_profiles WHERE profile_id = 'profile-remote'`)).toEqual({
      destination_json:
        '{"scheme":"https","host":"models.example.com","port":8443,' +
        '"basePath":"/v1/chat/completions","tls":"required","proxy":"none",' +
        '"redirect":"deny","transport":"https-fetch/1"}',
    });
    const migratedDestinations = database.all<{
      profile_id: string;
      endpoint_url: string;
      destination_json: string;
    }>(`SELECT profile_id, endpoint_url, destination_json FROM uc_cognition_model_profiles ORDER BY profile_id`);
    expect(migratedDestinations.map(({ profile_id }) => profile_id)).toEqual(expectedRetainedProfileIds);
    for (const row of migratedDestinations) {
      const frozen = freezeModelDestination(row.endpoint_url);
      expect(frozen, row.endpoint_url).not.toBeNull();
      expect(row.destination_json, row.endpoint_url).toBe(canonicalModelDestinationJson(frozen!));
    }
    let adapterRequested = false;
    const resolver = createCognitionModelResolver({
      profiles: () => new SqliteModelProfileRepository(database).listProfiles(),
      readCredential: async () => null,
      adapterFor: () => {
        adapterRequested = true;
        return {} as CognitionModelPort;
      },
    });
    await expect(resolver(null)).resolves.toBeNull();
    expect(adapterRequested).toBe(false);
    expect(
      database.get<{ sql: string }>(
        `SELECT sql FROM sqlite_schema WHERE type = 'index'
       AND name = 'uc_cognition_model_profiles_single_active'`,
      )?.sql,
    ).toContain('model_role');
    expect(
      database.get<{ sql: string }>(
        `SELECT sql FROM sqlite_schema WHERE type = 'table'
       AND name = 'uc_cognition_model_profiles'`,
      )?.sql,
    ).not.toContain('processing_location');
    expect(
      database.all(
        `SELECT permission_id, state,
              json_extract(scope_json, '$.modelRole.mode') AS model_role_mode,
              json_extract(scope_json, '$.modelPurpose.mode') AS model_purpose_mode,
              json_extract(scope_json, '$.destinationFingerprint.mode') AS destination_mode
       FROM dl_data_use_grants ORDER BY permission_id`,
      ),
    ).toEqual([
      {
        permission_id: 'grant-remote',
        state: 'revoked',
        model_role_mode: 'ANY',
        model_purpose_mode: 'ANY',
        destination_mode: 'ANY',
      },
    ]);
    const localSnapshot =
      '{"generation":1,"matchedPermissionIds":["grant-local"],"providerId":"profile-local",' + '"profileGeneration":1,"processingLocation":"LOCAL"}';
    expect(
      database.get(
        `SELECT state, permission_snapshot_json, failure_code
       FROM cg_operations WHERE operation_id = 'operation-1'`,
      ),
    ).toEqual({
      state: 'completed',
      permission_snapshot_json: localSnapshot,
      failure_code: null,
    });
    expect(
      database.get(
        `SELECT state, permission_snapshot_json, failure_code, claim_token, terminal_at_ms
       FROM cg_operations WHERE operation_id = 'operation-2'`,
      ),
    ).toEqual({
      state: 'failed',
      permission_snapshot_json: localSnapshot,
      failure_code: 'MODEL_PROFILE_SNAPSHOT_STALE_MIGRATION',
      claim_token: null,
      terminal_at_ms: 3,
    });
    expect(
      database.get(
        `SELECT final_result, final_detail_code, finalized_at_ms
       FROM cg_explicit_commands WHERE command_id = 'command-2'`,
      ),
    ).toEqual({
      final_result: 'FAILED',
      final_detail_code: 'MODEL_PROFILE_SNAPSHOT_STALE_MIGRATION',
      finalized_at_ms: 3,
    });
    expect(
      database.get(
        `SELECT state, failure_code, terminal_at_ms
       FROM cg_operations WHERE operation_id = 'operation-3'`,
      ),
    ).toEqual({
      state: 'failed',
      failure_code: 'MODEL_PERMISSION_SNAPSHOT_STALE_MIGRATION',
      terminal_at_ms: 5,
    });
    expect(
      database.get(
        `SELECT final_result, final_detail_code, finalized_at_ms
       FROM cg_explicit_commands WHERE command_id = 'command-3'`,
      ),
    ).toEqual({
      final_result: 'FAILED',
      final_detail_code: 'MODEL_PERMISSION_SNAPSHOT_STALE_MIGRATION',
      finalized_at_ms: 5,
    });
    expect(database.get(`SELECT historical_model_role, call_kind FROM cg_model_calls WHERE model_call_id = 'model-call-1'`)).toEqual({
      historical_model_role: 'INTERPRETATION',
      call_kind: 'INTERPRETATION',
    });
  });

  it('upgrades populated EV references from 0041 to the fifth target without orphaning rows', () => {
    const migrationDirectory = temporaryDirectory();
    for (const [index, suffix] of GLOBAL_MIGRATION_NAMES.slice(0, 41).entries()) {
      const name = `${String(index + 1).padStart(4, '0')}_${suffix}.sql`;
      copyFileSync(join(defaultMigrationsDir, name), join(migrationDirectory, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, migrationDirectory)).toHaveLength(41);
    database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
    database.run("INSERT INTO ev_programme (user_id, programme_id, created_at_ms, updated_at_ms) VALUES ('user-1', 'programme-1', 1, 1)");
    database.run(
      `INSERT INTO ev_candidates (candidate_id, programme_id, target, bundle_json, payload_digest,
        training_evaluation_id, prediction_json, rationale_code, binding_json, producer_version, created_at_ms, proposal_expires_at_ms)
       VALUES ('candidate-1', 'programme-1', 'CONTEXT_SELECTION_V1', '{}', 'digest', 'evaluation-1', '{}', 'test', '{}', 'test', 1, 100)`,
    );
    database.run(
      `INSERT INTO ev_evaluations (evaluation_id, programme_id, mode, intent, target, candidate_id, state,
        metric_version, valid_until_ms, restore_epoch, activation_precondition_json, execution_binding_json,
        input_validity_json, created_at_ms, updated_at_ms)
       VALUES ('evaluation-1', 'programme-1', 'OFFLINE', 'NEW_CANDIDATE', 'CONTEXT_SELECTION_V1', 'candidate-1',
        'PASS', 'test', 100, 0, '{}', '{}', '{}', 1, 1)`,
    );
    database.run(
      `INSERT INTO ev_evaluation_units
         (evaluation_id, ordinal, unit_id, group_id, split, refs_json)
       VALUES ('evaluation-1', 0, 'unit-1', 'group-1', 'VERIFICATION', '{}')`,
    );
    database.run(
      `INSERT INTO ev_work
         (work_id, evaluation_id, kind, state, next_due_at_ms, created_at_ms)
       VALUES ('work-1', 'evaluation-1', 'EVALUATION', 'COMPLETED', 1, 1)`,
    );
    database.run(
      `INSERT INTO ev_observations
         (observation_id, evaluation_id, candidate_id, kind, state, started_at_ms, ends_at_ms)
       VALUES ('observation-1', 'evaluation-1', 'candidate-1', 'ACTIVE', 'INCONCLUSIVE', 1, 2)`,
    );
    database.run(
      `INSERT INTO ev_nudge_presentations
         (presentation_id, programme_id, candidate_id, prompt_revision, mode, command_id, presented_at_ms)
       VALUES ('presentation-1', 'programme-1', 'candidate-1', 1, 'NORMAL', 'command-1', 1)`,
    );
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(database.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE sql LIKE '%_v41%' AND type IN ('table', 'index', 'trigger')")).toEqual([]);
    expect(database.get("SELECT evaluation_id FROM ev_evaluation_units WHERE unit_id = 'unit-1'")).toEqual({ evaluation_id: 'evaluation-1' });
    expect(database.get("SELECT evaluation_id FROM ev_work WHERE work_id = 'work-1'")).toEqual({ evaluation_id: 'evaluation-1' });
    expect(database.get("SELECT candidate_id FROM ev_observations WHERE observation_id = 'observation-1'")).toEqual({ candidate_id: 'candidate-1' });
    expect(database.get("SELECT candidate_id, policy_evaluation_id FROM ev_nudge_presentations WHERE presentation_id = 'presentation-1'")).toEqual({
      candidate_id: 'candidate-1',
      policy_evaluation_id: null,
    });
  });
});
