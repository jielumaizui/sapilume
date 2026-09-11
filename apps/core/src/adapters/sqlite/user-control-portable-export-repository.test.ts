import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteUserControlPortableExportRepository } from './user-control-portable-export-repository.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('UserControl portable export snapshot port', () => {
  it.runIf(process.platform === 'win32')('keeps escaped agent registration keys in raw origin order', () => {
    const database = databaseAt(join(temporaryDirectory(), 'portable-agent-order.db'));
    runMigrations(database, defaultMigrationsDir);
    const keys = ['a', 'a0', 'a"', 'a\\', 'a\n', 'a\t', 'a😀', 'a𐀀'];
    database.transaction(() => {
      for (const key of keys) database.run("INSERT INTO uc_agent_registrations VALUES (?, 'codex', ?, 1, 1)", key, key);
    });
    const rawOrder = [...keys].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    expect(rawOrder).not.toEqual([...keys].sort((a, b) => Buffer.compare(Buffer.from(canonicalJsonScj1([a])), Buffer.from(canonicalJsonScj1([b])))));
    expect([...new SqliteUserControlPortableExportRepository(database).agentRegistrationFacts()].map((row) => row.agentRegistrationId)).toEqual(rawOrder);
  });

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
    if (process.platform === 'win32') {
      const keys = ['a', 'a0', 'a"', 'a\\', 'a\n', 'a\t', 'a😀', 'a𐀀'];
      for (const key of keys)
        database.run(
          `
        INSERT INTO uc_cognition_model_profiles (
          profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
          credential_ref, credential_fingerprint, limits_json, capability_fingerprint, state, generation, created_at_ms, updated_at_ms
        ) SELECT ?, model_role, adapter_kind, endpoint_url, model_id, destination_json,
          NULL, NULL, limits_json, NULL, 'candidate', generation, created_at_ms, updated_at_ms
        FROM uc_cognition_model_profiles WHERE profile_id = 'profile-1'`,
          key,
        );
      expect([...subject.modelProfileCandidates()].map((row) => row.profileId)).toEqual(
        [...keys, 'profile-1'].sort((a, b) => Buffer.compare(Buffer.from(canonicalJsonScj1([a])), Buffer.from(canonicalJsonScj1([b])))),
      );
    }
  });
});
