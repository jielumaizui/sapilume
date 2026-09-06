import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { afterEach, describe, expect, it } from 'vitest';
import { legacyAgentBindingCredentialAccount, legacyBootstrapCredentialAccount } from './legacy-credential-account.js';
import { openDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { cleanupAndRethrow, runAllCleanups } from '../support/resource-cleanup.js';
import { defaultMigrationsDir } from './paths.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { censusLegacyCredentials, inventoryLegacyCredentialRefs } from './legacy-credential-census.js';

const roots: string[] = [];
afterEach(() => {
  runAllCleanups(
    'legacy credential census fixture cleanup failed',
    roots
      .splice(0)
      .reverse()
      .map((root) => () => rmSync(root, { recursive: true, force: true })),
  );
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-legacy-census-'));
  roots.push(root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const database = openDatabase(join(root, 'sapilume.db'), 5_000);
  try {
    runMigrations(database, defaultMigrationsDir);
    const installationId = randomUUID();
    database.run('INSERT INTO app_installations (installation_id, control_center_port, created_at_ms) VALUES (?, 43123, 1)', installationId);
    const account = legacyBootstrapCredentialAccount(root);
    const refs = [
      { service: CONNECTOR_BOOTSTRAP_SERVICE, account },
      { service: CONTROL_CENTER_BOOTSTRAP_SERVICE, account },
    ].sort((left, right) => Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)));
    writeFileSync(join(root, 'installation.identity.json'), JSON.stringify({ schemaVersion: 1, installationId, credentialAccounts: refs }), { mode: 0o600 });
    const credentials = new InMemorySecureCredentialStore();
    await Promise.all(refs.map(({ service, account: value }) => credentials.create(service, value, 'b'.repeat(32))));
    return { root, database, credentials, installationId, refs };
  } catch (error) {
    cleanupAndRethrow(error, 'legacy credential census initialization and cleanup failed', [() => database.close()]);
  }
}

describe('legacy credential census', () => {
  it('derives the exact credential reference denominator without reading secret bytes', async () => {
    const value = await fixture();
    try {
      expect(
        inventoryLegacyCredentialRefs({
          dataDir: value.root,
          identityPath: join(value.root, 'installation.identity.json'),
          database: value.database,
          hasBackupArchives: false,
        }),
      ).toEqual({ installationId: value.installationId, controlCenterPort: 43123, refs: value.refs });
    } finally {
      value.database.close();
    }
  });

  it('closes the strict identity registry over the database and native credential owner', async () => {
    const value = await fixture();
    try {
      await expect(
        censusLegacyCredentials({
          dataDir: value.root,
          identityPath: join(value.root, 'installation.identity.json'),
          database: value.database,
          credentials: value.credentials,
          hasBackupArchives: false,
        }),
      ).resolves.toEqual({ installationId: value.installationId, controlCenterPort: 43123, refs: value.refs });
    } finally {
      value.database.close();
    }
  });

  it('accepts the canonical prefixed fingerprint of an active legacy Agent binding', async () => {
    const value = await fixture();
    try {
      const account = legacyAgentBindingCredentialAccount(value.root, 'codex');
      const secret = 'c'.repeat(43);
      const secretHash = `sha256:${createHash('sha256').update(secret, 'utf8').digest('hex')}`;
      value.database.run(
        `INSERT INTO uc_agent_registrations
           (agent_registration_id, agent_type, agent_instance_key, created_at_ms, updated_at_ms)
         VALUES ('codex-registration', 'codex', 'codex-installation', 1, 1)`,
      );
      value.database.run(
        `INSERT INTO uc_local_agent_bindings
           (binding_id, agent_registration_id, agent_installation_id, keychain_account, secret_hash, status, created_at_ms)
         VALUES ('codex-binding', 'codex-registration', 'codex-installation', ?, ?, 'active', 1)`,
        account,
        secretHash,
      );
      await value.credentials.create(AGENT_BINDING_CREDENTIAL_SERVICE, account, secret);
      const refs = [...value.refs, { service: AGENT_BINDING_CREDENTIAL_SERVICE, account }].sort((left, right) =>
        Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)),
      );
      writeFileSync(
        join(value.root, 'installation.identity.json'),
        JSON.stringify({ schemaVersion: 1, installationId: value.installationId, credentialAccounts: refs }),
        { mode: 0o600 },
      );

      await expect(
        censusLegacyCredentials({
          dataDir: value.root,
          identityPath: join(value.root, 'installation.identity.json'),
          database: value.database,
          credentials: value.credentials,
          hasBackupArchives: false,
        }),
      ).resolves.toEqual({ installationId: value.installationId, controlCenterPort: 43123, refs });
    } finally {
      value.database.close();
    }
  });

  it('classifies the pre-0014 single-role model schema as the canonical LLM credential owner', async () => {
    const value = await fixture();
    try {
      value.database.setForeignKeyEnforcement(false);
      value.database.exec(`
        DROP INDEX uc_cognition_model_profiles_single_active;
        DROP TABLE uc_cognition_model_profiles;
        CREATE TABLE uc_cognition_model_profiles (
          profile_id TEXT PRIMARY KEY,
          adapter_kind TEXT NOT NULL,
          endpoint_url TEXT NOT NULL,
          model_id TEXT NOT NULL,
          processing_location TEXT NOT NULL,
          credential_ref TEXT,
          credential_fingerprint TEXT,
          input_budget_tokens INTEGER NOT NULL,
          output_budget_tokens INTEGER NOT NULL,
          timeout_ms INTEGER NOT NULL,
          state TEXT NOT NULL,
          generation INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
      `);
      value.database.setForeignKeyEnforcement(true);
      const service = modelProfileCredentialService('LLM');
      const account = 'legacy-llm-account';
      const secret = 'm'.repeat(43);
      const fingerprint = `sha256:${createHash('sha256').update(secret, 'utf8').digest('hex')}`;
      value.database.run(
        `INSERT INTO uc_cognition_model_profiles
           (profile_id, adapter_kind, endpoint_url, model_id, processing_location, credential_ref, credential_fingerprint,
            input_budget_tokens, output_budget_tokens, timeout_ms, state, generation, created_at_ms, updated_at_ms)
         VALUES ('legacy-llm', 'OPENAI_COMPATIBLE', 'https://example.com/v1', 'legacy', 'REMOTE', ?, ?, 1, 1, 30000, 'active', 1, 1, 1)`,
        account,
        fingerprint,
      );
      await value.credentials.create(service, account, secret);
      const refs = [...value.refs, { service, account }].sort((left, right) => Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)));
      writeFileSync(
        join(value.root, 'installation.identity.json'),
        JSON.stringify({ schemaVersion: 1, installationId: value.installationId, credentialAccounts: refs }),
        { mode: 0o600 },
      );

      await expect(
        censusLegacyCredentials({
          dataDir: value.root,
          identityPath: join(value.root, 'installation.identity.json'),
          database: value.database,
          credentials: value.credentials,
          hasBackupArchives: false,
        }),
      ).resolves.toEqual({ installationId: value.installationId, controlCenterPort: 43123, refs });
    } finally {
      value.database.close();
    }
  });

  it('rejects an ambiguous model credential schema instead of guessing a role contract', async () => {
    const value = await fixture();
    try {
      value.database.exec(`ALTER TABLE uc_cognition_model_profiles ADD COLUMN processing_location TEXT`);
      await expect(
        censusLegacyCredentials({
          dataDir: value.root,
          identityPath: join(value.root, 'installation.identity.json'),
          database: value.database,
          credentials: value.credentials,
          hasBackupArchives: false,
        }),
      ).rejects.toThrow('not one recognized historical contract');
    } finally {
      value.database.close();
    }
  });

  it('rejects a stale registry entry before any lifecycle state can be written', async () => {
    const value = await fixture();
    try {
      writeFileSync(
        join(value.root, 'installation.identity.json'),
        JSON.stringify({
          schemaVersion: 1,
          installationId: value.installationId,
          credentialAccounts: [...value.refs, { service: 'foreign', account: createHash('sha256').update('x').digest('hex') }],
        }),
        { mode: 0o600 },
      );
      await expect(
        censusLegacyCredentials({
          dataDir: value.root,
          identityPath: join(value.root, 'installation.identity.json'),
          database: value.database,
          credentials: value.credentials,
          hasBackupArchives: false,
        }),
      ).rejects.toThrow('does not exactly close');
    } finally {
      value.database.close();
    }
  });
});
