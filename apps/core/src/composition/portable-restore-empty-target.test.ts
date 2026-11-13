import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { createGlobalSchemaTestHarness, join } from '../test-support/global-schema-test-support.js';
import { openMigratedFixtureDatabase } from '../test-support/migrated-database-fixture.js';
import { defaultRestoreSchemaClassificationPath } from './paths.js';
import { inspectPortableRestoreTarget } from './portable-restore-empty-target.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

const operationId = 'restore-operation';
const classifications = JSON.parse(readFileSync(defaultRestoreSchemaClassificationPath, 'utf8')).objects as readonly {
  readonly objectName: string;
  readonly category: string;
  readonly predicate: string;
  readonly type: string;
}[];

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function isolateClassificationMutation(database: SqliteDatabase): void {
  database.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;');
  for (const { name } of database.all<{ name: string }>(`SELECT name FROM sqlite_schema WHERE type = 'trigger'`)) {
    database.exec(`DROP TRIGGER ${quoteIdentifier(name)}`);
  }
}

function insertStructuralRow(database: SqliteDatabase, table: string): void {
  const columns = database
    .all<{
      readonly hidden: number;
      readonly name: string;
      readonly notnull: number;
      readonly pk: number;
      readonly type: string;
    }>(`PRAGMA table_xinfo(${quoteIdentifier(table)})`)
    .filter(({ hidden }) => hidden === 0);
  let selected = columns.filter(({ notnull, pk }) => notnull === 1 || pk > 0);
  if (selected.length === 0) selected = columns.slice(0, 1);
  const values = selected.map(({ name, type }) => {
    if (/BLOB/u.test(type)) return Buffer.from(`${table}:${name}`, 'utf8');
    if (/INT/u.test(type)) return 1;
    if (/REAL|FLOA|DOUB/u.test(type)) return 0.5;
    return `${table}:${name}`;
  });
  database.run(
    `INSERT INTO ${quoteIdentifier(table)} (${selected.map(({ name }) => quoteIdentifier(name)).join(', ')}) VALUES (${selected.map(() => '?').join(', ')})`,
    ...values,
  );
}

function target() {
  const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'), openMigratedFixtureDatabase);
  database.run(`
    INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
    VALUES ('01234567-89ab-4cde-8fab-0123456789ab', NULL, 'bookmark', 7, 7)
  `);
  database.run(
    `
    INSERT INTO dl_portable_restore_operations (
      operation_id, user_id, archive_file_identity_json, preview_binding_digest,
      expected_store_revision, expected_active_pair_revision, target_empty_state_digest,
      target_restore_epoch, next_restore_epoch, state, created_at_ms, updated_at_ms
    ) VALUES (?, '01234567-89ab-4cde-8fab-0123456789ab', ?, ?, 0, 0, ?, 0, 1, 'PREVIEWED', 8, 8)
  `,
    operationId,
    JSON.stringify({ schema: 'PORTABLE_ARCHIVE_FILE_IDENTITY_V1' }),
    'a'.repeat(64),
    'b'.repeat(64),
  );
  return database;
}

