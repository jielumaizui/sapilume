import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
const { databaseAt, temporaryDirectory } = harness;
afterEach(harness.cleanup);

describe('migration 0021 Cognition quality and MOC projections', () => {
  it('installs stable keyset identities and indexed node-local MOC reads', () => {
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, defaultMigrationsDir)).toHaveLength(75);

    const columns = (table: string): string[] => database.all<{ name: string }>(`PRAGMA table_info(${table})`).map((column) => column.name);
    const indexes = (table: string): string[] => database.all<{ name: string }>(`PRAGMA index_list(${table})`).map((index) => index.name);
    const plan = (sql: string): string[] => {
      let rows: { detail: string }[] = [];
      expect(() => {
        rows = database.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`);
      }).not.toThrow();
      return rows.map((row) => row.detail);
    };

    expect(columns('app_cognition_moc_nodes')).toContain('page_seq');
    expect(columns('app_cognition_moc_nodes')).toContain('direct_cognition_count');
    expect(columns('app_cognition_moc_edges')).toContain('edge_seq');
    expect(columns('app_cognition_moc_memberships')).toContain('membership_seq');
    expect(indexes('app_cognition_moc_nodes')).not.toContain('app_cognition_moc_nodes_page');
    expect(indexes('app_cognition_moc_edges')).toEqual(expect.arrayContaining(['app_cognition_moc_edges_parent', 'app_cognition_moc_edges_child']));
    expect(indexes('app_cognition_moc_memberships')).toContain('app_cognition_moc_memberships_node');
    expect(indexes('cg_relations')).toContain('cg_quality_relations_unresolved_conflict');
    expect(indexes('cg_revisions')).toContain('cg_quality_revisions_temporal_review');
    expect(indexes('cg_operations')).toContain('cg_quality_operations_consolidation_failure');

    expect(plan('SELECT node_id FROM app_cognition_moc_nodes WHERE page_seq > 0 AND page_seq <= 99 ' + 'ORDER BY page_seq LIMIT 51')).toContain(
      'SEARCH app_cognition_moc_nodes USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)',
    );
    expect(
      plan(
        'SELECT cognition_id FROM app_cognition_moc_memberships INDEXED BY ' +
          "app_cognition_moc_memberships_node WHERE node_kind='TOPIC' AND node_id='topic-1' " +
          'AND membership_seq > 0 AND membership_seq <= 99 ORDER BY membership_seq LIMIT 51',
      ).some((detail) => detail.includes('app_cognition_moc_memberships_node')),
    ).toBe(true);
    expect(
      plan(
        `SELECT issue_id FROM app_needs_attention INDEXED BY app_needs_attention_page
       WHERE state='open' AND active_from_ms <= 1 AND updated_at_ms <= 1
       ORDER BY updated_at_ms DESC, issue_id DESC LIMIT 21`,
      ),
    ).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    expect(
      plan(
        `SELECT relation_id FROM cg_relations INDEXED BY cg_quality_relations_unresolved_conflict
       WHERE lifecycle_state='ACTIVE' AND relation_type='CONTRADICTS'
         AND relation_id > '' ORDER BY relation_id LIMIT 201`,
      ).some((detail) => detail.includes('cg_quality_relations_unresolved_conflict')),
    ).toBe(true);
    expect(
      plan(
        `SELECT cognition_id FROM cg_revisions INDEXED BY cg_quality_revisions_temporal_review
       WHERE lifecycle_state='ACTIVE' AND expires_at_ms IS NOT NULL
         AND cognition_id > '' ORDER BY cognition_id LIMIT 201`,
      ).some((detail) => detail.includes('cg_quality_revisions_temporal_review')),
    ).toBe(true);
    for (const [index, column] of [
      ['app_cognition_moc_edges_parent', 'parent_collection_id'],
      ['app_cognition_moc_edges_child', 'child_collection_id'],
    ] as const) {
      expect(
        plan(
          `SELECT edge_seq FROM app_cognition_moc_edges INDEXED BY ${index} ` +
            `WHERE ${column}='collection-1' AND edge_seq > 0 AND edge_seq <= 99 ` +
            'ORDER BY edge_seq LIMIT 51',
        ).some((detail) => detail.includes(index)),
      ).toBe(true);
    }
  });

  it('backfills organization as content-free work and installs immutable quality facts', () => {
    const v20 = temporaryDirectory();
    for (const name of readdirSync(defaultMigrationsDir).filter((entry) => entry.endsWith('.sql') && entry.slice(0, 4) <= '0020')) {
      copyFileSync(join(defaultMigrationsDir, name), join(v20, name));
    }
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    expect(runMigrations(database, v20)).toHaveLength(20);
    database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
    database.run(
      `INSERT INTO cg_topics (
         topic_id, display_name, state, authorized_by_user_id, created_at_ms, updated_at_ms
       ) VALUES ('topic-1', 'systems', 'CONFIRMED', 'user-1', 1, 1)`,
    );
    database.run(
      `INSERT INTO cg_collections (
         collection_id, display_name, authorized_by_user_id, created_at_ms, updated_at_ms
       ) VALUES ('collection-1', 'architecture', 'user-1', 1, 1)`,
    );
    const before = database.get<{
      latest_written_owner_watermark: number;
      backlog_count: number;
      pending_count: number;
    }>(
      `SELECT latest_written_owner_watermark, backlog_count, pending_count
       FROM app_projection_watermarks WHERE projection_kind = 'HIVE'`,
    )!;

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58,
      59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    expect(
      database.all(
        `SELECT owner_kind, owner_object_id, status
       FROM app_projection_work_receipts
       WHERE owner_kind LIKE 'MOC_%' ORDER BY owner_kind`,
      ),
    ).toEqual([
      { owner_kind: 'MOC_COLLECTION', owner_object_id: 'collection-1', status: 'pending' },
      { owner_kind: 'MOC_TOPIC', owner_object_id: 'topic-1', status: 'pending' },
    ]);
    expect(
      database.get(
        `SELECT latest_written_owner_watermark, backlog_count, pending_count
       FROM app_projection_watermarks WHERE projection_kind = 'HIVE'`,
      ),
    ).toEqual({
      latest_written_owner_watermark: before.latest_written_owner_watermark + 2,
      backlog_count: before.backlog_count + 2,
      pending_count: before.pending_count + 2,
    });
    expect(database.get('SELECT * FROM cg_quality_evaluation_state')).toMatchObject({
      state_id: 1,
      status: 'PENDING',
      due_at_ms: 0,
    });
    database.run(
      `INSERT INTO app_projection_work_receipts (
         projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
         status, due_at_ms, created_at_ms
       ) VALUES ('HIVE', 'quality-boundary', 'COGNITION', 'quality-cognition', 999,
                 'scheduled', 2000, 1000)`,
    );
    expect(
      database.get(
        `SELECT status FROM app_projection_work_receipts
       WHERE projection_kind='HIVE' AND receipt_id='quality-boundary'`,
      ),
    ).toEqual({ status: 'scheduled' });
    expect(
      database
        .all<{ detail: string }>(
          `EXPLAIN QUERY PLAN
       SELECT owner_object_id FROM app_projection_work_receipts
       WHERE projection_kind='HIVE' AND owner_kind='COGNITION'
         AND owner_object_id='quality-cognition'
         AND status IN ('pending', 'scheduled') AND due_at_ms <= 2000`,
        )
        .some((row) => row.detail.includes('sqlite_autoindex_app_projection_work_receipts_2')),
    ).toBe(true);
    expect(() =>
      database.run(
        `INSERT INTO app_projection_work_receipts (
         projection_kind, receipt_id, owner_kind, owner_object_id, owner_watermark,
         status, due_at_ms, created_at_ms
       ) VALUES ('SOURCES', 'invalid-boundary', 'SOURCE', 'source', 999,
                 'scheduled', 2000, 1000)`,
      ),
    ).toThrow(/CHECK constraint/u);
    database.run(
      `INSERT INTO cg_quality_finding_versions (
         finding_key, finding_version, finding_kind, object_kind, object_id,
         cognition_ids_json, status, active_from_ms, condition_digest,
         detail_json, evaluated_at_ms
       ) VALUES (?, 1, 'COVERAGE_GAP', 'COVERAGE_SEGMENT', 'gap-1',
                 '[]', 'OPEN', 1, ?, '{}', 1)`,
      'a'.repeat(64),
      'b'.repeat(64),
    );
    expect(() => database.run(`UPDATE cg_quality_finding_versions SET status = 'RESOLVED' WHERE finding_key = ?`, 'a'.repeat(64))).toThrow(/immutable/u);
    expect(() => database.run('DELETE FROM cg_quality_finding_versions WHERE finding_key = ?', 'a'.repeat(64))).toThrow(/immutable/u);
    database.run(
      `INSERT INTO cg_quality_finding_cognitions
       (finding_key, finding_version, cognition_id) VALUES (?, 1, 'immutable-cognition')`,
      'a'.repeat(64),
    );
    expect(() =>
      database.run(
        `INSERT INTO cg_quality_current_finding_cognitions (
         cognition_id, finding_key, finding_version, finding_kind, status, active_from_ms
       ) VALUES ('immutable-cognition', ?, 1, 'COVERAGE_GAP', 'RESOLVED', 1)`,
        'a'.repeat(64),
      ),
    ).toThrow(/does not match its immutable finding/u);
    expect(() =>
      database.run(
        `INSERT INTO cg_quality_current_finding_cognitions (
         cognition_id, finding_key, finding_version, finding_kind, status, active_from_ms
       ) VALUES ('not-a-member', ?, 1, 'COVERAGE_GAP', 'OPEN', 1)`,
        'a'.repeat(64),
      ),
    ).toThrow(/does not match its immutable finding/u);
    database.run(
      `INSERT INTO cg_quality_current_finding_cognitions (
         cognition_id, finding_key, finding_version, finding_kind, status, active_from_ms
       ) VALUES ('immutable-cognition', ?, 1, 'COVERAGE_GAP', 'OPEN', 1)`,
      'a'.repeat(64),
    );
    expect(() =>
      database.run(
        `INSERT INTO cg_quality_cognition_summary (
         cognition_id, open_finding_count, first_active_from_ms, first_temporal_review_at_ms
       ) VALUES ('immutable-cognition', 2, 1, NULL)`,
      ),
    ).toThrow(/does not match current memberships/u);
    expect(() =>
      database.run(
        `UPDATE cg_quality_finding_cognitions SET cognition_id='changed'
       WHERE finding_key=?`,
        'a'.repeat(64),
      ),
    ).toThrow(/immutable/u);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
