import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function version52() {
  const directory = harness.temporaryDirectory();
  for (const file of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 52)) {
    copyFileSync(join(defaultMigrationsDir, file), join(directory, file));
  }
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(db, directory).at(-1)).toBe(52);
  db.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  db.run("INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)");
  const body = Buffer.from('Historical user goal');
  const digest = createHash('sha256').update(body).digest('hex');
  db.run(
    `INSERT INTO se_sources (source_id, user_id, source_kind, stable_origin_key, source_generation, lifecycle_state, created_at_ms) VALUES
     ('source-old', 'user-1', 'USER_COMMAND', ?, 1, 'ACTIVE', 1)`,
    Buffer.from('old-origin'),
  );
  db.run('INSERT INTO se_content_objects VALUES (?, ?, ?, ?, ?, NULL)', 'content-old', digest, body.length, body, 1);
  db.run(
    `INSERT INTO se_source_revisions (
      source_revision_id, source_id, revision_seq, revision_kind, completeness, content_id,
      permission_generation_observed, deletion_generation_observed, occurred_at_ms, captured_at_ms, committed_at_ms
    ) VALUES ('revision-old', 'source-old', 1, 'USER_COMMAND_RECORDED', 'COMPLETE', 'content-old', 1, 0, 1, 1, 1)`,
  );
  db.run(
    `INSERT INTO se_evidence (evidence_id, source_revision_id, role, fragment_ordinal, agent_registration_id, created_at_ms) VALUES
     ('evidence-old', 'revision-old', 'USER', 0, NULL, 1)`,
  );
  db.run(
    `INSERT INTO se_evidence_spans (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256, line_start, line_end,
     created_at_ms) VALUES ('span-old', 'evidence-old', 0, ?, ?, 1, 1, 1)`,
    body.length,
    digest,
  );
  db.run(
    `INSERT INTO se_user_command_receipts (command_id, typed_kind, source_id, source_revision_id, evidence_span_id, created_at_ms) VALUES
     ('command-old', 'PLAIN', 'source-old', 'revision-old', 'span-old', 1)`,
  );
  db.run(`INSERT INTO ct_context_packs (
    pack_id, pack_identity, request_identity, run_id, exposure_id, agent_registration_id,
    connector_installation_id, agent_session_generation, native_session_id, native_turn_id,
    context_permission_generation, deletion_generation_observed, cognition_watermark,
    renderer_version, rendered_content, truncated, evaluated_at_ms, created_at_ms,
    expires_at_ms, evidence_answer_state, evidence_answer_reason_code
  ) VALUES ('pack-old', 'pack-identity-old', 'request-old', 'run-old', 'exposure-old',
    'agent-1', 'installation', 1, 'session', 'turn', 0, 0, 0,
    'renderer', 'context', 0, 1, 1, 1000000, 'EVIDENCE_LIST_ONLY', 'NO_EVIDENCE')`);
  db.run('INSERT INTO ct_context_selection_frames VALUES (\'pack-old\', \'{}\', \'{"kind":"UNAVAILABLE","reason":"SOURCE_NOT_READY"}\', 1000000)');
  return db;
}

describe('P6-01 owner migration', () => {
  it('preserves old USER sources and real Agent Context packs while enforcing the new consumer union', () => {
    const db = version52();
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(db.get("SELECT typed_kind, source_id FROM se_user_command_receipts WHERE command_id = 'command-old'")).toEqual({
      typed_kind: 'PLAIN',
      source_id: 'source-old',
    });
    expect(db.get("SELECT consumer_kind, run_id, execution_id FROM ct_context_packs WHERE pack_id = 'pack-old'")).toEqual({
      consumer_kind: 'AGENT_RUN',
      run_id: 'run-old',
      execution_id: null,
    });
    expect(db.get("SELECT consumer_kind FROM ct_context_selection_frames WHERE pack_id = 'pack-old'")).toEqual({ consumer_kind: 'AGENT_RUN' });
    expect(db.get("SELECT current_generation FROM dl_data_use_generations WHERE use_kind = 'CAPABILITY_EXECUTION'")).toEqual({ current_generation: 0 });
    expect(() =>
      db.run(`INSERT INTO ct_context_packs (
      pack_id, pack_identity, request_identity, consumer_kind, run_id, command_id, problem_id, execution_id,
      deletion_generation_observed, cognition_watermark, renderer_version, rendered_content,
      truncated, evaluated_at_ms, created_at_ms, expires_at_ms, evidence_answer_state, evidence_answer_reason_code
    ) VALUES ('invalid', 'invalid', 'invalid', 'WORKSHOP_ANALYSIS', 'fake-run', 'command-old', 'fake-problem', 'fake-execution',
      0, 0, 'renderer', 'content', 0, 1, 1, 1000000, 'EVIDENCE_LIST_ONLY', 'NO_EVIDENCE')`),
    ).toThrow();
  });

  it('rolls every owner table and rebuilt source back when schema publication fails', () => {
    const db = version52();
    db.exec(
      `CREATE TEMP TRIGGER reject_p6 BEFORE UPDATE OF schema_version ON sl_schema_metadata WHEN NEW.schema_version = 53 BEGIN SELECT
       RAISE(ABORT, 'synthetic P6 publication failure'); END`,
    );
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('synthetic P6 publication failure');
    expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 52 });
    expect(db.get("SELECT name FROM sqlite_schema WHERE name = 'ac_executions'")).toBeUndefined();
    expect(db.get("SELECT source_id FROM se_sources WHERE source_id = 'source-old'")).toEqual({ source_id: 'source-old' });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