describe('portable restore exact empty target', () => {
  it('accepts only the ephemeral bootstrap plus current-build seeds and the current restore operation', () => {
    const database = target();
    database.run('DELETE FROM dl_portable_restore_operations');
    const beforeOperation = inspectPortableRestoreTarget({ database, currentRestoreOperationId: null });
    database.run(
      `
      INSERT INTO dl_portable_restore_operations (
        operation_id, user_id, archive_file_identity_json, preview_binding_digest,
        expected_store_revision, expected_active_pair_revision, target_empty_state_digest,
        target_restore_epoch, next_restore_epoch, state, created_at_ms, updated_at_ms
      ) VALUES (?, '01234567-89ab-4cde-8fab-0123456789ab', ?, ?, 0, 0, ?, 0, 1, 'PREVIEWED', 8, 8)
    `,
      operationId,
      JSON.stringify({ schema: 'PORTABLE_ARCHIVE_FILE_IDENTITY_V1' }),
      'a'.repeat(64),
      'b'.repeat(64),
    );
    const first = inspectPortableRestoreTarget({ database, currentRestoreOperationId: operationId });
    const second = inspectPortableRestoreTarget({ database, currentRestoreOperationId: operationId });
    expect(second).toEqual(first);
    expect(first.targetEmptyDigest).toBe(beforeOperation.targetEmptyDigest);
    expect(first.targetEmptyDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.targetBootstrapDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.countsByCategory).toEqual({
      SEED_FROM_CURRENT_BUILD: 5,
      TARGET_EPHEMERAL_BOOTSTRAP_REPLACED_BY_ARCHIVE: 1,
      RESTORE: 30,
      BLOCK_IF_NONEMPTY: 66,
      REBUILD: 51,
      DISCARD_AS_DEVICE_LOCAL: 62,
    });
  });

  it('allows and accounts for rebuildable and device-local rows without treating them as canonical truth', () => {
    const database = target();
    const before = inspectPortableRestoreTarget({ database, currentRestoreOperationId: operationId });
    database.run(`INSERT INTO app_activity_log VALUES ('activity-1', 'LOCAL', 'test', '1', 'device local', 9)`);
    database.run(`INSERT INTO app_cognition_hive_cells (
      cognition_id, cognitive_revision_id, title, cognition_type,
      axial_q, axial_r, tile_q, tile_r, layout_version, row_updated_at_ms
    ) VALUES ('cognition-1', 'revision-1', 'Rebuildable', 'WorldClaim', 0, 0, 0, 0, 1, 9)`);
    const after = inspectPortableRestoreTarget({ database, currentRestoreOperationId: operationId });
    expect(after.discardedRows).toBe(before.discardedRows + 1);
    expect(after.rebuildableRows).toBe(before.rebuildableRows + 1);
    expect(after.targetEmptyDigest).toBe(before.targetEmptyDigest);
  });

  it('rejects a nonempty row in every target-empty RESTORE and BLOCK owner', () => {
    const database = target();
    database.run('DELETE FROM dl_portable_restore_operations');
    isolateClassificationMutation(database);
    const entries = classifications.filter(
      ({ category, predicate }) => (category === 'RESTORE' || category === 'BLOCK_IF_NONEMPTY') && predicate === 'TARGET_EMPTY',
    );
    for (const { objectName } of entries) {
      insertStructuralRow(database, objectName);
      expect(() => inspectPortableRestoreTarget({ database, currentRestoreOperationId: null }), objectName).toThrow();
      database.run(`DELETE FROM ${quoteIdentifier(objectName)}`);
    }
  });

  it('accepts and counts nonempty rows in every REBUILD and DISCARD owner', () => {
    const database = target();
    isolateClassificationMutation(database);
    const entries = classifications.filter(({ category }) => category === 'REBUILD' || category === 'DISCARD_AS_DEVICE_LOCAL');
    for (const { objectName, type } of entries) {
      if (type === 'fts-shadow') continue;
      const rows = database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(objectName)}`)?.count ?? 0;
      if (rows === 0) insertStructuralRow(database, objectName);
    }
    const expected = Object.fromEntries(
      ['REBUILD', 'DISCARD_AS_DEVICE_LOCAL'].map((category) => [
        category,
        classifications
          .filter((entry) => entry.category === category)
          .reduce(
            (sum, { objectName }) => sum + (database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(objectName)}`)?.count ?? 0),
            0,
          ),
      ]),
    );
    const result = inspectPortableRestoreTarget({ database, currentRestoreOperationId: operationId });
    expect(result.rebuildableRows).toBe(expected.REBUILD);
    expect(result.discardedRows).toBe(expected.DISCARD_AS_DEVICE_LOCAL);
  });

  const driftMutations: ReadonlyArray<readonly [string, (database: ReturnType<typeof target>) => void]> = [
    ['bootstrap locale', (database) => database.run(`UPDATE uc_users SET locale = 'en'`)],
    [
      'canonical Source',
      (database) => database.run(`INSERT INTO se_portable_origins VALUES (?, 'FILE', 'FILE', NULL, NULL, NULL, NULL, 'CANONICAL', 1)`, 'p'.repeat(43)),
    ],
    ['Agent authority', (database) => database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`)],
    ['DataUse generation', (database) => database.run(`UPDATE dl_data_use_generations SET current_generation = 1 WHERE use_kind = 'MODEL_PROCESSING'`)],
    ['Cognition watermark', (database) => database.run(`UPDATE cg_owner_state SET watermark = 1 WHERE owner_id = 1`)],
    ['model role activation', (database) => database.run(`UPDATE uc_model_role_activation SET activation_revision = 1 WHERE model_role = 'LLM'`)],
    ['foreign SQLite sequence', (database) => database.run(`INSERT INTO sqlite_sequence (name, seq) VALUES ('invented_owner', 1)`)],
    [
      'canonical SQLite sequence',
      (database) => {
        isolateClassificationMutation(database);
        insertStructuralRow(database, 'app_cognition_moc_nodes');
        database.run(`UPDATE sqlite_sequence SET seq = 0 WHERE name = 'app_cognition_moc_nodes'`);
      },
    ],
  ];
  it.each(driftMutations)('rejects %s drift', (_name, mutate) => {
    const database = target();
    mutate(database);
    expect(() => inspectPortableRestoreTarget({ database, currentRestoreOperationId: operationId })).toThrow();
  });

  it('never generalizes the current-operation exception to another restore row', () => {
    const database = target();
    database.run(
      `
      INSERT INTO dl_portable_restore_operations (
        operation_id, user_id, archive_file_identity_json, preview_binding_digest,
        expected_store_revision, expected_active_pair_revision, target_empty_state_digest,
        target_restore_epoch, next_restore_epoch, state, created_at_ms, updated_at_ms
      ) VALUES ('foreign-operation', '01234567-89ab-4cde-8fab-0123456789ab', ?, ?, 0, 0, ?, 0, 1, 'FAILED', 8, 8)
    `,
      JSON.stringify({ schema: 'PORTABLE_ARCHIVE_FILE_IDENTITY_V1' }),
      'c'.repeat(64),
      'd'.repeat(64),
    );
    expect(() => inspectPortableRestoreTarget({ database, currentRestoreOperationId: operationId })).toThrow();
  });
});
