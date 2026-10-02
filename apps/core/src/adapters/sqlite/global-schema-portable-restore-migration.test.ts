import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  copyFileSync,
  createGlobalSchemaTestHarness,
  defaultMigrationsDir,
  join,
  readFileSync,
  runMigrations,
  writeFileSync,
  type SqliteDatabase,
} from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

const rebuiltOwnerTables = ['se_sources', 'se_source_revisions', 'se_evidence', 'cg_revisions', 'cg_relations', 'cg_topics'] as const;

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

type OwnerColumns = ReadonlyMap<string, readonly { name: string; pk: number }[]>;

function rebuiltOwnerColumns(database: SqliteDatabase): OwnerColumns {
  return new Map(rebuiltOwnerTables.map((table) => [table, database.all<{ name: string; pk: number }>(`PRAGMA table_info(${quoteIdentifier(table)})`)]));
}

function snapshotRebuiltOwners(database: SqliteDatabase, ownerColumns: OwnerColumns): Map<string, unknown[]> {
  return new Map(
    rebuiltOwnerTables.map((table) => {
      const columns = ownerColumns.get(table) ?? [];
      const projection = columns.map(({ name }) => quoteIdentifier(name)).join(', ');
      const primaryKey = columns
        .filter(({ pk }) => pk > 0)
        .sort((left, right) => left.pk - right.pk)
        .map(({ name }) => quoteIdentifier(name));
      expect(primaryKey.length, `${table} must have a stable primary key`).toBeGreaterThan(0);
      return [table, database.all(`SELECT ${projection} FROM ${quoteIdentifier(table)} ORDER BY ${primaryKey.join(', ')}`)];
    }),
  );
}

function snapshotDependentSchemaObjects(database: SqliteDatabase): unknown[] {
  return database
    .all<{ name: string; sql: string; tblName: string; type: string }>(`
    SELECT type, name, tbl_name AS tblName, sql
    FROM sqlite_schema
    WHERE type IN ('index', 'trigger')
      AND sql IS NOT NULL
    ORDER BY type, name
  `)
    .filter(({ sql }) => rebuiltOwnerTables.some((table) => new RegExp(`\\b${table}\\b`, 'u').test(sql)));
}

function snapshotOwnerIndexes(database: SqliteDatabase): Map<string, unknown[]> {
  return new Map(
    rebuiltOwnerTables.map((table) => [
      table,
      database
        .all<{ name: string; origin: string; partial: number; unique: number }>(`PRAGMA index_list(${quoteIdentifier(table)})`)
        .map((index) => ({
          ...index,
          columns: database
            .all<{ name: string; seqno: number }>(`PRAGMA index_info(${quoteIdentifier(index.name)})`)
            .map(({ name, seqno }) => ({ name, seqno })),
        }))
        .sort((left, right) => left.name.localeCompare(right.name)),
    ]),
  );
}

function migrationDirectoryThrough(version: number): string {
  const directory = temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((candidate) => Number(candidate.slice(0, 4)) <= version)) {
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  }
  return directory;
}

function seedNativeOwners(database: SqliteDatabase): void {
  database.exec(`
    INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
    VALUES ('user-1', 'en', 'done', 1, 1);
    INSERT INTO se_sources (
      source_id, user_id, source_kind, stable_origin_key, source_generation, lifecycle_state, created_at_ms
    ) VALUES ('source-1', 'user-1', 'FILE', X'01', 1, 'ACTIVE', 1);
    INSERT INTO se_source_revisions (
      source_revision_id, source_id, revision_seq, revision_kind, completeness,
      permission_generation_observed, deletion_generation_observed, committed_at_ms
    ) VALUES ('source-revision-1', 'source-1', 1, 'FILE_IMPORTED', 'COMPLETE', 0, 0, 1);
    INSERT INTO se_evidence (
      evidence_id, source_revision_id, role, fragment_ordinal, created_at_ms
    ) VALUES ('evidence-1', 'source-revision-1', 'DOCUMENT', 0, 1);
    INSERT INTO cg_triggers (
      trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
    ) VALUES ('trigger-1', 'EXPLICIT_COMMAND', 0, 'restore-migration-test', 1, 1);
    INSERT INTO cg_operations (
      operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms
    ) VALUES ('operation-1', 'trigger-1', 'completed', 'sha256:restore-migration', 1, 1, 1);
    INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
    VALUES ('cognition-1', NULL, 'ACTIVE', 1);
    INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
    VALUES ('cognition-2', NULL, 'ACTIVE', 1);
    INSERT INTO cg_revisions (
      cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
      applicability_json, allowed_influence_json, temporal_validity, uncertainty,
      assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
    ) VALUES
      ('cognition-revision-1', 'cognition-1', 1, 'first', 'WorldClaim', '{}', '[]',
       'STANDING', 0.1, 'AUTO_DERIVED', 'operation-1', 'ACTIVE', 1),
      ('cognition-revision-2', 'cognition-2', 1, 'second', 'WorldClaim', '{}', '[]',
       'STANDING', 0.1, 'AUTO_DERIVED', 'operation-1', 'ACTIVE', 1);
    UPDATE cg_cognitions SET current_revision_id = 'cognition-revision-1' WHERE cognition_id = 'cognition-1';
    UPDATE cg_cognitions SET current_revision_id = 'cognition-revision-2' WHERE cognition_id = 'cognition-2';
    INSERT INTO cg_admission_decisions (
      admission_decision_id, operation_id, decision, reason_code,
      result_cognition_id, result_revision_id, created_at_ms
    ) VALUES ('decision-1', 'operation-1', 'ACCEPT', 'RESTORE_MIGRATION_FIXTURE',
      'cognition-1', 'cognition-revision-1', 1);
    INSERT INTO cg_relations (
      relation_id, from_revision_id, to_revision_id, relation_type,
      admission_decision_id, created_by_operation_id, lifecycle_state, created_at_ms
    ) VALUES ('relation-1', 'cognition-revision-1', 'cognition-revision-2', 'SUPPORTS',
      'decision-1', 'operation-1', 'ACTIVE', 1);
    INSERT INTO cg_topics (
      topic_id, display_name, state, suggested_by_operation_id, created_at_ms, updated_at_ms
    ) VALUES ('topic-1', 'Native topic', 'SUGGESTED', 'operation-1', 1, 1);
  `);
}

