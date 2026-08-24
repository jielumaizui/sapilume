import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import { legacyAgentBindingCredentialAccount, legacyBootstrapCredentialAccount } from './legacy-credential-account.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { BACKUP_KEY_ACCOUNT, BACKUP_KEY_SERVICE } from './backup-archive.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';

interface CredentialRef {
  readonly service: string;
  readonly account: string;
}
interface ExpectedCredential extends CredentialRef {
  readonly verification: 'BOOTSTRAP' | 'BINDING' | 'MODEL' | 'PRESENCE' | 'BACKUP';
  readonly fingerprint: string | null;
}

export class LegacyCredentialCensusInvalid extends Error {
  readonly code = 'LEGACY_CREDENTIAL_CENSUS_INVALID';
  constructor(detail: string) {
    super(`Sapilume legacy credential census is invalid: ${detail}`);
    this.name = 'LegacyCredentialCensusInvalid';
  }
}

const invalid = (detail: string): LegacyCredentialCensusInvalid => new LegacyCredentialCensusInvalid(detail);
const compare = (left: CredentialRef, right: CredentialRef): number =>
  Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)) || Buffer.compare(Buffer.from(left.account), Buffer.from(right.account));
const key = ({ service, account }: CredentialRef): string => `${service}\u0000${account}`;

function strictLegacyIdentity(path: string): { installationId: string; credentialAccounts: CredentialRef[] } {
  const metadata = lstatSync(path, { bigint: true });
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n || metadata.size > 1024n * 1024n) {
    throw invalid('installation identity is not one bounded regular file');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw invalid('installation identity is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('installation identity is not an object');
  const value = parsed as Record<string, unknown>;
  if (
    JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(['credentialAccounts', 'installationId', 'schemaVersion']) ||
    value['schemaVersion'] !== 1 ||
    typeof value['installationId'] !== 'string' ||
    !/^[0-9a-f-]{36}$/u.test(value['installationId']) ||
    !Array.isArray(value['credentialAccounts'])
  ) {
    throw invalid('installation identity has unknown, missing, or invalid fields');
  }
  const refs = value['credentialAccounts']
    .map((candidate): CredentialRef => {
      if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) throw invalid('credential registry entry is not an object');
      const ref = candidate as Record<string, unknown>;
      if (
        JSON.stringify(Object.keys(ref).sort()) !== JSON.stringify(['account', 'service']) ||
        typeof ref['service'] !== 'string' ||
        typeof ref['account'] !== 'string' ||
        ref['service'].length < 1 ||
        ref['account'].length < 1 ||
        Buffer.byteLength(ref['service'], 'utf8') > 512 ||
        Buffer.byteLength(ref['account'], 'utf8') > 512
      ) {
        throw invalid('credential registry entry is malformed');
      }
      return { service: ref['service'], account: ref['account'] };
    })
    .sort(compare);
  if (refs.some((ref, index) => index > 0 && key(ref) === key(refs[index - 1]!))) throw invalid('credential registry contains a duplicate pair');
  return { installationId: value['installationId'], credentialAccounts: refs };
}

function mergeExpected(target: Map<string, ExpectedCredential>, next: ExpectedCredential): void {
  const existing = target.get(key(next));
  if (existing !== undefined && (existing.verification !== next.verification || existing.fingerprint !== next.fingerprint)) {
    if (existing.verification === 'PRESENCE') return;
    if (next.verification === 'PRESENCE') return;
    throw invalid(`credential ${next.service}/${next.account} has conflicting owners`);
  }
  if (existing === undefined || existing.verification === 'PRESENCE') target.set(key(next), next);
}

function canonicalBackupSecret(secret: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(secret)) return false;
  const decoded = Buffer.from(secret, 'base64url');
  return decoded.length === 32 && decoded.toString('base64url') === secret;
}

type ModelCredentialRow = { model_role: 'LLM' | 'EMBEDDING' | 'RERANKER'; credential_ref: string; credential_fingerprint: string };

