import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteContextRepository } from './context-repository.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('migration 0025 Context exact EvidenceSpan packaging', () => {
  it('keeps historical packs explicit and opens one normalized exact-ref receipt', () => {
    const capturedAtMs = Date.now() - 1_000;
    const v23Directory = temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir).filter((entry) => entry.endsWith('.sql') && entry.slice(0, 4) <= '0023')) {
      copyFileSync(join(defaultMigrationsDir, name), join(v23Directory, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v23Directory)).toHaveLength(23);
    database.exec(`
      INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1);
      INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1);
      INSERT INTO cg_triggers (
        trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
      ) VALUES ('trigger-1', 'EXPLICIT_COMMAND', 0, 'test', 1, 1);
      INSERT INTO cg_operations (
        operation_id, trigger_id, state, input_digest, due_at_ms,
        created_at_ms, updated_at_ms, terminal_at_ms
      ) VALUES ('operation-1', 'trigger-1', 'completed', 'test', 1, 1, 1, 1);
      INSERT INTO cg_cognitions (
        cognition_id, current_revision_id, lifecycle_state, created_at_ms
      ) VALUES ('cognition-1', NULL, 'ACTIVE', 1);
      INSERT INTO cg_revisions (
        cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
        applicability_json, allowed_influence_json, temporal_validity, uncertainty,
        assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
      ) VALUES (
        'revision-1', 'cognition-1', 1, 'Historical item', 'UserDirective',
        '{"summary":"global"}', '["RETRIEVAL"]', 'STANDING', 0,
        'USER_CONFIRMED', 'operation-1', 'ACTIVE', 1
      );
      UPDATE cg_cognitions SET current_revision_id = 'revision-1' WHERE cognition_id = 'cognition-1';
      INSERT INTO ct_context_packs (
        pack_id, pack_identity, request_identity, run_id, agent_registration_id,
        connector_installation_id, agent_session_generation, native_session_id,
        native_turn_id, context_permission_generation, deletion_generation_observed,
        cognition_watermark, renderer_version, rendered_content, truncated,
        evaluated_at_ms, created_at_ms
      ) VALUES (
        'pack-old', 'identity-old', 'request-old', 'run-old', 'agent-1',
        'installation-1', 1, 'session-1', 'turn-1', 0, 0, 0, 'v1', '', 0, ${capturedAtMs}, ${capturedAtMs}
      );
      INSERT INTO ct_context_pack_items (
        pack_id, ordinal, cognition_id, cognitive_revision_id, cognition_type,
        statement, applicability_summary, allowed_influence_json, temporal_summary,
        uncertainty, conflict_notice, provenance_health, inclusion_codes_json
      ) VALUES (
        'pack-old', 0, 'cognition-1', 'revision-1', 'UserDirective', 'Historical item',
        'global', '["RETRIEVAL"]', '{"kind":"STANDING"}', 0, NULL, 'HEALTHY',
        '["INCLUDED_APPLICABILITY_MATCH"]'
      );
      INSERT INTO ct_context_retrieval_traces (
        pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
        eligibility_digest, deletion_generation, eligible_count, rejection_counts_json,
        lexical_candidate_count, lexical_state, vector_candidate_count, vector_state,
        relation_candidate_count, relation_state
      ) VALUES (
        'pack-old', 1, 0, 0, '${'a'.repeat(64)}', 0, 1,
        '{"DELIVERY_DENIED":0,"INFLUENCE_NOT_RETRIEVAL":0,"NOT_YET_EFFECTIVE":0,"TEMPORALLY_EXPIRED":0}',
        1, 'USED', 1, 'USED', 0, 'NOT_USED_NO_MATCHES'
      );
    `);
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61,
      62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    expect(database.all('SELECT * FROM ct_context_pack_evidence_spans')).toEqual([]);
    expect(database.get(`SELECT evidence_state FROM ct_context_pack_items WHERE pack_id = 'pack-old'`)).toEqual({
      evidence_state: 'UNAVAILABLE_HISTORICAL',
    });
    expect(database.get(`SELECT evidence_answer_state FROM ct_context_packs WHERE pack_id = 'pack-old'`)).toEqual({
      evidence_answer_state: 'UNAVAILABLE_HISTORICAL',
    });
    expect(new SqliteContextRepository(database).readExplanation('pack-old')).toMatchObject({
      evidenceAnswer: { kind: 'UNAVAILABLE_HISTORICAL' },
      retrievalTrace: { vectorState: 'USED', vectorReceipt: null },
    });
    expect(
      database.get<{ sql: string }>(
        `SELECT sql FROM sqlite_schema WHERE type = 'table'
       AND name = 'ct_context_pack_evidence_spans'`,
      )?.sql,
    ).not.toContain('quote TEXT');
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
