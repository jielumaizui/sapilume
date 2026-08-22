import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SqliteDatabase } from './database.js';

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

function applicationObjects(db: SqliteDatabase): string[] {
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

function hasRetiredScopeAuthority(db: SqliteDatabase, objects: readonly string[]): boolean {
  if (objects.some((name) => /(^|_)projects?($|_)/i.test(name))) return true;
  const tables = db.all<{ name: string }>(`
    SELECT name FROM sqlite_schema
    WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
  `);
  return tables.some(({ name }) =>
    db.all<{ name: string }>(`SELECT name FROM pragma_table_info(?)`, name).some((column) => /(^|_)projects?($|_)/i.test(column.name)),
  );
}

function readMetadata(db: SqliteDatabase, objects: readonly string[]): SchemaMetadataRow | null {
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

function validateLedger(db: SqliteDatabase, metadata: SchemaMetadataRow, available: readonly MigrationFile[]): Set<number> {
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

function assertGlobalSchema(db: SqliteDatabase, expectedVersion: number): void {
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
  const violations = db.all<Record<string, unknown>>('PRAGMA foreign_key_check');
  if (violations.length > 0) {
    throw new SchemaFamilyError('INCOMPATIBLE_SCHEMA_FAMILY', `foreign key invariant failed after migration ${expectedVersion}`);
  }
}

/** Highest version in the one active global family; restore compatibility gate. */
export function highestAvailableMigrationVersion(migrationsDir: string): number {
  return migrationFiles(migrationsDir).at(-1)!.version;
}

/**
 * Probes family and the immutable name/checksum ledger before the first write.
 * Retired schema families are never migrated in place. Each accepted global
 * migration is then applied and recorded in one transaction.
 */
export function runMigrations(db: SqliteDatabase, migrationsDir: string): number[] {
  const available = migrationFiles(migrationsDir);
  const objects = applicationObjects(db);
  const metadata = readMetadata(db, objects);
  const applied = metadata === null ? new Set<number>() : validateLedger(db, metadata, available);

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
        db.exec(migration.sql);
        assertGlobalSchema(db, migration.version);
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
      db.setForeignKeyEnforcement(false);
      try {
        apply();
      } finally {
        db.setForeignKeyEnforcement(true);
      }
      assertGlobalSchema(db, migration.version);
    } else {
      apply();
    }
    applied.add(migration.version);
    appliedNow.push(migration.version);
  }
  return appliedNow;
}
