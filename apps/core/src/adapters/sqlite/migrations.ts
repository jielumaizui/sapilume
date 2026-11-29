import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeRunKey } from '../../modules/agent-runtime/agent-runtime-identity.js';
import {
  canonicalModelDestinationJson,
  freezeModelDestination,
  MODEL_PROFILE_TIMEOUT_MS_DEFAULT,
  MODEL_PROFILE_TIMEOUT_MS_MAX,
  MODEL_PROFILE_TIMEOUT_MS_MIN,
} from '../../modules/user-control/user-control-contract.js';
import type { SqliteDatabase } from './database.js';
import { conversationCaptureLogicalIssue } from './source-conversation-capture-integrity.js';
import { prepareConversationCaptureBindings } from './source-conversation-capture-migration.js';

export type RuntimeMigrationDatabase = Pick<
  SqliteDatabase,
  'all' | 'get' | 'run' | 'exec' | 'transaction' | 'pragmaValue' | 'setForeignKeyEnforcement' | 'enableWriteAheadLog'
>;

export const GLOBAL_SCHEMA_FAMILY = 'sapilume-global-v1';
export const GLOBAL_SCHEMA_PAYLOAD_KIND = 'RUNTIME';

const MIGRATION_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;
const FOREIGN_KEY_REBUILD_DIRECTIVE = '-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF\n';

export type SchemaFamilyErrorCode = 'INCOMPATIBLE_SCHEMA_FAMILY' | 'TEST_DATA_RESET_REQUIRED';

export class SchemaFamilyError extends Error {
  constructor(
    readonly code: SchemaFamilyErrorCode,
    detail: string,
  ) {
    super(detail);
    this.name = 'SchemaFamilyError';
  }
}

interface MigrationFile {
  version: number;
  name: string;
  sha256: string;
  sql: string;
  foreignKeyRebuild: boolean;
}

interface SchemaMetadataRow {
  metadata_id: number;
  schema_family: string;
  payload_kind: string;
  schema_version: number;
}

interface MigrationLedgerRow {
  version: number;
  name: string;
  sha256: string;
}

interface LegacyModelProfileRow {
  profile_id: string;
  adapter_kind: string;
  endpoint_url: string;
  model_id: string;
  processing_location: string;
  credential_ref: string | null;
  credential_fingerprint: string | null;
  input_budget_tokens: number;
  output_budget_tokens: number;
  state: 'candidate' | 'verified' | 'active' | 'retired';
  generation: number;
  created_at_ms: number;
  updated_at_ms: number;
}

