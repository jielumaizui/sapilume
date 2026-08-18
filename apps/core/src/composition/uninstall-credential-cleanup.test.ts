import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import {
  agentBindingCredentialAccount,
  modelProfileCredentialAccount,
  modelProfileCredentialService,
} from '@sapilume/contracts/credential-account';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import { resolveInstallLayout } from './install-layout.js';
import { defaultMigrationsDir } from './paths.js';
import { deleteOwnedRuntimeCredentials } from './uninstall-credential-cleanup.js';
import { CODEX_AGENT_TYPE } from '../modules/user-control/agent-catalog.js';

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

function createFixture(prefix: string, installationId: string) {
  const homeDir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(homeDir);
  const dataDir = join(homeDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const layout = resolveInstallLayout({ HOME: homeDir, CODEX_HOME: join(homeDir, '.codex') }, dataDir);
  const runtimeFiles = new ControlCenterRuntimeFiles(dataDir);
  runtimeFiles.ensureInstallationIdentity(installationId);
  const database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
  runMigrations(database, defaultMigrationsDir);
  new SqliteInstallationRepository(database).create(43119, installationId);
  return { dataDir, database, layout, runtimeFiles };
}

describe('uninstall credential ownership', () => {
  it('deletes current and superseded database-proven model credentials', async () => {
    const { database, layout, runtimeFiles } = createFixture(
      'sapilume-model-credential-cleanup-',
      'installation-model-credentials',
    );
    const credentials = new InMemorySecureCredentialStore();
    const destination = '{"scheme":"https","host":"models.example.com","port":443,"basePath":"/v1/models","tls":"required","proxy":"none","redirect":"deny","transport":"https-fetch/1"}';
    const rows = [
      ['LLM', 'profile-llm', 'version-1', '{"kind":"LLM","inputBudgetTokens":4096,"outputBudgetTokens":1024,"timeoutMs":30000}'],
      ['EMBEDDING', 'profile-embedding', 'version-2', '{"kind":"EMBEDDING","dimension":1536,"timeoutMs":30000}'],
    ] as const;
    for (const [index, [role, profileId, versionId, limits]] of rows.entries()) {
      const service = modelProfileCredentialService(role);
      const account = modelProfileCredentialAccount(role, profileId, versionId);
      database.run(
        `INSERT INTO uc_cognition_model_profiles (
           profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
           credential_ref, credential_fingerprint, limits_json, state, generation,
           created_at_ms, updated_at_ms
         ) VALUES (?, ?, 'OPENAI_COMPATIBLE', 'https://models.example.com/v1/models',
                   'model', ?, ?, 'sha256:test', ?, 'candidate', 1, ?, ?)`,
        profileId, role, destination, account, limits, index + 1, index + 1,
      );
      runtimeFiles.recordCredentialAccount(service, account);
      await credentials.create(service, account, `secret-${role}`);
    }
    const supersededService = modelProfileCredentialService('EMBEDDING');
    const supersededAccount = modelProfileCredentialAccount(
      'EMBEDDING',
      'profile-embedding',
      'version-old',
    );
    database.run(
      `INSERT INTO uc_credential_cleanup_operations (
         cleanup_id, service, account, owner_kind, owner_id, status,
         due_at_ms, created_at_ms, completed_at_ms
       ) VALUES ('cleanup-old', ?, ?, 'MODEL_PROFILE', 'profile-embedding',
                 'COMPLETED', 1, 1, 2)`,
      supersededService,
      supersededAccount,
    );
    runtimeFiles.recordCredentialAccount(supersededService, supersededAccount);
    await credentials.create(supersededService, supersededAccount, 'secret-old');
    database.close();

    const failures: Array<{ step: string; message: string; recoveryAction: string }> = [];
    await deleteOwnedRuntimeCredentials(layout, credentials, 'test credential store', [CODEX_AGENT_TYPE], failures);

    expect(failures).toEqual([]);
    for (const [role, profileId, versionId] of rows) {
      await expect(credentials.read(
        modelProfileCredentialService(role),
        modelProfileCredentialAccount(role, profileId, versionId),
      )).resolves.toBeNull();
    }
    await expect(credentials.read(supersededService, supersededAccount)).resolves.toBeNull();
  });

  it('requires registry or exact registration-bound database proof for Agent credentials', async () => {
    const { dataDir, database, layout, runtimeFiles } = createFixture(
      'sapilume-agent-credential-cleanup-',
      'installation-agent-credentials',
    );
    const account = (agentType: string) => agentBindingCredentialAccount(dataDir, agentType);
    database.run(
      `INSERT INTO uc_agent_registrations
         (agent_registration_id, agent_type, agent_instance_key, created_at_ms, updated_at_ms)
       VALUES ('codex-primary', 'codex', 'primary', 1, 1),
              ('hermes-mismatched', 'hermes', 'mismatched', 1, 1)`,
    );
    database.run(
      `INSERT INTO uc_local_agent_bindings
         (binding_id, agent_registration_id, agent_installation_id, keychain_account,
          secret_hash, status, created_at_ms)
       VALUES ('binding-codex', 'codex-primary', 'codex-installation', ?, 'sha256:codex', 'active', 1),
              ('binding-mismatched', 'hermes-mismatched', 'hermes-installation', ?,
               'sha256:mismatched', 'active', 1)`,
      account('codex'),
      account('unrecognized-agent'),
    );
    runtimeFiles.recordCredentialAccount(AGENT_BINDING_CREDENTIAL_SERVICE, account('opencode'));
    database.close();

    const credentials = new InMemorySecureCredentialStore();
    for (const agentType of ['codex', 'opencode', 'cline', 'unrecognized-agent']) {
      await credentials.create(
        AGENT_BINDING_CREDENTIAL_SERVICE,
        account(agentType),
        `secret-${agentType}`,
      );
    }
    const failures: Array<{ step: string; message: string; recoveryAction: string }> = [];
    await deleteOwnedRuntimeCredentials(layout, credentials, 'test credential store', [CODEX_AGENT_TYPE], failures);

    await expect(credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      account('codex'),
    )).resolves.toBeNull();
    await expect(credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      account('opencode'),
    )).resolves.toBeNull();
    await expect(credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      account('cline'),
    )).resolves.toBe('secret-cline');
    await expect(credentials.read(
      AGENT_BINDING_CREDENTIAL_SERVICE,
      account('unrecognized-agent'),
    )).resolves.toBe('secret-unrecognized-agent');
    expect(failures).toEqual([
      expect.objectContaining({
        step: 'installation-identity',
        message: expect.stringContaining('database binding for hermes'),
      }),
    ]);
  });
});
