import { createHash } from 'node:crypto';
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

function databaseAtVersion42() {
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, migrationDirectoryThrough(42))).toHaveLength(42);
  const body = Buffer.from('Keep this historical command');
  const digest = createHash('sha256').update(body).digest('hex');
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(
    `INSERT INTO se_sources (
       source_id, user_id, source_kind, stable_origin_key, source_generation,
       lifecycle_state, created_at_ms
     ) VALUES ('source-1', 'user-1', 'USER_COMMAND', ?, 1, 'ACTIVE', 1)`,
    Buffer.from('source-1'),
  );
  database.run(`INSERT INTO se_content_objects VALUES ('content-1', ?, ?, ?, 1, NULL)`, digest, body.length, body);
  database.run(
    `INSERT INTO se_source_revisions (
       source_revision_id, source_id, revision_seq, revision_kind, completeness,
       content_id, permission_generation_observed, deletion_generation_observed,
       occurred_at_ms, captured_at_ms, committed_at_ms
     ) VALUES ('source-revision-1', 'source-1', 1, 'USER_COMMAND_RECORDED', 'COMPLETE',
       'content-1', 1, 0, 1, 1, 1)`,
  );
  database.run(
    `INSERT INTO se_evidence (
       evidence_id, source_revision_id, role, fragment_ordinal, agent_registration_id, created_at_ms
     ) VALUES ('evidence-1', 'source-revision-1', 'USER', 0, NULL, 1)`,
  );
  database.run(`INSERT INTO se_evidence_spans VALUES ('span-1', 'evidence-1', 0, ?, ?, 1, 1, 1)`, body.length, digest);
  database.run(
    `INSERT INTO se_user_command_receipts (
       command_id, typed_kind, source_id, source_revision_id, evidence_span_id,
       command_fingerprint, created_at_ms
     ) VALUES ('old-command', 'COGNITION_CORRECTION_V1', 'source-1',
       'source-revision-1', 'span-1', ?, 1)`,
    digest,
  );
  database.run(
    `INSERT INTO cg_triggers (
       trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
     ) VALUES ('old-trigger', 'EXPLICIT_COMMAND', 0, 'old-user-decision', 1, 1)`,
  );
  database.run(
    `INSERT INTO cg_operations (
       operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms
     ) VALUES ('old-operation', 'old-trigger', 'completed', 'old-user-decision', 1, 1, 1)`,
  );
  database.run(
    `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
     VALUES ('old-user-decision', NULL, 'ACTIVE', 1)`,
  );
  database.run(
    `INSERT INTO cg_revisions (
       cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
       applicability_json, allowed_influence_json, temporal_validity, uncertainty,
       assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
     ) VALUES (
       'old-user-decision-revision', 'old-user-decision', 1, 'A historical ordinary decision', 'UserDecision',
       '{"summary":"historical","activities":[],"objects":[],"toolsTechnologies":[],"environments":[],"audiences":[]}',
       '["RETRIEVAL"]', 'STANDING', 0, 'USER_CONFIRMED', 'old-operation', 'ACTIVE', 1
     )`,
  );
  database.run(`UPDATE cg_cognitions SET current_revision_id = 'old-user-decision-revision' WHERE cognition_id = 'old-user-decision'`);
  return database;
}

describe('migration 0043 P5 JudgmentStandard contract', () => {
  it('adds only the two typed companions and widens the canonical user-command receipt', () => {
    const database = databaseAtVersion42();

    expect(runMigrations(database, migrationDirectoryThrough(43))).toEqual([43]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 43 });
    expect(database.get(`SELECT typed_kind FROM se_user_command_receipts WHERE command_id = 'old-command'`)).toEqual({
      typed_kind: 'COGNITION_CORRECTION_V1',
    });
    database.run(
      `INSERT INTO se_user_command_receipts (
         command_id, feedback_id, typed_kind, source_id, source_revision_id,
         evidence_span_id, command_fingerprint, created_at_ms
       ) VALUES ('standard-command', 'standard-command', 'JUDGMENT_STANDARD_COMMAND_V1',
         'source-1', 'source-revision-1', 'span-1', ?, 2)`,
      'a'.repeat(64),
    );
    expect(
      database.all<{ name: string }>(
        `SELECT name FROM sqlite_schema
         WHERE type = 'table' AND name IN (
           'cg_judgment_standard_payloads',
           'cg_judgment_standard_proposal_payloads'
         ) ORDER BY name`,
      ),
    ).toEqual([{ name: 'cg_judgment_standard_payloads' }, { name: 'cg_judgment_standard_proposal_payloads' }]);
    expect(database.get('SELECT COUNT(*) AS count FROM cg_judgment_standard_payloads')).toEqual({ count: 0 });
    expect(() =>
      database.run(
        `INSERT INTO cg_judgment_standard_payloads (
           cognitive_revision_id, semantic_form, command_id, payload_version, payload_json,
           canonical_digest, norm_source_revision_id, norm_evidence_span_id,
           material_applicability_covered, created_at_ms
         ) VALUES ('missing-revision', 'JUDGMENT_STANDARD_V1', 'standard-command', 1, '{}', ?,
           'source-revision-1', 'span-1', 1, 2)`,
        'a'.repeat(64),
      ),
    ).toThrow('JudgmentStandard payload requires a UserDecision revision');
    expect(() =>
      database.run(
        `INSERT INTO cg_judgment_standard_payloads (
           cognitive_revision_id, semantic_form, command_id, payload_version, payload_json,
           canonical_digest, norm_source_revision_id, norm_evidence_span_id,
           material_applicability_covered, created_at_ms
         ) VALUES ('old-user-decision-revision', 'JUDGMENT_STANDARD_V1', NULL, 1, '{}', ?,
           'source-revision-1', 'span-1', 1, 2)`,
        'a'.repeat(64),
      ),
    ).toThrow('Active JudgmentStandard payload requires its typed command');
    expect(() =>
      database.run(
        `INSERT INTO cg_judgment_standard_payloads (
           cognitive_revision_id, semantic_form, command_id, payload_version, payload_json,
           canonical_digest, norm_source_revision_id, norm_evidence_span_id,
           material_applicability_covered, created_at_ms
         ) VALUES ('old-user-decision-revision', 'JUDGMENT_STANDARD_V1', 'old-command', 1, '{}', ?,
           'source-revision-1', 'span-1', 1, 2)`,
        'a'.repeat(64),
      ),
    ).toThrow('JudgmentStandard payload requires its typed command');
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rolls the receipt rebuild and both companions back if schema publication fails', () => {
    const database = databaseAtVersion42();
    const receipts = database.all('SELECT * FROM se_user_command_receipts');
    database.exec(`CREATE TEMP TRIGGER reject_schema_43 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 43 BEGIN SELECT RAISE(ABORT, 'synthetic schema 43 failure'); END`);

    expect(() => runMigrations(database, migrationDirectoryThrough(43))).toThrow('synthetic schema 43 failure');
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 42 });
    expect(database.all('SELECT * FROM se_user_command_receipts')).toEqual(receipts);
    expect(database.get(`SELECT name FROM sqlite_schema WHERE name = 'cg_judgment_standard_payloads'`)).toBeUndefined();
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