interface CanonicalLegacyModelProfile extends LegacyModelProfileRow {
  destinationJson: string;
  timeoutMs: number;
  migratedState: 'candidate' | 'retired';
  migratedGeneration: number;
  migratedUpdatedAtMs: number;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function migrationFiles(migrationsDir: string): MigrationFile[] {
  const migrations = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .map((name) => {
      const match = MIGRATION_NAME.exec(name);
      if (match?.[1] === undefined) {
        throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', `invalid migration name: ${name}`);
      }
      const bytes = readFileSync(join(migrationsDir, name));
      const sql = bytes.toString('utf8').replaceAll('\r\n', '\n').replaceAll('\r', '\n');
      const canonicalBytes = Buffer.from(sql, 'utf8');
      const directiveCount = sql.split(FOREIGN_KEY_REBUILD_DIRECTIVE).length - 1;
      if (directiveCount > 1 || (directiveCount === 1 && !sql.startsWith(FOREIGN_KEY_REBUILD_DIRECTIVE))) {
        throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', `invalid migration directive: ${name}`);
      }
      return {
        version: Number(match[1]),
        name,
        sha256: sha256(canonicalBytes),
        sql,
        foreignKeyRebuild: directiveCount === 1,
      };
    })
    .sort((left, right) => left.version - right.version);

  const versions = new Set<number>();
  for (const [index, migration] of migrations.entries()) {
    const expected = index + 1;
    if (migration.version !== expected || versions.has(migration.version)) {
      throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', `global migration ledger must be continuous at ${expected}`);
    }
    versions.add(migration.version);
  }
  if (migrations.length === 0) {
    throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', 'global migration family is empty');
  }
  return migrations;
}

function applicationObjects(db: RuntimeMigrationDatabase): string[] {
  return db
    .all<{ name: string }>(`
      SELECT name
      FROM sqlite_schema
      WHERE name NOT LIKE 'sqlite_%'
        AND type IN ('table', 'view', 'trigger', 'index')
      ORDER BY name
    `)
    .map((row) => row.name);
}

function hasRetiredScopeAuthority(db: RuntimeMigrationDatabase, objects: readonly string[]): boolean {
  if (objects.some((name) => /(^|_)projects?($|_)/i.test(name))) return true;
  const tables = db.all<{ name: string }>(`
    SELECT name FROM sqlite_schema
    WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
  `);
  return tables.some(({ name }) =>
    db.all<{ name: string }>(`SELECT name FROM pragma_table_info(?)`, name).some((column) => /(^|_)projects?($|_)/i.test(column.name)),
  );
}

function readMetadata(db: RuntimeMigrationDatabase, objects: readonly string[]): SchemaMetadataRow | null {
  const hasMetadata = objects.includes('sl_schema_metadata');
  const hasLedger = objects.includes('sl_schema_migrations');
  if (!hasMetadata && !hasLedger) {
    if (objects.length === 0) return null;
    throw new SchemaFamilyError(
      hasRetiredScopeAuthority(db, objects) ? 'TEST_DATA_RESET_REQUIRED' : 'INCOMPATIBLE_SCHEMA_FAMILY',
      hasRetiredScopeAuthority(db, objects)
        ? 'retired scoped test data requires an explicit reset plan'
        : 'database contains application objects without global family metadata',
    );
  }
  if (!hasMetadata || !hasLedger) {
    throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', 'global metadata and ledger must be paired');
  }
  const rows = db.all<SchemaMetadataRow>(`
    SELECT metadata_id, schema_family, payload_kind, schema_version
    FROM sl_schema_metadata
  `);
  if (rows.length !== 1) {
    throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', 'global schema metadata must have one row');
  }
  const metadata = rows[0]!;
  if (
    metadata.metadata_id !== 1 ||
    metadata.schema_family !== GLOBAL_SCHEMA_FAMILY ||
    metadata.payload_kind !== GLOBAL_SCHEMA_PAYLOAD_KIND ||
    !Number.isSafeInteger(metadata.schema_version) ||
    metadata.schema_version < 1
  ) {
    throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', 'unsupported schema family or payload kind');
  }
  return metadata;
}

function validateLedger(db: RuntimeMigrationDatabase, metadata: SchemaMetadataRow, available: readonly MigrationFile[]): Set<number> {
  const rows = db.all<MigrationLedgerRow>(`
    SELECT version, name, sha256
    FROM sl_schema_migrations
    ORDER BY version
  `);
  if (rows.length !== metadata.schema_version || metadata.schema_version > available.length) {
    throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', 'schema version and checksum ledger disagree');
  }
  for (const [index, row] of rows.entries()) {
    const expected = available[index];
    if (expected === undefined || row.version !== index + 1 || row.name !== expected.name || row.sha256 !== expected.sha256) {
      throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', `migration ${index + 1} name or checksum does not match this build`);
    }
  }
  return new Set(rows.map((row) => row.version));
}

function assertGlobalSchema(db: RuntimeMigrationDatabase, expectedVersion: number): void {
  const metadata = db.get<SchemaMetadataRow>(`
    SELECT metadata_id, schema_family, payload_kind, schema_version
    FROM sl_schema_metadata
  `);
  if (
    metadata?.metadata_id !== 1 ||
    metadata.schema_family !== GLOBAL_SCHEMA_FAMILY ||
    metadata.payload_kind !== GLOBAL_SCHEMA_PAYLOAD_KIND ||
    metadata.schema_version !== expectedVersion
  ) {
    throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', 'migration did not publish canonical metadata');
  }
  // The table-valued PRAGMA finalizes its internal full-schema check when the
  // cursor is exhausted, instead of retaining that program until JS collection.
  const violations = db.all<Record<string, unknown>>('SELECT * FROM pragma_foreign_key_check');
  if (violations.length > 0) {
    throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', `foreign key invariant failed after migration ${expectedVersion}`);
  }
}

function legacyModelProfileTimeout(db: RuntimeMigrationDatabase): number {
  const row = db.get<{ value_json: string }>(
    `SELECT value_json FROM app_configuration_values
     WHERE key = 'cognition.model.timeout_ms'`,
  );
  if (row === undefined) return MODEL_PROFILE_TIMEOUT_MS_DEFAULT;
  try {
    const value: unknown = JSON.parse(row.value_json);
    return Number.isInteger(value) && Number(value) >= MODEL_PROFILE_TIMEOUT_MS_MIN && Number(value) <= MODEL_PROFILE_TIMEOUT_MS_MAX
      ? Number(value)
      : MODEL_PROFILE_TIMEOUT_MS_DEFAULT;
  } catch {
    return MODEL_PROFILE_TIMEOUT_MS_DEFAULT;
  }
}

/**
 * Migration 0014 is immutable and deliberately contains no second URL
 * parser. Before its table rebuild, retain every legacy REMOTE row that the
 * current canonical WHATWG owner can prove. The rows are republished inside
 * the same migration transaction after the SQL-only subset has run, so a
 * crash can expose neither a deleted profile nor an unledgered intermediate.
 */
function captureCanonicalLegacyModelProfiles(db: RuntimeMigrationDatabase): readonly CanonicalLegacyModelProfile[] {
  const timeoutMs = legacyModelProfileTimeout(db);
  const observedAtMs = Date.now();
  return db
    .all<LegacyModelProfileRow>(
      `SELECT profile_id, adapter_kind, endpoint_url, model_id, processing_location,
              credential_ref, credential_fingerprint, input_budget_tokens,
              output_budget_tokens, state, generation, created_at_ms, updated_at_ms
       FROM uc_cognition_model_profiles
       WHERE processing_location = 'REMOTE'
       ORDER BY profile_id`,
    )
    .flatMap((row) => {
      const destination = freezeModelDestination(row.endpoint_url);
      if (destination === null) return [];
      const mustReverify = row.state === 'verified' || row.state === 'active';
      return [
        {
          ...row,
          destinationJson: canonicalModelDestinationJson(destination),
          timeoutMs,
          migratedState: row.state === 'retired' ? 'retired' : 'candidate',
          migratedGeneration: mustReverify ? row.generation + 1 : row.generation,
          migratedUpdatedAtMs: mustReverify ? Math.max(row.updated_at_ms, observedAtMs) : row.updated_at_ms,
        },
      ];
    });
}

function publishCanonicalLegacyModelProfiles(db: RuntimeMigrationDatabase, profiles: readonly CanonicalLegacyModelProfile[]): void {
  for (const profile of profiles) {
    db.run(
      `INSERT INTO uc_cognition_model_profiles (
         profile_id, model_role, adapter_kind, endpoint_url, model_id,
         destination_json, credential_ref, credential_fingerprint,
         input_budget_tokens, output_budget_tokens, timeout_ms,
         capability_fingerprint, state, generation, created_at_ms, updated_at_ms
       ) VALUES (?, 'LLM', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
       ON CONFLICT(profile_id) DO UPDATE SET
         model_role = excluded.model_role,
         adapter_kind = excluded.adapter_kind,
         endpoint_url = excluded.endpoint_url,
         model_id = excluded.model_id,
         destination_json = excluded.destination_json,
         credential_ref = excluded.credential_ref,
         credential_fingerprint = excluded.credential_fingerprint,
         input_budget_tokens = excluded.input_budget_tokens,
         output_budget_tokens = excluded.output_budget_tokens,
         timeout_ms = excluded.timeout_ms,
         capability_fingerprint = NULL,
         state = excluded.state,
         generation = excluded.generation,
         created_at_ms = excluded.created_at_ms,
         updated_at_ms = excluded.updated_at_ms`,
      profile.profile_id,
      profile.adapter_kind,
      profile.endpoint_url,
      profile.model_id,
      profile.destinationJson,
      profile.credential_ref,
      profile.credential_fingerprint,
      profile.input_budget_tokens,
      profile.output_budget_tokens,
      profile.timeoutMs,
      profile.migratedState,
      profile.migratedGeneration,
      profile.created_at_ms,
      profile.migratedUpdatedAtMs,
    );
    db.run(
      `DELETE FROM uc_credential_cleanup_operations
       WHERE cleanup_id = ? AND service = 'com.sapilume.cognition-model.llm'
         AND account IS ? AND owner_kind = 'MODEL_PROFILE' AND owner_id = ?
         AND status = 'PENDING' AND attempt_count = 0`,
      `migration-0014:${profile.profile_id}`,
      profile.credential_ref,
      profile.profile_id,
    );
  }
}

function publishP3NativeRunKeys(db: RuntimeMigrationDatabase): void {
  type LegacyRunIdentity = {
    run_id: string;
    restore_epoch: number;
    agent_registration_id: string;
    connector_installation_id: string;
    native_session_id: string;
    native_turn_id: string;
  };
  db.exec(`CREATE TEMP TABLE p3_native_run_keys (
    run_id TEXT PRIMARY KEY,
    run_key TEXT NOT NULL
  )`);
  let afterRunId = '';
  for (;;) {
    const rows = db.all<LegacyRunIdentity>(
      `SELECT run_id, restore_epoch, agent_registration_id, connector_installation_id,
              native_session_id, native_turn_id
       FROM ar_run_coordination_records
       WHERE run_key = 'legacy:' || run_id AND run_id > ?
         AND length(agent_registration_id) > 0
         AND length(connector_installation_id) > 0
         AND length(native_session_id) > 0
         AND length(native_turn_id) > 0
       ORDER BY run_id LIMIT 500`,
      afterRunId,
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      db.run(
        'INSERT INTO p3_native_run_keys (run_id, run_key) VALUES (?, ?)',
        row.run_id,
        nativeRunKey({
          restoreEpoch: row.restore_epoch,
          agentRegistrationId: row.agent_registration_id,
          connectorInstallationId: row.connector_installation_id,
          nativeSessionId: row.native_session_id,
          nativeTurnId: row.native_turn_id,
        }),
      );
    }
    afterRunId = rows.at(-1)!.run_id;
  }
  db.run(
    `UPDATE ar_run_coordination_records
     SET run_key = (SELECT candidate.run_key FROM p3_native_run_keys AS candidate WHERE candidate.run_id = ar_run_coordination_records.run_id)
     WHERE run_id IN (
       SELECT candidate.run_id
       FROM p3_native_run_keys AS candidate
       JOIN (
         SELECT run_key FROM p3_native_run_keys GROUP BY run_key HAVING COUNT(*) = 1
       ) AS unique_key USING (run_key)
     )`,
  );
  db.exec('DROP TABLE p3_native_run_keys');
}

/** Highest version in the one active global family; restore compatibility gate. */
export function highestAvailableMigrationVersion(migrationsDir: string): number {
  return migrationFiles(migrationsDir).at(-1)!.version;
}

/** Candidate-file preview only. This does not validate an installed database's ledger. */
export function previewRuntimeMigrations(migrationsDir: string, fromVersion: number) {
  const available = migrationFiles(migrationsDir);
  const targetVersion = available.at(-1)!.version;
  if (!Number.isSafeInteger(fromVersion) || fromVersion < 0 || fromVersion > targetVersion) {
    throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', 'migration preview cannot downgrade or accept an invalid source version');
  }
  return {
    schemaFamily: GLOBAL_SCHEMA_FAMILY,
    fromVersion,
    targetVersion,
    checksumConvention: 'RUNTIME_LEDGER_NORMALIZED_UTF8_LF' as const,
    steps: available
      .filter(({ version }) => version > fromVersion)
      .map(({ version, name, sha256, foreignKeyRebuild }) => ({
        fromVersion: version - 1,
        toVersion: version,
        name,
        sha256,
        foreignKeyRebuild,
      })),
  };
}

/** Read-only family/checksum validation for authenticated pre-migration backup inventory. */
export function validatedRuntimeSchemaVersion(db: RuntimeMigrationDatabase, migrationsDir: string): number {
  const metadata = readMetadata(db, applicationObjects(db));
  if (metadata === null) throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', 'runtime backup cannot contain an empty database');
  validateLedger(db, metadata, migrationFiles(migrationsDir));
  return metadata.schema_version;
}

/**
 * Probes family and the immutable name/checksum ledger before the first write.
 * Retired schema families are never migrated in place. Each accepted global
 * migration is then applied and recorded in one transaction.
 */
export function runMigrations(db: RuntimeMigrationDatabase, migrationsDir: string): number[] {
  const available = migrationFiles(migrationsDir);
  const objects = applicationObjects(db);
  const metadata = readMetadata(db, objects);
  const applied = metadata === null ? new Set<number>() : validateLedger(db, metadata, available);
  if (metadata !== null && metadata.schema_version >= 64) {
    // A no-op boot validates family/ledger above and capture semantics below.
    // Full FK validation remains mandatory before and after an actual migration.
    if (available.at(-1)!.version > metadata.schema_version) assertGlobalSchema(db, metadata.schema_version);
    const issue = conversationCaptureLogicalIssue(db);
    if (issue !== null) throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', issue);
  }

  // WAL is a persistent database change, so it happens only after the family
  // probe and checksum verification have accepted the target.
  db.enableWriteAheadLog();

  const appliedNow: number[] = [];
  for (const migration of available) {
    if (applied.has(migration.version)) continue;
    if (migration.version !== applied.size + 1) {
      throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', 'forward migration sequence is not continuous');
    }
    const apply = (): void =>
      db.transaction(() => {
        const canonicalLegacyModelProfiles = migration.version === 14 ? captureCanonicalLegacyModelProfiles(db) : [];
        if (migration.version === 64) prepareConversationCaptureBindings(db);
        db.exec(migration.sql);
        if (migration.version === 14) publishCanonicalLegacyModelProfiles(db, canonicalLegacyModelProfiles);
        if (migration.version === 34) publishP3NativeRunKeys(db);
        assertGlobalSchema(db, migration.version);
        if (migration.version === 64 || migration.version === 66) {
          const issue = conversationCaptureLogicalIssue(db);
          if (issue !== null) throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', issue);
        }
        db.run(
          `INSERT INTO sl_schema_migrations (version, name, sha256, applied_at_ms)
         VALUES (?, ?, ?, ?)`,
          migration.version,
          migration.name,
          migration.sha256,
          Date.now(),
        );
      });
    if (migration.foreignKeyRebuild) {
      if (db.pragmaValue<number>('foreign_keys') !== 1) {
        throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', 'schema rebuild requires foreign key enforcement');
      }
      const legacyAlterTable = db.pragmaValue<number>('legacy_alter_table') === 1;
      db.setForeignKeyEnforcement(false);
      try {
        apply();
      } finally {
        try {
          db.exec(`PRAGMA legacy_alter_table = ${legacyAlterTable ? 'ON' : 'OFF'}`);
        } finally {
          db.setForeignKeyEnforcement(true);
        }
      }
      assertGlobalSchema(db, migration.version);
    } else {
      apply();
    }
    applied.add(migration.version);
    appliedNow.push(migration.version);
  }
  // Migration scans leave clean pages cached before the runtime owners start.
  // Release them only after a real upgrade; preserve the normal cache budget.
  if (appliedNow.length > 0) db.exec('PRAGMA shrink_memory');
  return appliedNow;
}
