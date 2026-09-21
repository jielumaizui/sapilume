import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function migrationDirectoryThrough(version: number) {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= version)
    .sort()) {
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  }
  return directory;
}

function databaseAtVersion43() {
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, migrationDirectoryThrough(43))).toHaveLength(43);
  for (const [suffix, kind] of [
    ['interpretation', 'INTERPRETATION'],
    ['consolidation', 'CONSOLIDATION'],
  ] as const) {
    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, observed_deletion_generation, processor_version,
         priority, created_at_ms
       ) VALUES (?, 'EXPLICIT_COMMAND', 0, 'p5-migration-fixture', 1, 1)`,
      `trigger-${suffix}`,
    );
    database.run(
      `INSERT INTO cg_operations (
         operation_id, operation_kind, trigger_id, state, input_digest,
         created_at_ms, updated_at_ms, terminal_at_ms
       ) VALUES (?, ?, ?, 'completed', ?, 1, 1, 1)`,
      `operation-${suffix}`,
      kind,
      `trigger-${suffix}`,
      `input-${suffix}`,
    );
    database.run(
      `INSERT INTO cg_model_calls (
         model_call_id, operation_id, round_no, http_attempts, repair_used,
         latency_ms, status, error_code, call_kind, created_at_ms
       ) VALUES (?, ?, 1, 1, 0, 1, 'SUCCEEDED', NULL, ?, 1)`,
      `call-${suffix}`,
      `operation-${suffix}`,
      kind,
    );
  }
  return database;
}

describe('migration 0044 P5 evidence proposal and EvidenceGap contract', () => {
  it('backfills exact purposes and fails closed on invalid purpose, structured output and future gap states', () => {
    const database = databaseAtVersion43();

    expect(runMigrations(database, migrationDirectoryThrough(44))).toEqual([44]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 44 });
    expect(database.all('SELECT operation_kind, model_purpose FROM cg_operations ORDER BY operation_kind')).toEqual([
      { operation_kind: 'CONSOLIDATION', model_purpose: 'COGNITION_CONSOLIDATION' },
      { operation_kind: 'INTERPRETATION', model_purpose: 'COGNITION_INTERPRETATION' },
    ]);
    expect(database.all('SELECT call_kind, model_purpose FROM cg_model_calls ORDER BY call_kind')).toEqual([
      { call_kind: 'CONSOLIDATION', model_purpose: 'COGNITION_CONSOLIDATION' },
      { call_kind: 'INTERPRETATION', model_purpose: 'COGNITION_INTERPRETATION' },
    ]);

    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, observed_deletion_generation, processor_version,
         priority, created_at_ms
       ) VALUES ('trigger-extraction', 'EXPLICIT_COMMAND', 0, 'p5-migration-fixture', 1, 2)`,
    );
    expect(() =>
      database.run(
        `INSERT INTO cg_operations (
           operation_id, operation_kind, model_purpose, trigger_id, state,
           input_digest, created_at_ms, updated_at_ms, terminal_at_ms
         ) VALUES ('invalid-consolidation-purpose', 'CONSOLIDATION',
           'JUDGMENT_STANDARD_EXTRACTION', 'trigger-extraction', 'completed', 'invalid', 2, 2, 2)`,
      ),
    ).toThrow('operation model purpose is invalid');
    database.run(
      `INSERT INTO cg_operations (
         operation_id, operation_kind, model_purpose, trigger_id, state,
         input_digest, created_at_ms, updated_at_ms, terminal_at_ms
       ) VALUES ('operation-extraction', 'INTERPRETATION',
         'JUDGMENT_STANDARD_EXTRACTION', 'trigger-extraction', 'completed', 'valid', 2, 2, 2)`,
    );
    expect(() =>
      database.run(
        `INSERT INTO cg_model_calls (
           model_call_id, operation_id, round_no, http_attempts, repair_used,
           latency_ms, status, error_code, call_kind, model_purpose, created_at_ms
         ) VALUES ('call-purpose-mismatch', 'operation-extraction', 1, 1, 0, 1,
           'SUCCEEDED', NULL, 'INTERPRETATION', 'COGNITION_INTERPRETATION', 2)`,
      ),
    ).toThrow('model call operation binding is invalid');
    database.run(
      `INSERT INTO cg_model_calls (
         model_call_id, operation_id, round_no, http_attempts, repair_used,
         latency_ms, status, error_code, call_kind, model_purpose, created_at_ms
       ) VALUES ('call-extraction', 'operation-extraction', 1, 1, 0, 1,
         'SUCCEEDED', NULL, 'INTERPRETATION', 'JUDGMENT_STANDARD_EXTRACTION', 2)`,
    );
    expect(() =>
      database.run(
        `INSERT INTO cg_interpretations (
           interpretation_id, operation_id, model_call_id, round_no, statement,
           proposed_type, applicability_json, allowed_influence_json, temporal_validity,
           uncertainty, assertion_status, rationale_summary, target_span_refs_json,
           source_revision_refs_json, relation_judgments_json,
           judgment_standard_payload_json,
           judgment_standard_applicability_evidence_span_refs_json, created_at_ms
         ) VALUES ('invalid-standard-shape', 'operation-extraction', 'call-extraction', 1,
           'rule', 'UserDecision', ?, '["RETRIEVAL"]', 'STANDING', 0.1,
           'AUTO_DERIVED', NULL, '["span-1"]', '[]', '[]', '{}', '[]', 2)`,
        JSON.stringify({ summary: 'scope', activities: [], objects: [], toolsTechnologies: [], environments: [], audiences: [] }),
      ),
    ).toThrow('JudgmentStandard interpretation shape is invalid');

    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(
      `INSERT INTO se_sources (
         source_id, user_id, source_kind, stable_origin_key, source_generation,
         lifecycle_state, created_at_ms
       ) VALUES ('source-1', 'user-1', 'USER_COMMAND', ?, 1, 'ACTIVE', 2)`,
      Buffer.from('source-1'),
    );
    database.run(
      `INSERT INTO se_source_revisions (
         source_revision_id, source_id, revision_seq, revision_kind, completeness,
         permission_generation_observed, deletion_generation_observed, committed_at_ms
       ) VALUES ('source-revision-1', 'source-1', 1, 'USER_COMMAND_RECORDED',
         'COMPLETE', 1, 0, 2)`,
    );
    database.run(
      `INSERT INTO se_evidence (
         evidence_id, source_revision_id, role, fragment_ordinal, created_at_ms
       ) VALUES ('evidence-1', 'source-revision-1', 'USER', 0, 2)`,
    );
    database.run(
      `INSERT INTO se_evidence_spans (
         evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
         quote_sha256, created_at_ms
       ) VALUES ('span-1', 'evidence-1', 0, 4, ?, 2)`,
      'e'.repeat(64),
    );
    database.run(
      `INSERT INTO se_user_command_receipts (
         command_id, typed_kind, source_id, source_revision_id, evidence_span_id,
         command_fingerprint, created_at_ms
       ) VALUES ('standard-command-1', 'JUDGMENT_STANDARD_COMMAND_V1',
         'source-1', 'source-revision-1', 'span-1', ?, 2)`,
      'f'.repeat(64),
    );
    database.run(
      `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
       VALUES ('standard-1', NULL, 'ACTIVE', 2)`,
    );
    database.run(
      `INSERT INTO cg_revisions (
         cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
         applicability_json, allowed_influence_json, temporal_validity, uncertainty,
         assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
       ) VALUES ('standard-revision-1', 'standard-1', 1, 'rule', 'UserDecision', ?,
         '["RETRIEVAL"]', 'STANDING', 0.1, 'USER_CONFIRMED',
         'operation-extraction', 'ACTIVE', 2)`,
      JSON.stringify({ summary: 'scope', activities: [], objects: [], toolsTechnologies: [], environments: [], audiences: [] }),
    );
    database.run(`UPDATE cg_cognitions SET current_revision_id = 'standard-revision-1' WHERE cognition_id = 'standard-1'`);
    database.run(
      `INSERT INTO cg_judgment_standard_payloads (
         cognitive_revision_id, semantic_form, command_id, payload_version,
         payload_json, canonical_digest, norm_source_revision_id,
         norm_evidence_span_id, material_applicability_covered, created_at_ms
       ) VALUES ('standard-revision-1', 'JUDGMENT_STANDARD_V1',
         'standard-command-1', 1, '{}', ?, 'source-revision-1', 'span-1', 1, 2)`,
      '1'.repeat(64),
    );
    expect(() =>
      database.run(
        `INSERT INTO cg_evidence_gaps (
           gap_id, gap_identity, target_kind, judgment_revision_id,
           requirement_ordinal, requirement_json, applicability_json, state,
           source_cut_digest, causal_root_ref, generation, created_at_ms, updated_at_ms
         ) VALUES ('future-gap', ?, 'REVIEW_FINDING_ITEM', 'standard-revision-1',
           0, '{}', '{}', 'OPEN', ?, 'root', 1, 2, 2)`,
        'a'.repeat(64),
        'b'.repeat(64),
      ),
    ).toThrow();
    database.run(
      `INSERT INTO cg_evidence_gaps (
         gap_id, gap_identity, target_kind, judgment_revision_id,
         requirement_ordinal, requirement_json, applicability_json, state,
         source_cut_digest, causal_root_ref, generation, created_at_ms, updated_at_ms
       ) VALUES ('gap-1', ?, 'STANDARD_REQUIREMENT', 'standard-revision-1',
         0, '{}', '{}', 'OPEN', ?, 'root', 1, 2, 2)`,
      'c'.repeat(64),
      'd'.repeat(64),
    );
    expect(() => database.run(`UPDATE cg_evidence_gaps SET state = 'CLOSED_UNRESOLVED' WHERE gap_id = 'gap-1'`)).toThrow();
    expect(() =>
      database.run(
        `UPDATE cg_evidence_gaps
         SET state = 'PARTIALLY_ADDRESSED', generation = generation + 1
         WHERE gap_id = 'gap-1'`,
      ),
    ).toThrow();
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rolls all P5-02 schema changes back when schema publication fails', () => {
    const database = databaseAtVersion43();
    const operations = database.all('SELECT * FROM cg_operations ORDER BY operation_id');
    const calls = database.all('SELECT * FROM cg_model_calls ORDER BY model_call_id');
    database.exec(`CREATE TEMP TRIGGER reject_schema_44 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 44 BEGIN SELECT RAISE(ABORT, 'synthetic schema 44 failure'); END`);

    expect(() => runMigrations(database, migrationDirectoryThrough(44))).toThrow('synthetic schema 44 failure');
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 43 });
    expect(database.all('SELECT * FROM cg_operations ORDER BY operation_id')).toEqual(operations);
    expect(database.all('SELECT * FROM cg_model_calls ORDER BY model_call_id')).toEqual(calls);
    expect(database.get(`SELECT name FROM sqlite_schema WHERE name = 'cg_evidence_gaps'`)).toBeUndefined();
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
