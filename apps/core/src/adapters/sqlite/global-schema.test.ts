import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { SqliteCognitionRepository } from './cognition-repository.js';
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
    expect(createHash('sha256').update(
      readFileSync(join(defaultMigrationsDir, '0001_global_baseline.sql')),
    ).digest('hex')).toBe('825990b1e9af949f7d830655296af66a949b85b96d1563572fd6f5cc856a35a9');
    expect(basename(defaultMigrationsDir)).toBe('global-migrations');
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([1, 2]);
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([]);
    expect(database.get('SELECT * FROM sl_schema_metadata')).toMatchObject({
      metadata_id: 1,
      schema_family: GLOBAL_SCHEMA_FAMILY,
      payload_kind: GLOBAL_SCHEMA_PAYLOAD_KIND,
      schema_version: 2,
    });

    const ledger = database.all<{
      version: number;
      name: string;
      sha256: string;
    }>('SELECT version, name, sha256 FROM sl_schema_migrations ORDER BY version');
    expect(ledger).toEqual([1, 2].map((version) => {
      const name = `000${version}_${version === 1 ? 'global_baseline' : 'source_contract'}.sql`;
      return {
        version,
        name,
        sha256: createHash('sha256').update(readFileSync(join(defaultMigrationsDir, name))).digest('hex'),
      };
    }));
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

    const projectionClaimPlan = database.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN
       SELECT projection_kind, receipt_id
       FROM app_projection_work_receipts
       WHERE status = 'pending' AND due_at_ms <= ?
       ORDER BY due_at_ms, owner_watermark, receipt_id
       LIMIT ?`,
      1,
      100,
    ).map((row) => row.detail).join('\n');
    expect(projectionClaimPlan).toContain('app_projection_work_due');
    expect(projectionClaimPlan).not.toContain('USE TEMP B-TREE');
    expect(projectionClaimPlan).not.toMatch(/SCAN app_projection_work_receipts/);
  });

  it('upgrades an existing v1 database atomically without changing the published v1 migration', () => {
    const v1Directory = temporaryDirectory();
    copyFileSync(
      join(defaultMigrationsDir, '0001_global_baseline.sql'),
      join(v1Directory, '0001_global_baseline.sql'),
    );
    const path = join(temporaryDirectory(), 'sapilume.db');
    const database = databaseAt(path);
    expect(runMigrations(database, v1Directory)).toEqual([1]);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(
      `INSERT INTO se_sources
         (source_id, user_id, source_kind, stable_origin_key, source_generation,
          lifecycle_state, created_at_ms)
       VALUES ('source-1', 'user-1', 'FILE', ?, 1, 'ACTIVE', 1)`,
      Buffer.from('source-1'),
    );
    database.run(
      `INSERT INTO se_content_objects
         (content_id, sha256, byte_length, payload, created_at_ms)
       VALUES ('content-1', ?, 16, ?, 1)`,
      createHash('sha256').update('migration target').digest('hex'),
      Buffer.from('migration target'),
    );
    database.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, revision_seq, revision_kind, completeness,
          content_id, permission_generation_observed, deletion_generation_observed, committed_at_ms)
       VALUES ('source-revision-1', 'source-1', 1, 'FILE_IMPORTED', 'COMPLETE',
               'content-1', 0, 0, 1)`,
    );
    database.run(
      `INSERT INTO se_evidence
         (evidence_id, source_revision_id, role, fragment_ordinal, created_at_ms)
       VALUES ('evidence-1', 'source-revision-1', 'DOCUMENT', 0, 1)`,
    );
    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
       ) VALUES ('trigger-1', 'EXPLICIT_COMMAND', 0, 'migration-test', 1, 1)`,
    );
    database.run(
      `INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms
       ) VALUES ('operation-1', 'trigger-1', 'completed', 'sha256:migration', 1, 1, 1)`,
    );
    database.run(
      `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
       VALUES ('cognition-1', NULL, 'ACTIVE', 1)`,
    );
    database.run(
      `INSERT INTO cg_revisions (
         cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
         applicability_json, allowed_influence_json, temporal_validity, uncertainty,
         assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
       ) VALUES (
         'cognition-revision-1', 'cognition-1', 1, 'migration cognition', 'WorldClaim',
         '{}', '["RETRIEVAL"]', 'STANDING', 0.1,
         'AUTO_DERIVED', 'operation-1', 'ACTIVE', 1
       )`,
    );
    database.run(
      `UPDATE cg_cognitions SET current_revision_id = 'cognition-revision-1'
       WHERE cognition_id = 'cognition-1'`,
    );

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([2]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 2 });
    expect(database.all('SELECT version FROM sl_schema_migrations ORDER BY version')).toEqual([
      { version: 1 },
      { version: 2 },
    ]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'se_source_folders'"))
      .toEqual({ name: 'se_source_folders' });
    expect(database.get(
      `SELECT status, next_utf8_byte_offset, next_chunk_ordinal
       FROM se_exact_quote_index_work WHERE evidence_id = 'evidence-1'`,
    )).toEqual({ status: 'pending', next_utf8_byte_offset: 0, next_chunk_ordinal: 0 });
    expect(database.get('SELECT COUNT(*) AS count FROM se_exact_quote_documents'))
      .toEqual({ count: 0 });
    expect(database.get('SELECT watermark, active_head_count FROM cg_owner_state')).toEqual({
      watermark: 0,
      active_head_count: 1,
    });
    const expectedHeadDigest = createHash('sha256');
    for (const value of ['cognition-1', 'cognition-revision-1']) {
      const bytes = Buffer.from(value, 'utf8');
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32BE(bytes.byteLength);
      expectedHeadDigest.update(length).update(bytes);
    }
    expect(new SqliteCognitionRepository(database, new ReadModelStore(database)).cognitionHeadIdentity())
      .toEqual({
        watermark: 0,
        activeHeadCount: 1,
        currentHeadDigest: expectedHeadDigest.digest('hex'),
      });
    expect(database.get(
      `SELECT display_name, folder_id, observed_path_hint, organization_revision
       FROM se_source_organizations WHERE source_id = 'source-1'`,
    )).toEqual({
      display_name: null,
      folder_id: null,
      observed_path_hint: null,
      organization_revision: 1,
    });
  });

  it('rolls back the entire v2 migration when its final statement fails', () => {
    const v1Directory = temporaryDirectory();
    copyFileSync(
      join(defaultMigrationsDir, '0001_global_baseline.sql'),
      join(v1Directory, '0001_global_baseline.sql'),
    );
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, v1Directory);
    const brokenDirectory = temporaryDirectory();
    copyFileSync(
      join(defaultMigrationsDir, '0001_global_baseline.sql'),
      join(brokenDirectory, '0001_global_baseline.sql'),
    );
    writeFileSync(
      join(brokenDirectory, '0002_source_contract.sql'),
      `${readFileSync(join(defaultMigrationsDir, '0002_source_contract.sql'), 'utf8')}\nSELECT * FROM missing_fault_table;\n`,
    );

    expect(() => runMigrations(database, brokenDirectory)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 1 });
    expect(database.all('SELECT version FROM sl_schema_migrations')).toEqual([{ version: 1 }]);
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'se_source_folders'"))
      .toBeUndefined();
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