describe('portable restore schema migration', () => {
  it('treats CRLF checkout bytes as the same canonical migration family', () => {
    const migrations = temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir)) {
      const canonical = readFileSync(join(defaultMigrationsDir, name), 'utf8').replaceAll('\r\n', '\n').replaceAll('\r', '\n');
      writeFileSync(join(migrations, name), canonical.replaceAll('\n', '\r\n'));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));

    expect(runMigrations(database, defaultMigrationsDir)).toHaveLength(59);
    expect(runMigrations(database, migrations)).toEqual([]);
    expect(database.pragmaValue<number>('foreign_keys')).toBe(1);
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);
  });

  it('preserves every rebuilt native owner and enables portable provenance without fake operations', () => {
    const migrations = migrationDirectoryThrough(30);
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, migrations)).toHaveLength(30);
    seedNativeOwners(database);
    const nativeColumns = rebuiltOwnerColumns(database);
    const nativeRowsBefore = snapshotRebuiltOwners(database, nativeColumns);
    const dependentSchemaBefore = snapshotDependentSchemaObjects(database);
    const ownerIndexesBefore = snapshotOwnerIndexes(database);
    copyFileSync(join(defaultMigrationsDir, '0031_portable_restore.sql'), join(migrations, '0031_portable_restore.sql'));

    expect(runMigrations(database, migrations)).toEqual([31]);
    expect(database.pragmaValue<number>('foreign_keys')).toBe(1);
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);
    expect(snapshotRebuiltOwners(database, nativeColumns)).toEqual(nativeRowsBefore);
    expect(snapshotDependentSchemaObjects(database)).toEqual(dependentSchemaBefore);
    expect(snapshotOwnerIndexes(database)).toEqual(ownerIndexesBefore);
    expect(database.get(`SELECT source_id, portable_origin_id FROM se_sources`)).toEqual({
      source_id: 'source-1',
      portable_origin_id: null,
    });
    expect(database.get(`SELECT source_revision_id, origin, portable_origin_id FROM se_source_revisions`)).toEqual({
      source_revision_id: 'source-revision-1',
      origin: 'LIVE',
      portable_origin_id: null,
    });
    expect(database.get(`SELECT evidence_id, portable_origin_id FROM se_evidence`)).toEqual({
      evidence_id: 'evidence-1',
      portable_origin_id: null,
    });
    expect(database.all(`SELECT cognitive_revision_id, portable_origin_id FROM cg_revisions ORDER BY cognitive_revision_id`)).toEqual([
      { cognitive_revision_id: 'cognition-revision-1', portable_origin_id: null },
      { cognitive_revision_id: 'cognition-revision-2', portable_origin_id: null },
    ]);
    expect(database.get(`SELECT relation_id, portable_origin_id FROM cg_relations`)).toEqual({
      relation_id: 'relation-1',
      portable_origin_id: null,
    });
    expect(database.get(`SELECT topic_id, portable_origin_id FROM cg_topics`)).toEqual({
      topic_id: 'topic-1',
      portable_origin_id: null,
    });

    const sourceOrigin = 's'.repeat(43);
    const cognitionOrigin = 'c'.repeat(43);
    database.run(
      `INSERT INTO se_portable_origins (
      portable_origin_id, origin_class, source_kind, fidelity, exported_at_ms
    ) VALUES (?, 'FILE', 'FILE', 'CANONICAL', 2)`,
      sourceOrigin,
    );
    database.run(
      `INSERT INTO se_portable_origins (
      portable_origin_id, origin_class, fidelity, exported_at_ms
    ) VALUES (?, 'COGNITION_DERIVATION', 'CANONICAL', 2)`,
      cognitionOrigin,
    );
    database.run(
      `INSERT INTO se_sources (
      source_id, user_id, source_kind, stable_origin_key, portable_origin_id,
      source_generation, lifecycle_state, created_at_ms
    ) VALUES ('portable-source', 'user-1', 'FILE', X'02', ?, 1, 'ACTIVE', 2)`,
      sourceOrigin,
    );
    database.run(
      `INSERT INTO se_source_revisions (
      source_revision_id, source_id, parent_source_revision_id, revision_seq,
      revision_kind, completeness, content_id, cwd_hint, native_turn_id,
      portable_origin_id, permission_generation_observed, deletion_generation_observed,
      occurred_at_ms, captured_at_ms, committed_at_ms, origin
    ) VALUES (
      'portable-source-revision', 'portable-source', NULL, 1, 'FILE_IMPORTED', 'COMPLETE', NULL,
      NULL, NULL, ?, 0, 0, NULL, NULL, 2, 'PORTABLE_RESTORE'
    )`,
      sourceOrigin,
    );
    database.run(
      `INSERT INTO se_evidence (
      evidence_id, source_revision_id, role, fragment_ordinal, agent_registration_id,
      portable_origin_id, created_at_ms
    ) VALUES ('portable-evidence', 'portable-source-revision', 'DOCUMENT', 0, NULL, ?, 2)`,
      sourceOrigin,
    );
    database.run(`INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
      VALUES ('portable-cognition-1', NULL, 'ACTIVE', 2)`);
    database.run(`INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
      VALUES ('portable-cognition-2', NULL, 'ACTIVE', 2)`);
    database.run(
      `INSERT INTO cg_revisions (
      cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
      applicability_json, allowed_influence_json, temporal_validity, effective_from_ms,
      expires_at_ms, uncertainty, assertion_status, created_by_operation_id,
      portable_origin_id, lifecycle_state, created_at_ms
    ) VALUES (
      'portable-revision-1', 'portable-cognition-1', 1, 'portable first', 'WorldClaim', '{}', '[]',
      'STANDING', NULL, NULL, 0.1, 'AUTO_DERIVED', NULL, ?, 'ACTIVE', 2
    )`,
      cognitionOrigin,
    );
    database.run(
      `INSERT INTO cg_revisions (
      cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
      applicability_json, allowed_influence_json, temporal_validity, effective_from_ms,
      expires_at_ms, uncertainty, assertion_status, created_by_operation_id,
      portable_origin_id, lifecycle_state, created_at_ms
    ) VALUES (
      'portable-revision-2', 'portable-cognition-2', 1, 'portable second', 'WorldClaim', '{}', '[]',
      'STANDING', NULL, NULL, 0.1, 'AUTO_DERIVED', NULL, ?, 'ACTIVE', 2
    )`,
      cognitionOrigin,
    );
    database.run(
      `INSERT INTO cg_relations (
      relation_id, from_revision_id, to_revision_id, relation_type,
      admission_decision_id, created_by_operation_id, portable_origin_id,
      explanation, lifecycle_state, created_at_ms
    ) VALUES (
      'portable-relation', 'portable-revision-1', 'portable-revision-2', 'SUPPORTS',
      NULL, NULL, ?, NULL, 'ACTIVE', 2
    )`,
      cognitionOrigin,
    );
    database.run(
      `INSERT INTO cg_topics (
      topic_id, display_name, state, suggested_by_operation_id, portable_origin_id,
      authorized_by_user_id, created_at_ms, updated_at_ms
    ) VALUES ('portable-topic', 'Portable topic', 'CONFIRMED', NULL, ?, 'user-1', 2, 2)`,
      cognitionOrigin,
    );

    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_operations`)?.count).toBe(1);
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);
    expect(() => database.run(`UPDATE se_source_revisions SET cwd_hint = '/native' WHERE source_revision_id = 'portable-source-revision'`)).toThrow();
    expect(() => database.run(`UPDATE cg_revisions SET created_by_operation_id = 'operation-1' WHERE cognitive_revision_id = 'portable-revision-1'`)).toThrow();
    expect(() => database.run(`UPDATE cg_relations SET created_by_operation_id = 'operation-1' WHERE relation_id = 'portable-relation'`)).toThrow();
  });

  it('rolls back migration 0031 and restores foreign keys when its rebuild directive is missing', () => {
    const migrations = migrationDirectoryThrough(30);
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, migrations);
    seedNativeOwners(database);
    const migration = readFileSync(join(defaultMigrationsDir, '0031_portable_restore.sql'), 'utf8');
    writeFileSync(join(migrations, '0031_portable_restore.sql'), migration.replace('-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF\n', ''));

    expect(() => runMigrations(database, migrations)).toThrow();
    expect(database.pragmaValue<number>('foreign_keys')).toBe(1);
    expect(database.get(`SELECT MAX(version) AS version FROM sl_schema_migrations`)).toEqual({ version: 30 });
    expect(database.get(`SELECT schema_version FROM sl_schema_metadata WHERE metadata_id = 1`)).toEqual({
      schema_version: 30,
    });
    expect(database.get(`SELECT name FROM sqlite_master WHERE name = 'se_portable_origins'`)).toBeUndefined();
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);
    expect(database.get(`SELECT source_id FROM se_sources`)).toEqual({ source_id: 'source-1' });
  });
});