function legacyModelCredentialRows(database: SqliteDatabase): ModelCredentialRow[] {
  const columns = new Set(database.all<{ name: string }>(`SELECT name FROM pragma_table_info('uc_cognition_model_profiles')`).map(({ name }) => name));
  const roleAware = columns.has('model_role');
  const singleRole = columns.has('processing_location');
  if (roleAware === singleRole || !columns.has('credential_ref') || !columns.has('credential_fingerprint')) {
    throw invalid('model credential schema is not one recognized historical contract');
  }
  return roleAware
    ? database.all<ModelCredentialRow>(
        `SELECT model_role, credential_ref, credential_fingerprint FROM uc_cognition_model_profiles
         WHERE credential_ref IS NOT NULL ORDER BY model_role, profile_id`,
      )
    : database.all<ModelCredentialRow>(
        `SELECT 'LLM' AS model_role, credential_ref, credential_fingerprint FROM uc_cognition_model_profiles
         WHERE credential_ref IS NOT NULL ORDER BY profile_id`,
      );
}

function legacyCredentialCleanupRows(database: SqliteDatabase): CredentialRef[] {
  const objects = database.all<{ type: string }>(`SELECT type FROM sqlite_schema WHERE name = 'uc_credential_cleanup_operations' ORDER BY type`);
  if (objects.length === 0) return [];
  if (objects.length !== 1 || objects[0]!.type !== 'table') throw invalid('credential cleanup owner is not one historical table');
  return database.all<CredentialRef>(
    `SELECT service, account FROM uc_credential_cleanup_operations
     WHERE status != 'COMPLETED' ORDER BY service, account`,
  );
}

function deriveLegacyCredentialInventory(input: {
  readonly dataDir: string;
  readonly identityPath: string;
  readonly database: SqliteDatabase;
  readonly hasBackupArchives: boolean;
}): {
  readonly installationId: string;
  readonly controlCenterPort: number;
  readonly expected: readonly ExpectedCredential[];
} {
  const identity = strictLegacyIdentity(input.identityPath);
  const installations = input.database.all<{ installation_id: string; control_center_port: number }>(
    'SELECT installation_id, control_center_port FROM app_installations ORDER BY installation_id',
  );
  if (installations.length !== 1 || installations[0]!.installation_id !== identity.installationId) {
    throw invalid('identity file and the unique database installation row do not match');
  }
  const expected = new Map<string, ExpectedCredential>();
  const bootstrap = legacyBootstrapCredentialAccount(input.dataDir);
  for (const service of [CONTROL_CENTER_BOOTSTRAP_SERVICE, CONNECTOR_BOOTSTRAP_SERVICE]) {
    mergeExpected(expected, { service, account: bootstrap, verification: 'BOOTSTRAP', fingerprint: null });
  }
  for (const row of input.database.all<{ agent_type: string; keychain_account: string; secret_hash: string }>(
    `SELECT registration.agent_type, binding.keychain_account, binding.secret_hash
     FROM uc_local_agent_bindings AS binding
     JOIN uc_agent_registrations AS registration ON registration.agent_registration_id = binding.agent_registration_id
     WHERE binding.status = 'active' ORDER BY registration.agent_type`,
  )) {
    if (row.keychain_account !== legacyAgentBindingCredentialAccount(input.dataDir, row.agent_type) || !/^sha256:[0-9a-f]{64}$/u.test(row.secret_hash))
      throw invalid(`active ${row.agent_type} binding is not canonically owned`);
    mergeExpected(expected, {
      service: AGENT_BINDING_CREDENTIAL_SERVICE,
      account: row.keychain_account,
      verification: 'BINDING',
      fingerprint: row.secret_hash,
    });
  }
  for (const row of legacyModelCredentialRows(input.database)) {
    if (!['LLM', 'EMBEDDING', 'RERANKER'].includes(row.model_role) || !/^sha256:[0-9a-f]{64}$/u.test(row.credential_fingerprint))
      throw invalid('model credential owner is malformed');
    mergeExpected(expected, {
      service: modelProfileCredentialService(row.model_role as 'LLM' | 'EMBEDDING' | 'RERANKER'),
      account: row.credential_ref,
      verification: 'MODEL',
      fingerprint: row.credential_fingerprint,
    });
  }
  for (const row of legacyCredentialCleanupRows(input.database)) mergeExpected(expected, { ...row, verification: 'PRESENCE', fingerprint: null });

  const backupRef = { service: BACKUP_KEY_SERVICE, account: BACKUP_KEY_ACCOUNT };
  const identityHasBackup = identity.credentialAccounts.some((ref) => key(ref) === key(backupRef));
  if (input.hasBackupArchives && !identityHasBackup) throw invalid('backup archives exist but the canonical backup key reference is absent');
  if (identityHasBackup) mergeExpected(expected, { ...backupRef, verification: 'BACKUP', fingerprint: null });

  const refs = [...expected.values()].sort(compare);
  if (JSON.stringify(identity.credentialAccounts) !== JSON.stringify(refs.map(({ service, account }) => ({ service, account })))) {
    throw invalid('installation identity registry does not exactly close over database and backup owners');
  }
  return Object.freeze({
    installationId: identity.installationId,
    controlCenterPort: installations[0]!.control_center_port,
    expected: Object.freeze(refs.map((ref) => Object.freeze({ ...ref }))),
  });
}

