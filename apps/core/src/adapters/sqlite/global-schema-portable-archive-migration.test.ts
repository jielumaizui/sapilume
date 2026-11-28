import { copyFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('portable archive operation schema', () => {
  it('upgrades 0067 receipts atomically with only a current-read index and retains them after a failed publication', () => {
    const directory = temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 67)) {
      copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'portable-current-upgrade.db'));
    expect(runMigrations(database, directory)).toHaveLength(67);
    database.run(`INSERT INTO uc_users VALUES ('portable-user', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO dl_portable_archive_operations
      (operation_id,user_id,state,format_version,completed_items,total_items,completed_bytes,total_bytes,
       cleanup_state,created_at_ms,expires_at_ms,updated_at_ms)
      VALUES ('retained','portable-user','REQUESTED',1,0,0,0,0,'PENDING',1,100,1)`);
    const before = database.all('SELECT * FROM dl_portable_archive_operations');
    database.exec(`CREATE TRIGGER reject_current_publication BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version=68 BEGIN SELECT RAISE(ABORT,'synthetic current index failure'); END`);
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic current index failure');
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 67 });
    expect(database.all("SELECT name FROM sqlite_schema WHERE name='dl_portable_archive_operations_current'")).toEqual([]);
    expect(database.all('SELECT * FROM dl_portable_archive_operations')).toEqual(before);
    database.exec('DROP TRIGGER reject_current_publication');
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([68, 69, 70, 71, 72, 73, 74, 75]);
    expect(database.all('SELECT * FROM dl_portable_archive_operations')).toEqual(before);
    expect(
      database.all<{ name: string; desc: number }>(
        `SELECT name, "desc" FROM pragma_index_xinfo('dl_portable_archive_operations_current') WHERE key=1 ORDER BY seqno`,
      ),
    ).toEqual([
      { name: 'user_id', desc: 0 },
      { name: 'created_at_ms', desc: 1 },
      { name: 'operation_id', desc: 1 },
    ]);
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('freezes 0029 as the only durable portable operation and pin owner', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, defaultMigrationsDir)).toHaveLength(75);

    expect(
      database.all<{ name: string; type: string; notnull: number; pk: number }>(
        `SELECT name, type, "notnull", pk FROM pragma_table_info('dl_portable_archive_operations') ORDER BY cid`,
      ),
    ).toEqual(
      [
        ['operation_id', 'TEXT', 0, 1],
        ['user_id', 'TEXT', 1, 0],
        ['state', 'TEXT', 1, 0],
        ['cut_descriptor_scj1', 'BLOB', 0, 0],
        ['cut_descriptor_sha256', 'TEXT', 0, 0],
        ['scratch_leaf_token', 'TEXT', 0, 0],
        ['snapshot_identity_scj1', 'BLOB', 0, 0],
        ['format_version', 'INTEGER', 1, 0],
        ['target_parent_identity_scj1', 'BLOB', 0, 0],
        ['target_leaf_name', 'TEXT', 0, 0],
        ['target_path_token', 'TEXT', 0, 0],
        ['staging_identity_scj1', 'BLOB', 0, 0],
        ['published_identity_scj1', 'BLOB', 0, 0],
        ['expected_sha256', 'TEXT', 0, 0],
        ['expected_bytes', 'INTEGER', 0, 0],
        ['published_sha256', 'TEXT', 0, 0],
        ['published_bytes', 'INTEGER', 0, 0],
        ['completed_items', 'INTEGER', 1, 0],
        ['total_items', 'INTEGER', 1, 0],
        ['completed_bytes', 'INTEGER', 1, 0],
        ['total_bytes', 'INTEGER', 1, 0],
        ['cleanup_state', 'TEXT', 1, 0],
        ['failure_reason', 'TEXT', 0, 0],
        ['created_at_ms', 'INTEGER', 1, 0],
        ['expires_at_ms', 'INTEGER', 1, 0],
        ['updated_at_ms', 'INTEGER', 1, 0],
        ['completed_at_ms', 'INTEGER', 0, 0],
      ].map(([name, type, notnull, pk]) => ({ name, type, notnull, pk })),
    );
    expect(
      database.all<{ name: string; type: string; notnull: number; pk: number }>(
        `SELECT name, type, "notnull", pk FROM pragma_table_info('dl_portable_content_pins') ORDER BY cid`,
      ),
    ).toEqual([
      { name: 'operation_id', type: 'TEXT', notnull: 1, pk: 1 },
      { name: 'content_id', type: 'TEXT', notnull: 1, pk: 2 },
      { name: 'content_sha256', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'expected_bytes', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'pin_generation', type: 'INTEGER', notnull: 1, pk: 0 },
    ]);

    const operationSchema = database.get<{ sql: string }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'dl_portable_archive_operations'`,
    )?.sql;
    expect(operationSchema).toContain("cleanup_state TEXT NOT NULL CHECK (cleanup_state IN ('PENDING', 'RELEASED', 'CLEANUP_PENDING'))");
    expect(operationSchema).toContain('CHECK (completed_items <= total_items AND completed_bytes <= total_bytes)');
    expect(operationSchema).toContain("CHECK (state <> 'FAILED' OR failure_reason IS NOT NULL)");

    database.run(`INSERT INTO uc_users VALUES ('portable-user', 'en', 'done', 1, 1)`);
    expect(() =>
      database.run(`
      INSERT INTO dl_portable_archive_operations (
        operation_id, user_id, state, format_version,
        completed_items, total_items, completed_bytes, total_bytes,
        cleanup_state, created_at_ms, expires_at_ms, updated_at_ms
      ) VALUES ('portable-operation', 'portable-user', 'NOT_A_STATE', 1, 0, 0, 0, 0, 'PENDING', 1, 2, 1)
    `),
    ).toThrow();
    expect(() =>
      database.run(`
      INSERT INTO dl_portable_archive_operations (
        operation_id, user_id, state, format_version, target_leaf_name,
        completed_items, total_items, completed_bytes, total_bytes,
        cleanup_state, created_at_ms, expires_at_ms, updated_at_ms
      ) VALUES ('partial-target', 'portable-user', 'REQUESTED', 1, 'archive.sappa', 0, 0, 0, 0, 'PENDING', 1, 2, 1)
    `),
    ).toThrow();
    expect(() =>
      database.run(`
      INSERT INTO dl_portable_archive_operations (
        operation_id, user_id, state, cut_descriptor_scj1, format_version,
        completed_items, total_items, completed_bytes, total_bytes,
        cleanup_state, created_at_ms, expires_at_ms, updated_at_ms
      ) VALUES ('partial-cut', 'portable-user', 'REQUESTED', X'01', 1, 0, 0, 0, 0, 'PENDING', 1, 2, 1)
    `),
    ).toThrow();
    expect(() =>
      database.run(`
      INSERT INTO dl_portable_archive_operations (
        operation_id, user_id, state, format_version, expected_sha256,
        completed_items, total_items, completed_bytes, total_bytes,
        cleanup_state, created_at_ms, expires_at_ms, updated_at_ms
      ) VALUES ('partial-expected', 'portable-user', 'REQUESTED', 1, '${'a'.repeat(64)}', 0, 0, 0, 0, 'PENDING', 1, 2, 1)
    `),
    ).toThrow();
    expect(() =>
      database.run(`
      INSERT INTO dl_portable_archive_operations (
        operation_id, user_id, state, format_version, published_identity_scj1,
        completed_items, total_items, completed_bytes, total_bytes,
        cleanup_state, created_at_ms, expires_at_ms, updated_at_ms
      ) VALUES ('partial-published', 'portable-user', 'REQUESTED', 1, X'01', 0, 0, 0, 0, 'PENDING', 1, 2, 1)
    `),
    ).toThrow();
    expect(() =>
      database.run(`
      INSERT INTO dl_portable_archive_operations (
        operation_id, user_id, state, format_version, completed_items, total_items, completed_bytes, total_bytes,
        cleanup_state, failure_reason, created_at_ms, expires_at_ms, updated_at_ms
      ) VALUES ('missing-failure', 'portable-user', 'FAILED', 1, 1, 0, 0, 0, 'PENDING', NULL, 1, 2, 1)
    `),
    ).toThrow();
    expect(() =>
      database.run(`
      INSERT INTO dl_portable_content_pins (
        operation_id, content_id, content_sha256, expected_bytes, pin_generation
      ) VALUES ('unknown-operation', 'content-1', '${'a'.repeat(64)}', 0, 1)
    `),
    ).toThrow();
  });

  it('keeps recovery and pin cursors index-ordered without a temporary sort', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    runMigrations(database, defaultMigrationsDir);

    const recoveryPlan = database
      .all<{ detail: string }>(
        `
      EXPLAIN QUERY PLAN
      SELECT operation_id
      FROM dl_portable_archive_operations AS operation INDEXED BY dl_portable_archive_operations_recovery_cursor
      WHERE (
        state IN ('REQUESTED', 'PREPARING_CUT', 'ENCRYPTING', 'VERIFYING', 'PUBLISH_INTENT', 'PUBLISHING', 'CLEANUP_PENDING')
        OR (state = 'CUT_READY' AND expires_at_ms <= ?)
        OR (state IN ('CANCELLED', 'FAILED', 'EXPIRED') AND cleanup_state <> 'RELEASED')
      )
        AND updated_at_ms < ?
        AND (updated_at_ms, operation_id) > (?, ?)
      ORDER BY updated_at_ms ASC, operation_id ASC
      LIMIT ?
    `,
        100,
        100,
        0,
        '',
        128,
      )
      .map((row) => row.detail);
    expect(recoveryPlan.join('\n')).toContain('dl_portable_archive_operations_recovery_cursor');
    expect(recoveryPlan.join('\n')).not.toContain('USE TEMP B-TREE');

    const pinPlan = database
      .all<{ detail: string }>(
        `
      EXPLAIN QUERY PLAN
      SELECT content_id, content_sha256, expected_bytes, pin_generation
      FROM dl_portable_content_pins
      WHERE operation_id = ? AND content_id > ? COLLATE BINARY
      ORDER BY content_id COLLATE BINARY ASC
      LIMIT ?
    `,
        'portable-operation',
        '',
        1_000,
      )
      .map((row) => row.detail);
    expect(pinPlan.join('\n')).toMatch(/SEARCH dl_portable_content_pins USING (?:COVERING )?INDEX/u);
    expect(pinPlan.join('\n')).not.toContain('USE TEMP B-TREE');
  });
});
