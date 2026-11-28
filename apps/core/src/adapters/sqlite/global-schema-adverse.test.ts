import { afterEach, describe, expect, it } from 'vitest';
import { stableOriginKey } from '../../modules/source-evidence/source-evidence-values.js';
import {
  copyFileSync,
  createGlobalSchemaTestHarness,
  createHash,
  defaultMigrationsDir,
  join,
  readFileSync,
  runMigrations,
  type SchemaFamilyError,
  type SqliteDatabase,
  writeFileSync,
} from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, databaseAtVersion2, databaseAtVersion3, seedRun, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('sapilume-global-v1 adverse migrations', () => {
  it('rolls back the entire v2 migration when its final statement fails', () => {
    const v1Directory = temporaryDirectory();
    copyFileSync(join(defaultMigrationsDir, '0001_global_baseline.sql'), join(v1Directory, '0001_global_baseline.sql'));
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, v1Directory);
    const brokenDirectory = temporaryDirectory();
    copyFileSync(join(defaultMigrationsDir, '0001_global_baseline.sql'), join(brokenDirectory, '0001_global_baseline.sql'));
    writeFileSync(
      join(brokenDirectory, '0002_source_contract.sql'),
      `${readFileSync(join(defaultMigrationsDir, '0002_source_contract.sql'), 'utf8')}\nSELECT * FROM missing_fault_table;\n`,
    );

    expect(() => runMigrations(database, brokenDirectory)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 1 });
    expect(database.all('SELECT version FROM sl_schema_migrations')).toEqual([{ version: 1 }]);
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'se_source_folders'")).toBeUndefined();
  });

  it('backfills one text representation per FILE revision from receipt facts', () => {
    const v8Directory = temporaryDirectory();
    for (const name of [
      '0001_global_baseline.sql',
      '0002_source_contract.sql',
      '0003_cognition_context_contract.sql',
      '0004_projection_hive_cache_contract.sql',
      '0005_web_discovery_contract.sql',
      '0006_garden_summary_contract.sql',
      '0007_cognition_batch_head_contract.sql',
      '0008_data_use_scope_v2_contract.sql',
    ]) {
      copyFileSync(join(defaultMigrationsDir, name), join(v8Directory, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v8Directory)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const seedFileRevision = (input: {
      sourceId: string;
      revisionId: string;
      contentId: string;
      canonical: string;
      originalSha256: string | null;
      deletedAtMs: number | null;
    }) => {
      const canonicalSha256 = createHash('sha256').update(input.canonical, 'utf8').digest('hex');
      database.run(
        `INSERT INTO se_sources
           (source_id, user_id, source_kind, stable_origin_key, source_generation,
            lifecycle_state, created_at_ms)
         VALUES (?, 'user-1', 'FILE', ?, 1, ?, 1)`,
        input.sourceId,
        Buffer.from(input.sourceId),
        input.deletedAtMs === null ? 'ACTIVE' : 'CONTENT_REMOVED',
      );
      database.run(
        `INSERT INTO se_content_objects
           (content_id, sha256, byte_length, payload, created_at_ms, removed_at_ms)
         VALUES (?, ?, ?, ?, 1, ?)`,
        input.contentId,
        canonicalSha256,
        Buffer.byteLength(input.canonical, 'utf8'),
        input.deletedAtMs === null ? Buffer.from(input.canonical, 'utf8') : null,
        input.deletedAtMs,
      );
      database.run(
        `INSERT INTO se_source_revisions
           (source_revision_id, source_id, revision_seq, revision_kind, completeness,
            content_id, permission_generation_observed, deletion_generation_observed, committed_at_ms)
         VALUES (?, ?, 1, 'FILE_IMPORTED', 'COMPLETE', ?, 0, 0, 10)`,
        input.revisionId,
        input.sourceId,
        input.contentId,
      );
      database.run(
        `INSERT INTO se_evidence
           (evidence_id, source_revision_id, role, fragment_ordinal, created_at_ms)
         VALUES ('evidence-' || ?, ?, 'DOCUMENT', 0, 10)`,
        input.revisionId,
        input.revisionId,
      );
      database.run(
        `INSERT INTO se_evidence_spans
           (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte,
            quote_sha256, line_start, line_end, created_at_ms)
         VALUES ('span-' || ?, 'evidence-' || ?, 0, ?, ?, 1, 1, 10)`,
        input.revisionId,
        input.revisionId,
        Buffer.byteLength(input.canonical, 'utf8'),
        canonicalSha256,
      );
      database.run(
        `INSERT INTO se_import_receipts (
           import_request_id, user_id, source_id, source_revision_id,
           expected_source_revision_id, evidence_id, primary_evidence_span_id,
           file_origin_id, import_mode, original_sha256, canonical_sha256,
           distillation_operation_id, terminal_result, created_at_ms,
           completed_at_ms, source_deleted_at_ms
         ) VALUES ('import-' || ?, 'user-1', ?, ?, NULL, 'evidence-' || ?, 'span-' || ?,
                   'origin-' || ?, 'IMPORT_ONLY', ?, ?, NULL, NULL, 10, NULL, ?)`,
        input.revisionId,
        input.sourceId,
        input.revisionId,
        input.revisionId,
        input.revisionId,
        input.revisionId,
        input.originalSha256,
        input.deletedAtMs === null ? canonicalSha256 : null,
        input.deletedAtMs,
      );
    };
    // IDENTITY: the original bytes equal the canonical bytes.
    seedFileRevision({
      sourceId: 'source-plain',
      revisionId: 'revision-plain',
      contentId: 'content-plain',
      canonical: 'plain body',
      originalSha256: createHash('sha256').update('plain body', 'utf8').digest('hex'),
      deletedAtMs: null,
    });
    // BOM stripped: the receipt original hash covers the three extra BOM bytes.
    seedFileRevision({
      sourceId: 'source-bom',
      revisionId: 'revision-bom',
      contentId: 'content-bom',
      canonical: 'bom body',
      originalSha256: createHash('sha256')
        .update(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('bom body', 'utf8')]))
        .digest('hex'),
      deletedAtMs: null,
    });
    // Content removed: the receipt hashes were erased by the deletion.
    seedFileRevision({
      sourceId: 'source-gone',
      revisionId: 'revision-gone',
      contentId: 'content-gone',
      canonical: 'gone',
      originalSha256: null,
      deletedAtMs: 20,
    });
    database.run(
      `INSERT INTO se_sources
         (source_id, user_id, source_kind, stable_origin_key, origin_agent_id,
          connector_installation_id, native_session_id, source_generation,
          lifecycle_state, created_at_ms)
       VALUES ('source-chat', 'user-1', 'AGENT_CONVERSATION', ?, 'agent-1',
               'installation-1', 'session-1', 1, 'ACTIVE', 1)`,
      stableOriginKey('AGENT_CONVERSATION', ['agent-1', 'installation-1', 'session-1']),
    );
    database.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, revision_seq, revision_kind, completeness,
          permission_generation_observed, deletion_generation_observed, committed_at_ms)
       VALUES ('revision-chat', 'source-chat', 1, 'USER_PROMPT_SUBMITTED', 'COMPLETE', 1, 0, 10)`,
    );

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
      48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);

    const representations = database.all<{
      source_revision_id: string;
      parser_id: string;
      parser_version: number;
      input_byte_length: number;
      input_sha256: string;
      output_content_object_id: string;
      output_sha256: string;
      warnings_json: string;
      created_at_ms: number;
    }>(`SELECT source_revision_id, parser_id, parser_version, input_byte_length,
               input_sha256, output_content_object_id, output_sha256, warnings_json, created_at_ms
        FROM se_source_representations ORDER BY source_revision_id`);
    expect(representations).toEqual([
      {
        source_revision_id: 'revision-bom',
        parser_id: 'text',
        parser_version: 1,
        input_byte_length: Buffer.byteLength('bom body', 'utf8') + 3,
        input_sha256: createHash('sha256')
          .update(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('bom body', 'utf8')]))
          .digest('hex'),
        output_content_object_id: 'content-bom',
        output_sha256: createHash('sha256').update('bom body', 'utf8').digest('hex'),
        warnings_json: '["UTF8_BOM_STRIPPED"]',
        created_at_ms: 10,
      },
      {
        source_revision_id: 'revision-gone',
        parser_id: 'text',
        parser_version: 1,
        input_byte_length: 4,
        input_sha256: createHash('sha256').update('gone', 'utf8').digest('hex'),
        output_content_object_id: 'content-gone',
        output_sha256: createHash('sha256').update('gone', 'utf8').digest('hex'),
        warnings_json: '[]',
        created_at_ms: 10,
      },
      {
        source_revision_id: 'revision-plain',
        parser_id: 'text',
        parser_version: 1,
        input_byte_length: 10,
        input_sha256: createHash('sha256').update('plain body', 'utf8').digest('hex'),
        output_content_object_id: 'content-plain',
        output_sha256: createHash('sha256').update('plain body', 'utf8').digest('hex'),
        warnings_json: '[]',
        created_at_ms: 10,
      },
    ]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('refuses to backfill a representation for a FILE revision without an import receipt', () => {
    const v8Directory = temporaryDirectory();
    for (const name of [
      '0001_global_baseline.sql',
      '0002_source_contract.sql',
      '0003_cognition_context_contract.sql',
      '0004_projection_hive_cache_contract.sql',
      '0005_web_discovery_contract.sql',
      '0006_garden_summary_contract.sql',
      '0007_cognition_batch_head_contract.sql',
      '0008_data_use_scope_v2_contract.sql',
    ]) {
      copyFileSync(join(defaultMigrationsDir, name), join(v8Directory, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v8Directory)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(
      `INSERT INTO se_sources
         (source_id, user_id, source_kind, stable_origin_key, source_generation,
          lifecycle_state, created_at_ms)
       VALUES ('source-orphan', 'user-1', 'FILE', ?, 1, 'ACTIVE', 1)`,
      Buffer.from('source-orphan'),
    );
    database.run(
      `INSERT INTO se_content_objects
         (content_id, sha256, byte_length, payload, created_at_ms)
       VALUES ('content-orphan', ?, 6, ?, 1)`,
      createHash('sha256').update('orphan', 'utf8').digest('hex'),
      Buffer.from('orphan', 'utf8'),
    );
    database.run(
      `INSERT INTO se_source_revisions
         (source_revision_id, source_id, revision_seq, revision_kind, completeness,
          content_id, permission_generation_observed, deletion_generation_observed, committed_at_ms)
       VALUES ('revision-orphan', 'source-orphan', 1, 'FILE_IMPORTED', 'COMPLETE',
               'content-orphan', 0, 0, 10)`,
    );

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 8 });
    expect(database.get(`SELECT name FROM sqlite_schema WHERE name = 'se_source_representations'`)).toBeUndefined();
  });

  it.each([
    {
      name: 'duplicate delivery truth',
      expectedRows: 2,
      insert: (database: SqliteDatabase) => {
        seedRun(database, 'run-1', 'turn-1');
        database.run(
          `INSERT INTO ar_context_delivery_results
             (delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms)
           VALUES ('delivery-1', 'run-1', 'INDEX_STALE', NULL, 1, 1),
                  ('delivery-2', 'run-1', 'REJECTED', NULL, 2, 2)`,
        );
      },
    },
    {
      name: 'impossible outcome and pack pairing',
      expectedRows: 1,
      insert: (database: SqliteDatabase) => {
        seedRun(database, 'run-1', 'turn-1');
        database.run(
          `INSERT INTO ar_context_delivery_results
             (delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms)
           VALUES ('delivery-1', 'run-1', 'PREPARED', NULL, 1, 1)`,
        );
      },
    },
  ])('keeps schema v2 when migration finds $name', ({ expectedRows, insert }) => {
    const database = databaseAtVersion2();
    insert(database);

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 2 });
    expect(database.all('SELECT version FROM sl_schema_migrations ORDER BY version')).toEqual([{ version: 1 }, { version: 2 }]);
    expect(database.get('SELECT COUNT(*) AS count FROM ar_context_delivery_results')).toEqual({ count: expectedRows });
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'cg_topics'")).toBeUndefined();
  });

  it('rolls back every v3 change when the migration final statement fails', () => {
    const database = databaseAtVersion2();
    seedRun(database, 'timeout-run', 'timeout-turn');
    database.run(
      `INSERT INTO ar_context_delivery_results
         (delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms)
       VALUES ('timeout-delivery', 'timeout-run', 'TIMEOUT', NULL, 1, 1)`,
    );
    const brokenDirectory = temporaryDirectory();
    for (const name of ['0001_global_baseline.sql', '0002_source_contract.sql', '0003_cognition_context_contract.sql']) {
      copyFileSync(join(defaultMigrationsDir, name), join(brokenDirectory, name));
    }
    writeFileSync(
      join(brokenDirectory, '0003_cognition_context_contract.sql'),
      `${readFileSync(join(defaultMigrationsDir, '0003_cognition_context_contract.sql'), 'utf8')}\nSELECT * FROM missing_fault_table;\n`,
    );

    expect(() => runMigrations(database, brokenDirectory)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 2 });
    expect(database.all('SELECT version FROM sl_schema_migrations ORDER BY version')).toEqual([{ version: 1 }, { version: 2 }]);
    expect(database.get(`SELECT outcome FROM ar_context_delivery_results WHERE delivery_id = 'timeout-delivery'`)).toEqual({ outcome: 'TIMEOUT' });
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'cg_topics'")).toBeUndefined();
  });

  it('rolls back the v4 derived rebuild and leaves the v3 projection intact on failure', () => {
    const database = databaseAtVersion3();
    database.run(
      `INSERT INTO app_cognition_hive_cells (
         cognition_id, cognitive_revision_id, title, cognition_type,
         axial_q, axial_r, tile_q, tile_r, layout_version, row_updated_at_ms
       ) VALUES ('old-cell', 'old-revision', 'old title', 'WorldClaim', 7, -3, 0, -1, 1, 9)`,
    );
    database.run(
      `INSERT INTO app_projection_work_receipts (
         projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
         status, due_at_ms, created_at_ms
       ) VALUES ('HIVE', 'old-receipt', 'COGNITION', 'old-cell', 1, 'done', 0, 0)`,
    );
    const brokenDirectory = temporaryDirectory();
    for (const name of [
      '0001_global_baseline.sql',
      '0002_source_contract.sql',
      '0003_cognition_context_contract.sql',
      '0004_projection_hive_cache_contract.sql',
    ]) {
      copyFileSync(join(defaultMigrationsDir, name), join(brokenDirectory, name));
    }
    writeFileSync(
      join(brokenDirectory, '0004_projection_hive_cache_contract.sql'),
      `${readFileSync(join(defaultMigrationsDir, '0004_projection_hive_cache_contract.sql'), 'utf8')}\nSELECT * FROM missing_fault_table;\n`,
    );

    expect(() => runMigrations(database, brokenDirectory)).toThrow();
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 3 });
    expect(database.all('SELECT version FROM sl_schema_migrations ORDER BY version')).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
    expect(
      database.get(
        `SELECT cognition_id, cognitive_revision_id, axial_q, axial_r
       FROM app_cognition_hive_cells WHERE cognition_id = 'old-cell'`,
      ),
    ).toEqual({ cognition_id: 'old-cell', cognitive_revision_id: 'old-revision', axial_q: 7, axial_r: -3 });
    expect(database.get(`SELECT receipt_id, status FROM app_projection_work_receipts WHERE receipt_id = 'old-receipt'`)).toEqual({
      receipt_id: 'old-receipt',
      status: 'done',
    });
    expect(database.all<{ name: string }>('PRAGMA table_info(app_cognition_hive_cells)').some((column) => column.name === 'position_seq')).toBe(false);
    expect(database.get(`SELECT name FROM sqlite_schema WHERE name = 'dl_owner_generation_watermarks'`)).toBeUndefined();
  });

  it('refuses a Project family before writing global metadata', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    database.exec(`CREATE TABLE uc_projects (project_id TEXT PRIMARY KEY)`);

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrowError(
      expect.objectContaining<Partial<SchemaFamilyError>>({ code: 'TEST_DATA_RESET_REQUIRED' }),
    );
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'sl_schema_metadata'")).toBeUndefined();
  });

  it('refuses unknown, gapped, renamed or tampered ledgers', () => {
    const directory = temporaryDirectory();
    const database = databaseAt(join(directory, 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);

    database.run('UPDATE sl_schema_migrations SET name = ?, sha256 = ? WHERE version = 1', '0001_renamed.sql', '0'.repeat(64));
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrowError(
      expect.objectContaining<Partial<SchemaFamilyError>>({ code: 'INCOMPATIBLE_SCHEMA_FAMILY' }),
    );

    const alternate = temporaryDirectory();
    writeFileSync(join(alternate, '0001_global_baseline.sql'), 'SELECT 1;\n');
    expect(() => runMigrations(database, alternate)).toThrowError(expect.objectContaining<Partial<SchemaFamilyError>>({ code: 'INCOMPATIBLE_SCHEMA_FAMILY' }));
  });
});
