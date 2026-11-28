import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('migration 0016 Embedding ownership transition', () => {
  it('keeps LLM limits and revokes unexecutable pre-0016 Embedding state', () => {
    const v15Directory = temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir).filter((entry) => entry.endsWith('.sql') && entry.slice(0, 4) <= '0015')) {
      copyFileSync(join(defaultMigrationsDir, name), join(v15Directory, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v15Directory)).toHaveLength(15);
    database.run(`INSERT INTO uc_users VALUES ('user-0016', 'en', 'done', 1, 1)`);
    const destination = JSON.stringify({
      scheme: 'https',
      host: 'models.example.com',
      port: 443,
      basePath: '/v1/models',
      tls: 'required',
      proxy: 'none',
      redirect: 'deny',
      transport: 'https-fetch/1',
    });
    for (const role of ['LLM', 'EMBEDDING'] as const) {
      database.run(
        `INSERT INTO uc_cognition_model_profiles (
           profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
           credential_ref, credential_fingerprint, input_budget_tokens, output_budget_tokens,
           timeout_ms, state, generation, created_at_ms, updated_at_ms
         ) VALUES (?, ?, 'OPENAI_COMPATIBLE', 'https://models.example.com/v1/models',
                   'model', ?, ?, 'sha256:test', 4096, 1024, 30000, 'candidate', 1, 1, 1)`,
        `profile-${role.toLowerCase()}`,
        role,
        destination,
        `llm-profile-${role.toLowerCase()}-version-1`,
      );
    }
    database.run(
      `UPDATE dl_data_use_generations SET current_generation = 1, updated_at_ms = 1
       WHERE use_kind = 'MODEL_PROCESSING'`,
    );
    const embeddingScope = JSON.stringify({
      agent: { mode: 'ANY' },
      source: { mode: 'ANY' },
      operation: { mode: 'ANY' },
      processingLocation: { mode: 'EXACT', value: 'REMOTE' },
      provider: { mode: 'EXACT', value: 'profile-embedding' },
      profileGeneration: { mode: 'EXACT', value: 1 },
      binding: { mode: 'ANY' },
      modelRole: { mode: 'EXACT', value: 'EMBEDDING' },
      modelPurpose: { mode: 'EXACT', value: 'EMBEDDING_INDEX' },
      destinationFingerprint: { mode: 'EXACT', value: `sha256:${'a'.repeat(64)}` },
    });
    database.run(
      `INSERT INTO dl_data_use_grants (
         permission_id, use_kind, user_id, scope_json, state, generation,
         retention_policy, created_at_ms, updated_at_ms
       ) VALUES (
         'permission-embedding', 'MODEL_PROCESSING', 'user-0016', ?,
         'granted', 1, 'KEEP_UNTIL_USER_DELETES', 1, 1
       )`,
      embeddingScope,
    );

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53,
      54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get(`SELECT limits_json FROM uc_cognition_model_profiles WHERE profile_id = 'profile-llm'`)).toEqual({
      limits_json: '{"kind":"LLM","inputBudgetTokens":4096,"outputBudgetTokens":1024,"timeoutMs":30000}',
    });
    expect(database.get(`SELECT profile_id FROM uc_cognition_model_profiles WHERE profile_id = 'profile-embedding'`)).toBeUndefined();
    expect(
      database.get(
        `SELECT service, account, status FROM uc_credential_cleanup_operations
       WHERE cleanup_id = 'migration-0016:profile-embedding'`,
      ),
    ).toEqual({
      service: 'com.sapilume.cognition-model.llm',
      account: 'llm-profile-embedding-version-1',
      status: 'PENDING',
    });
    expect(database.get(`SELECT state, generation FROM dl_data_use_grants WHERE permission_id = 'permission-embedding'`)).toEqual({
      state: 'revoked',
      generation: 2,
    });
  });
});
