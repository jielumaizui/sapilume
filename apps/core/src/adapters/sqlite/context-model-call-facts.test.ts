import { afterEach, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { contextModelCallObserver } from '../../modules/context/context-model-call-observer.js';
import { freezeModelDestination } from '../../modules/user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { postOpenAiCompatibleJson } from '../remote-model/openai-compatible-transport.js';
import { SqliteContextRepository } from './context-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

it('records one Context fact per actual HTTP attempt with only reported usage', async () => {
  const db = harness.databaseAt(`${harness.temporaryDirectory()}/sapilume.db`);
  runMigrations(db, defaultMigrationsDir);
  const url = 'https://models.example.test/v1/embeddings';
  const destination = freezeModelDestination(url)!;
  db.run(
    `INSERT INTO uc_cognition_model_profiles (
       profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
       credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
       state, generation, created_at_ms, updated_at_ms
     ) VALUES ('embedding', 'EMBEDDING', 'OPENAI_COMPATIBLE', ?, 'model', ?, NULL, NULL, ?,
               NULL, 'active', 1, 1, 1)`,
    url,
    JSON.stringify(destination),
    JSON.stringify({ kind: 'EMBEDDING', dimension: 3, timeoutMs: 30000 }),
  );
  const repository = new SqliteContextRepository(db);
  const observer = contextModelCallObserver(repository, { kind: 'EXPOSURE', id: 'exposure', expiresAtMs: Date.now() + 86_400_000 }, 'QUERY_EMBEDDING');
  observer.bindProfile?.({
    role: 'EMBEDDING',
    profileId: 'embedding',
    profileGeneration: 1,
    destinationFingerprint: modelDestinationFingerprint(destination),
    permissionId: 'grant',
    permissionGeneration: 1,
  });
  let sends = 0;
  const config = {
    endpointUrl: url,
    destination,
    credentialSecret: null,
    transport: async () => {
      sends += 1;
      return sends === 1
        ? new Response('', { status: 503 })
        : new Response(JSON.stringify({ usage: { prompt_tokens: 13, completion_tokens: 2 }, data: [] }), { status: 200 });
    },
  };
  await expect(
    postOpenAiCompatibleJson(config, { input: 'synthetic' }, { signal: new AbortController().signal, deadlineMs: Date.now() + 5000, attempt: observer }, null),
  ).rejects.toMatchObject({ code: 'MODEL_HTTP_TRANSIENT' });
  await postOpenAiCompatibleJson(
    config,
    { input: 'synthetic' },
    { signal: new AbortController().signal, deadlineMs: Date.now() + 5000, attempt: observer },
    null,
  );
  expect(sends).toBe(2);
  expect(
    db.all(
      `SELECT ordinal, state, input_tokens, output_tokens, error_code
       FROM ct_model_call_facts ORDER BY ordinal`,
    ),
  ).toEqual([
    { ordinal: 1, state: 'FAILED', input_tokens: null, output_tokens: null, error_code: 'MODEL_HTTP_TRANSIENT' },
    { ordinal: 2, state: 'COMPLETED', input_tokens: 13, output_tokens: 2, error_code: null },
  ]);
  expect(JSON.stringify(db.all('SELECT * FROM ct_model_call_facts'))).not.toContain('synthetic');
  expect(repository.purgeExpired(Date.now() + 2 * 86_400_000)).toBe(0);
  expect(db.get('SELECT COUNT(*) AS count FROM ct_model_call_facts')).toEqual({ count: 0 });
});
