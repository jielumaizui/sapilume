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

describe('migration 0024 remote Reranker', () => {
  it('preserves executable profiles, marks historical traces honestly and opens strict Reranker limits', () => {
    const v23Directory = temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir)
      .filter((entry) => entry.endsWith('.sql') && entry.slice(0, 4) <= '0023')) {
      copyFileSync(join(defaultMigrationsDir, name), join(v23Directory, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v23Directory)).toHaveLength(23);
    const destination = '{"scheme":"https","host":"models.example.com","port":443,"basePath":"/v1/models","tls":"required","proxy":"none","redirect":"deny","transport":"https-fetch/1"}';
    database.exec(`
      INSERT INTO uc_users VALUES ('user-0024', 'en', 'done', 1, 1);
      INSERT INTO uc_agent_registrations VALUES ('agent-0024', 'codex', 'primary', 1, 1);
      INSERT INTO uc_cognition_model_profiles (
        profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
        credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
        state, generation, created_at_ms, updated_at_ms
      ) VALUES (
        'profile-llm', 'LLM', 'OPENAI_COMPATIBLE',
        'https://models.example.com/v1/models', 'model', '${destination}', NULL, NULL,
        '{"kind":"LLM","inputBudgetTokens":4096,"outputBudgetTokens":1024,"timeoutMs":30000}',
        NULL, 'candidate', 1, 1, 1
      );
      INSERT INTO uc_cognition_model_profiles (
        profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
        credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
        state, generation, created_at_ms, updated_at_ms
      ) VALUES (
        'profile-embedding', 'EMBEDDING', 'OPENAI_COMPATIBLE',
        'https://models.example.com/v1/models', 'embedding', '${destination}', NULL, NULL,
        '{"kind":"EMBEDDING","dimension":2,"timeoutMs":1000}',
        'sha256:${'b'.repeat(64)}', 'active', 1, 1, 1
      );
      UPDATE dl_data_use_generations SET current_generation = 2
      WHERE use_kind = 'MODEL_PROCESSING';
      INSERT INTO dl_data_use_grants (
        permission_id, use_kind, user_id, scope_json, state, generation,
        retention_policy, created_at_ms, updated_at_ms
      ) VALUES (
        'index-grant', 'MODEL_PROCESSING', 'user-0024',
        '{"agent":{"mode":"ANY"},"source":{"mode":"ANY"},"operation":{"mode":"ANY"},"processingLocation":{"mode":"EXACT","value":"REMOTE"},"provider":{"mode":"EXACT","value":"profile-embedding"},"profileGeneration":{"mode":"EXACT","value":1},"binding":{"mode":"ANY"},"modelRole":{"mode":"EXACT","value":"EMBEDDING"},"modelPurpose":{"mode":"EXACT","value":"EMBEDDING_INDEX"},"destinationFingerprint":{"mode":"EXACT","value":"sha256:${'c'.repeat(64)}"}}',
        'granted', 1, 'KEEP_UNTIL_USER_DELETES', 1, 1
      );
      INSERT INTO dl_data_use_grants (
        permission_id, use_kind, user_id, scope_json, state, generation,
        retention_policy, created_at_ms, updated_at_ms
      ) VALUES (
        'revoked-index-grant', 'MODEL_PROCESSING', 'user-0024',
        '{"agent":{"mode":"ANY"},"source":{"mode":"ANY"},"operation":{"mode":"ANY"},"processingLocation":{"mode":"EXACT","value":"REMOTE"},"provider":{"mode":"EXACT","value":"profile-embedding"},"profileGeneration":{"mode":"EXACT","value":1},"binding":{"mode":"ANY"},"modelRole":{"mode":"EXACT","value":"EMBEDDING"},"modelPurpose":{"mode":"EXACT","value":"EMBEDDING_INDEX"},"destinationFingerprint":{"mode":"EXACT","value":"sha256:${'c'.repeat(64)}"}}',
        'revoked', 1, 'KEEP_UNTIL_USER_DELETES', 1, 1
      );
      INSERT INTO app_cognition_vector_generations (
        generation_id, profile_id, profile_generation, destination_fingerprint,
        capability_fingerprint, model_id, dimension, normalization, permission_id,
        permission_generation, deletion_generation, cognition_watermark,
        current_head_digest, expected_item_count, status, created_at_ms, activated_at_ms
      ) VALUES (
        'vector-generation', 'profile-embedding', 1, 'sha256:${'c'.repeat(64)}',
        'sha256:${'b'.repeat(64)}', 'embedding', 2, 'L2', 'index-grant',
        2, 0, 0, '${'d'.repeat(64)}', 0, 'BUILDING', 1, NULL
      );
      INSERT INTO app_cognition_vector_generations (
        generation_id, profile_id, profile_generation, destination_fingerprint,
        capability_fingerprint, model_id, dimension, normalization, permission_id,
        permission_generation, deletion_generation, cognition_watermark,
        current_head_digest, expected_item_count, status, created_at_ms, activated_at_ms
      ) VALUES (
        'revoked-vector-generation', 'profile-embedding', 1, 'sha256:${'c'.repeat(64)}',
        'sha256:${'b'.repeat(64)}', 'embedding', 2, 'L2', 'revoked-index-grant',
        2, 0, 0, '${'d'.repeat(64)}', 0, 'ACTIVE', 1, 1
      );
      INSERT INTO ct_context_packs (
        pack_id, pack_identity, request_identity, run_id, agent_registration_id,
        connector_installation_id, agent_session_generation, native_session_id,
        native_turn_id, context_permission_generation, deletion_generation_observed,
        cognition_watermark, renderer_version, rendered_content, truncated,
        evaluated_at_ms, created_at_ms
      ) VALUES (
        'pack-0024', 'identity-0024', 'request-0024', 'run-0024', 'agent-0024',
        'installation-0024', 1, 'session-0024', 'turn-0024', 0, 0, 0,
        'v1', '', 0, 10, 10
      );
      INSERT INTO ct_context_retrieval_traces (
        pack_id, evaluated_at_ms, cognition_watermark, context_watermark,
        eligibility_digest, deletion_generation, eligible_count, rejection_counts_json,
        lexical_candidate_count, lexical_state, vector_candidate_count, vector_state,
        relation_candidate_count, relation_state
      ) VALUES (
        'pack-0024', 10, 0, 0, '${'a'.repeat(64)}', 0, 0,
        '{"DELIVERY_DENIED":0,"INFLUENCE_NOT_RETRIEVAL":0,"NOT_YET_EFFECTIVE":0,"TEMPORALLY_EXPIRED":0}',
        0, 'NOT_USED_EMPTY_QUERY', 0, 'DISABLED_EMPTY_QUERY', 0, 'NOT_USED_NO_SEEDS'
      );
    `);

    copyFileSync(
      join(defaultMigrationsDir, '0024_remote_reranker.sql'),
      join(v23Directory, '0024_remote_reranker.sql'),
    );
    expect(runMigrations(database, v23Directory)).toEqual([24]);
    expect(database.get(
      `SELECT model_role, limits_json FROM uc_cognition_model_profiles WHERE profile_id = 'profile-llm'`,
    )).toEqual({
      model_role: 'LLM',
      limits_json: '{"kind":"LLM","inputBudgetTokens":4096,"outputBudgetTokens":1024,"timeoutMs":30000}',
    });
    expect(database.get(
      `SELECT permission_generation FROM app_cognition_vector_generations
       WHERE generation_id = 'vector-generation'`,
    )).toEqual({ permission_generation: 1 });
    expect(database.get(
      `SELECT permission_generation FROM app_cognition_vector_generations
       WHERE generation_id = 'revoked-vector-generation'`,
    )).toEqual({ permission_generation: 2 });
    expect(database.get(
      `SELECT rerank_candidate_count, rerank_state, rerank_receipt_json
       FROM ct_context_retrieval_traces WHERE pack_id = 'pack-0024'`,
    )).toEqual({
      rerank_candidate_count: 0,
      rerank_state: 'UNAVAILABLE_HISTORICAL',
      rerank_receipt_json: null,
    });

    database.run(
      `INSERT INTO uc_cognition_model_profiles (
         profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
         credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
         state, generation, created_at_ms, updated_at_ms
       ) VALUES (
         'profile-reranker', 'RERANKER', 'OPENAI_COMPATIBLE', ?, 'rerank', ?, NULL, NULL,
         ?, NULL, 'candidate', 1, 1, 1
       )`,
      'https://models.example.com/v1/models',
      destination,
      '{"kind":"RERANKER","candidateLimit":50,"timeoutMs":1000}',
    );
    expect(() => database.run(
      `UPDATE uc_cognition_model_profiles
       SET limits_json = '{"kind":"RERANKER","candidateLimit":101,"timeoutMs":1000}'
       WHERE profile_id = 'profile-reranker'`,
    )).toThrow(/CHECK constraint failed/u);
    expect(() => database.run(
      `UPDATE uc_cognition_model_profiles
       SET limits_json = '{"kind":"EMBEDDING","dimension":2,"timeoutMs":1000}'
       WHERE profile_id = 'profile-reranker'`,
    )).toThrow(/CHECK constraint failed/u);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