/** Derives the exact native credential references without asking the native owner for secret bytes. */
export function inventoryLegacyCredentialRefs(input: {
  readonly dataDir: string;
  readonly identityPath: string;
  readonly database: SqliteDatabase;
  readonly hasBackupArchives: boolean;
}): {
  readonly installationId: string;
  readonly controlCenterPort: number;
  readonly refs: readonly CredentialRef[];
} {
  const inventory = deriveLegacyCredentialInventory(input);
  return Object.freeze({
    installationId: inventory.installationId,
    controlCenterPort: inventory.controlCenterPort,
    refs: Object.freeze(inventory.expected.map(({ service, account }) => Object.freeze({ service, account }))),
  });
}

/** Closes the legacy identity, SQLite references, and native-secret denominator without persisting secret bytes. */
export async function censusLegacyCredentials(input: {
  readonly dataDir: string;
  readonly identityPath: string;
  readonly database: SqliteDatabase;
  readonly credentials: SecureCredentialStore;
  readonly hasBackupArchives: boolean;
}): Promise<{
  readonly installationId: string;
  readonly controlCenterPort: number;
  readonly refs: readonly CredentialRef[];
}> {
  const inventory = deriveLegacyCredentialInventory(input);
  for (const ref of inventory.expected) {
    const secret = await input.credentials.read(ref.service, ref.account);
    if (secret === null || secret.length === 0) throw invalid(`credential ${ref.service}/${ref.account} is absent`);
    if (ref.verification === 'BOOTSTRAP' && secret.length < 32) throw invalid('bootstrap credential is too short');
    if (ref.verification === 'BINDING' && `sha256:${createHash('sha256').update(secret, 'utf8').digest('hex')}` !== ref.fingerprint) {
      throw invalid('binding credential fingerprint differs');
    }
    if (ref.verification === 'MODEL' && `sha256:${createHash('sha256').update(secret, 'utf8').digest('hex')}` !== ref.fingerprint) {
      throw invalid('model credential fingerprint differs');
    }
    if (ref.verification === 'BACKUP' && !canonicalBackupSecret(secret)) throw invalid('backup key is not canonical 32-byte base64url');
  }
  return Object.freeze({
    installationId: inventory.installationId,
    controlCenterPort: inventory.controlCenterPort,
    refs: Object.freeze(inventory.expected.map(({ service, account }) => Object.freeze({ service, account }))),
  });
}
