import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  copyFileSync,
  createGlobalSchemaTestHarness,
  defaultMigrationsDir,
  join,
  runMigrations,
} from './global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('migration 0023 retrieval eligibility snapshot', () => {
  it('marks historical traces unavailable and constrains every new snapshot fact', () => {
    const migrations = temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir)
      .filter((entry) => entry.endsWith('.sql') && entry.slice(0, 4) <= '0022')) {
      copyFileSync(join(defaultMigrationsDir, name), join(migrations, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, migrations)).toHaveLength(22);
    database.exec(`
      INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1);
      INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1);
      INSERT INTO ct_context_packs (
        pack_id, pack_identity, request_identity, run_id, agent_registration_id,
        connector_installation_id, agent_session_generation, native_session_id,
        native_turn_id, context_permission_generation, deletion_generation_observed,
        cognition_watermark, renderer_version, rendered_content, truncated,
        evaluated_at_ms, created_at_ms
      ) VALUES (
        'pack-old', 'identity-old', 'request-old', 'run-old', 'agent-1',
        'installation-1', 1, 'session-1', 'turn-1', 0, 0, 0, 'v1', '', 0, 1, 1
      );
      INSERT INTO ct_context_retrieval_traces (
        pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
        eligible_count, lexical_candidate_count, vector_candidate_count, vector_state
      ) VALUES ('pack-old', 1, 0, 0, 0, 0, 0, 'DISABLED_INDEX');
    `);

    copyFileSync(
      join(defaultMigrationsDir, '0023_retrieval_eligibility_snapshot.sql'),
      join(migrations, '0023_retrieval_eligibility_snapshot.sql'),
    );
    expect(runMigrations(database, migrations)).toEqual([23]);
    expect(database.get(
      `SELECT eligibility_digest, deletion_generation, rejection_counts_json, lexical_state,
              relation_candidate_count, relation_state
       FROM ct_context_retrieval_traces WHERE pack_id = 'pack-old'`,
    )).toEqual({
      eligibility_digest: null,
      deletion_generation: null,
      rejection_counts_json: null,
      lexical_state: 'UNAVAILABLE_HISTORICAL',
      relation_candidate_count: 0,
      relation_state: 'UNAVAILABLE_HISTORICAL',
    });

    database.run(
      `INSERT INTO ct_context_packs (
         pack_id, pack_identity, request_identity, run_id, agent_registration_id,
         connector_installation_id, agent_session_generation, native_session_id,
         native_turn_id, context_permission_generation, deletion_generation_observed,
         cognition_watermark, renderer_version, rendered_content, truncated,
         evaluated_at_ms, created_at_ms
       ) VALUES ('pack-new', 'identity-new', 'request-new', 'run-new', 'agent-1',
                 'installation-1', 1, 'session-1', 'turn-2', 0, 0, 0, 'v1', '', 0, 2, 2)`,
    );
    const insert = (digest: string, rejectionCounts: string) => database.run(
      `INSERT INTO ct_context_retrieval_traces (
         pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
         eligibility_digest, deletion_generation, eligible_count,
         rejection_counts_json, lexical_candidate_count, lexical_state,
         vector_candidate_count, vector_state, relation_candidate_count, relation_state
       ) VALUES ('pack-new', 2, 0, 0, ?, 0, 0, ?, 0, 'USED',
                 0, 'DISABLED_CAPACITY', 0, 'NOT_USED_NO_SEEDS')`,
      digest,
      rejectionCounts,
    );
    expect(() => database.run(
      `INSERT INTO ct_context_retrieval_traces (
         pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
         eligible_count, lexical_candidate_count, vector_candidate_count, vector_state
       ) VALUES ('pack-new', 2, 0, 0, 0, 0, 0, 'DISABLED_INDEX')`,
    )).toThrow(/requires a live eligibility snapshot/u);
    expect(() => insert('x'.repeat(64), '{"DELIVERY_DENIED":0,"INFLUENCE_NOT_RETRIEVAL":0,"NOT_YET_EFFECTIVE":0,"TEMPORALLY_EXPIRED":0}'))
      .toThrow();
    expect(() => insert('a'.repeat(64), '{"DELIVERY_DENIED":0,"INFLUENCE_NOT_RETRIEVAL":0,"NOT_YET_EFFECTIVE":0,"TEMPORALLY_EXPIRED":0,"extra":0}'))
      .toThrow();
    expect(insert(
      'a'.repeat(64),
      '{"DELIVERY_DENIED":0,"INFLUENCE_NOT_RETRIEVAL":0,"NOT_YET_EFFECTIVE":0,"TEMPORALLY_EXPIRED":0}',
    ).changes).toBe(1);
    expect(() => database.run(
      `UPDATE ct_context_retrieval_traces SET eligible_count = 1 WHERE pack_id = 'pack-new'`,
    )).toThrow(/retrieval trace is immutable/u);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
