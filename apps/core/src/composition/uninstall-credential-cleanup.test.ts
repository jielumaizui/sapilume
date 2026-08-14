import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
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

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('uninstall model credential ownership', () => {
  it('deletes current and superseded database-proven model credentials', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'sapilume-model-credential-cleanup-'));
    directories.push(homeDir);
    const dataDir = join(homeDir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const layout = resolveInstallLayout({ HOME: homeDir, CODEX_HOME: join(homeDir, '.codex') }, dataDir);
    const runtimeFiles = new ControlCenterRuntimeFiles(dataDir);
    runtimeFiles.ensureInstallationIdentity('installation-model-credentials');
    const database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
    runMigrations(database, defaultMigrationsDir);
    new SqliteInstallationRepository(database).create(43119, 'installation-model-credentials');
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
    await deleteOwnedRuntimeCredentials(layout, credentials, failures);

    expect(failures).toEqual([]);
    for (const [role, profileId, versionId] of rows) {
      await expect(credentials.read(
        modelProfileCredentialService(role),
        modelProfileCredentialAccount(role, profileId, versionId),
      )).resolves.toBeNull();
    }
    await expect(credentials.read(supersededService, supersededAccount)).resolves.toBeNull();
  });
});
