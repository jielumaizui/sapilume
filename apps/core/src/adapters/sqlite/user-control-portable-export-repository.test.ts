import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteUserControlPortableExportRepository } from './user-control-portable-export-repository.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('UserControl portable export snapshot port', () => {
  it('exports the user and non-secret profile fields without credential or capability data', () => {
    const destinationJsonUtf8 = JSON.stringify({
      basePath: '/v1',
      host: 'models.example',
      port: 443,
      proxy: 'none',
      redirect: 'deny',
      scheme: 'https',
      tls: 'required',
      transport: 'https-fetch/1',
    });
    const database = databaseAt(join(temporaryDirectory(), 'portable-user-control.db'));
    runMigrations(database, defaultMigrationsDir);
    database.exec(`
      INSERT INTO uc_users VALUES ('portable-user', 'en', 'done', 1, 2);
      INSERT INTO uc_cognition_model_profiles (
        profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
        credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
        state, generation, created_at_ms, updated_at_ms
      ) VALUES (
        'profile-1', 'LLM', 'OPENAI_COMPATIBLE', 'https://models.example/v1', 'gpt-test',
        '${destinationJsonUtf8}',
        'secret-account', 'secret-fingerprint',
        '{"inputBudgetTokens":10,"kind":"LLM","outputBudgetTokens":20,"timeoutMs":1000}',
        'capability-fingerprint', 'active', 4, 3, 4
      );
    `);
    const subject = new SqliteUserControlPortableExportRepository(database);

    expect(subject.user()).toEqual({
      userId: 'portable-user',
      locale: 'en',
      onboardingStep: 'done',
      createdAtMs: 1,
      updatedAtMs: 2,
    });
    expect([...subject.modelProfileCandidates()]).toEqual([
      {
        profileId: 'profile-1',
        modelRole: 'LLM',
        adapterKind: 'OPENAI_COMPATIBLE',
        endpointUrl: 'https://models.example/v1',
        modelId: 'gpt-test',
        destinationJsonUtf8,
        limitsJsonUtf8: '{"inputBudgetTokens":10,"kind":"LLM","outputBudgetTokens":20,"timeoutMs":1000}',
        createdAtMs: 3,
        updatedAtMs: 4,
      },
    ]);
    expect([...subject.agentRegistrationFacts()]).toEqual([]);
  });
});
