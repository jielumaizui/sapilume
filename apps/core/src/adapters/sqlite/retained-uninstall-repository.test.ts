import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { RetainedUninstallRepository } from './retained-uninstall-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';

const roots: string[] = [];
const databases: SqliteDatabase[] = [];
afterEach(() => {
  const failures: unknown[] = [];
  for (const database of databases.splice(0).reverse()) {
    try {
      database.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0).reverse()) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'retained uninstall fixture cleanup failed');
});

describe('retained uninstall SQLite owner', () => {
  it('revokes every model and active binding and enqueues each owned credential atomically', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-retained-uninstall-'));
    roots.push(root);
    const database = openDatabase(join(root, 'sapilume.db'), 5_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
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
    database.run(
      `INSERT INTO uc_cognition_model_profiles (
         profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
         credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
         state, generation, created_at_ms, updated_at_ms
       ) VALUES ('profile', 'LLM', 'OPENAI_COMPATIBLE', 'https://models.example.com/v1/models',
                 'model', ?, 'model-account', 'sha256:model',
                 '{"kind":"LLM","inputBudgetTokens":4096,"outputBudgetTokens":1024,"timeoutMs":30000}',
                 'capability', 'active', 3, 1, 1)`,
      destination,
    );
    database.exec(`
      INSERT INTO uc_agent_registrations VALUES ('agent', 'codex', 'primary', 1, 1);
      INSERT INTO uc_local_agent_bindings (
        binding_id, agent_registration_id, agent_installation_id, keychain_account,
        secret_hash, status, observed_plugin_definition_digest, created_at_ms, revoked_at_ms
      ) VALUES ('binding', 'agent', 'installation', 'binding-account', 'sha256:binding',
                'active', 'sha256:plugin', 1, NULL);
      INSERT INTO uc_local_agent_bindings (
        binding_id, agent_registration_id, agent_installation_id, keychain_account,
        secret_hash, status, observed_plugin_definition_digest, created_at_ms, revoked_at_ms
      ) VALUES ('old-binding', 'agent', 'old-installation', 'old-binding-account', 'sha256:old',
                'revoked', 'sha256:old-plugin', 1, 2);
    `);
    const owner = new RetainedUninstallRepository(database);
    let first!: ReturnType<typeof owner.prepare>;
    expect(() => {
      first = owner.prepare('11111111-1111-4111-8111-111111111111', 10);
    }).not.toThrow();
    expect(first).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ownerKind: 'MODEL_PROFILE', account: 'model-account' }),
        expect.objectContaining({ ownerKind: 'AGENT_BINDING', account: 'binding-account' }),
      ]),
    );
    expect(owner.prepare('11111111-1111-4111-8111-111111111111', 20)).toEqual(first);
    owner.assertPrepared();
    expect(
      database.get(`SELECT state, generation, credential_ref, capability_fingerprint
      FROM uc_cognition_model_profiles`),
    ).toEqual({
      state: 'candidate',
      generation: 4,
      credential_ref: null,
      capability_fingerprint: null,
    });
    expect(database.get(`SELECT status, revoked_at_ms FROM uc_local_agent_bindings WHERE binding_id='binding'`)).toEqual({
      status: 'revoked',
      revoked_at_ms: 10,
    });
    expect(database.get(`SELECT status, revoked_at_ms FROM uc_local_agent_bindings WHERE binding_id='old-binding'`)).toEqual({
      status: 'revoked',
      revoked_at_ms: 2,
    });
    expect(
      database.all(`SELECT owner_kind, account, status FROM uc_credential_cleanup_operations
      ORDER BY owner_kind`),
    ).toEqual([
      { owner_kind: 'AGENT_BINDING', account: 'binding-account', status: 'PENDING' },
      { owner_kind: 'MODEL_PROFILE', account: 'model-account', status: 'PENDING' },
    ]);
  });
});
