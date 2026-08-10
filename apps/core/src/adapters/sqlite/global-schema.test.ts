import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import {
  GLOBAL_SCHEMA_FAMILY,
  GLOBAL_SCHEMA_PAYLOAD_KIND,
  SchemaFamilyError,
  runMigrations,
} from './migrations.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-schema-'));
  directories.push(directory);
  return directory;
}

function databaseAt(path: string): SqliteDatabase {
  const database = openDatabase(path, 1_000);
  databases.push(database);
  return database;
}

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('sapilume-global-v1 migration family', () => {
  it('creates one Project-free family and checksum ledger from a fresh database', () => {
    expect(basename(defaultMigrationsDir)).toBe('global-migrations');
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([1]);
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([]);
    expect(database.get('SELECT * FROM sl_schema_metadata')).toMatchObject({
      metadata_id: 1,
      schema_family: GLOBAL_SCHEMA_FAMILY,
      payload_kind: GLOBAL_SCHEMA_PAYLOAD_KIND,
      schema_version: 1,
    });

    const ledger = database.get<{
      version: number;
      name: string;
      sha256: string;
    }>('SELECT version, name, sha256 FROM sl_schema_migrations');
    expect(ledger).toEqual({
      version: 1,
      name: '0001_global_baseline.sql',
      sha256: createHash('sha256')
        .update(readFileSync(join(defaultMigrationsDir, '0001_global_baseline.sql')))
        .digest('hex'),
    });
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);

    const projectAuthority = database.get<{ count: number }>(`
      SELECT COUNT(*) AS count
      FROM sqlite_schema, pragma_table_info(sqlite_schema.name)
      WHERE sqlite_schema.type IN ('table', 'view')
        AND sqlite_schema.name NOT LIKE 'sqlite_%'
        AND (
          lower(pragma_table_info.name) IN ('project', 'project_id', 'project_ids')
          OR lower(pragma_table_info.name) LIKE '%_project_id'
          OR lower(pragma_table_info.name) LIKE '%_project_ids'
        )
    `)?.count;
    expect(projectAuthority).toBe(0);
    expect(
      database
        .all<{ name: string; notnull: number }>('PRAGMA table_info(cg_coverage_segments)')
        .find((column) => column.name === 'overlap_revision_refs_json'),
    ).toMatchObject({ notnull: 0 });
  });

  it('refuses a Project family before writing global metadata', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    database.exec(`CREATE TABLE uc_projects (project_id TEXT PRIMARY KEY)`);

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrowError(
      expect.objectContaining<Partial<SchemaFamilyError>>({ code: 'TEST_DATA_RESET_REQUIRED' }),
    );
    expect(
      database.get("SELECT name FROM sqlite_schema WHERE name = 'sl_schema_metadata'"),
    ).toBeUndefined();
  });

  it('refuses unknown, gapped, renamed or tampered ledgers', () => {
    const directory = temporaryDirectory();
    const database = databaseAt(join(directory, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);

    database.run(
      'UPDATE sl_schema_migrations SET name = ?, sha256 = ? WHERE version = 1',
      '0001_renamed.sql',
      '0'.repeat(64),
    );
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrowError(
      expect.objectContaining<Partial<SchemaFamilyError>>({ code: 'INCOMPATIBLE_SCHEMA_FAMILY' }),
    );

    const alternate = temporaryDirectory();
    writeFileSync(join(alternate, '0001_global_baseline.sql'), 'SELECT 1;\n');
    expect(() => runMigrations(database, alternate)).toThrowError(
      expect.objectContaining<Partial<SchemaFamilyError>>({ code: 'INCOMPATIBLE_SCHEMA_FAMILY' }),
    );
  });
});
