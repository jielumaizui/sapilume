import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { legacyBootstrapCredentialAccount } from './legacy-credential-account.js';
import { openDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { defaultMigrationsDir } from './paths.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { censusLegacyCredentials } from './legacy-credential-census.js';

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-legacy-census-'));
  roots.push(root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const database = openDatabase(join(root, 'sapilume.db'), 5_000);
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
}

describe('legacy credential census', () => {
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
