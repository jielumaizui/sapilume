import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import type { SqliteDatabase } from './database.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';

const harness = createGlobalSchemaTestHarness();
const indexName = 'se_sources_native_capture_origin';
afterEach(() => {
  vi.restoreAllMocks();
  harness.cleanup();
});

function databaseAt69(): SqliteDatabase {
  const migrations = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 69))
    copyFileSync(join(defaultMigrationsDir, name), join(migrations, name));
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'synthetic.db'));
  expect(runMigrations(db, migrations)).toEqual(Array.from({ length: 69 }, (_, i) => i + 1));
  db.exec("INSERT INTO uc_users VALUES ('user-1','en','done',1,1); INSERT INTO uc_agent_registrations VALUES ('agent-1','codex','primary',1,1)");
  return db;
}

function captureSnapshot(db: SqliteDatabase) {
  return ['se_sources', 'se_conversation_heads', 'se_connector_turns', 'se_connector_inbox'].map((table) =>
    db.all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY rowid`).map((row) => {
      if (table !== 'se_connector_turns' || !('native_event_key' in row)) return row;
      expect(row.native_event_key).toBe('');
      expect(row.native_event_json).toBeNull();
      const { native_event_key, native_event_json, ...historical } = row;
      return historical;
    }),
  );
}

describe('native conversation integrity index migration', () => {
  it('rolls back a failed upgrade and preserves all capture pages and corrupt-tail rejection after upgrading', () => {
    const db = databaseAt69();
    const repository = new SqliteSourceEvidenceRepository(db, new ReadModelStore(db));
    const digest = createHash('sha256').update('synthetic').digest('hex');
    // Seed the historical v69 row shape; current capture requires the v72 columns.
    repository.transact(() => {
      for (let i = 0; i < 501; i++) {
        const scope = {
          userId: 'user-1',
          agentRegistrationId: 'agent-1',
          connectorInstallationId: 'installation-1',
          nativeSessionId: `index-session-${i}`,
        };
        const source = repository.ensureConversationSource(scope);
        const turnId = `index-accepted-turn-${i}`;
        const nativeTurnId = `index-turn-${i}`;
        db.run(
          `INSERT INTO se_connector_turns
          (connector_turn_id,agent_registration_id,connector_installation_id,native_session_id,native_turn_id,event_kind,
           agent_session_generation_observed,permission_generation_observed,deletion_generation_observed,
           payload_sha256,occurred_at_ms,captured_at_ms,capture_source_id,accepted_at_ms,hook_target_cut_json)
          VALUES (?,'agent-1','installation-1',?,?,'USER_PROMPT_SUBMITTED',1,1,0,?,1,1,?,1,?)`,
          turnId,
          scope.nativeSessionId,
          nativeTurnId,
          digest,
          source.sourceId,
          JSON.stringify({
            agentRegistrationId: scope.agentRegistrationId,
            connectorInstallationId: scope.connectorInstallationId,
            nativeSessionId: scope.nativeSessionId,
            captureSourceId: source.sourceId,
            commandTurnId: turnId,
            commandNativeTurnId: nativeTurnId,
            commandAcceptanceSeq: i + 1,
            target: null,
          }),
        );
        db.run(
          `INSERT INTO se_connector_inbox
          (inbox_id,connector_turn_id,bridge_request_id,payload_sha256,payload,status,due_at_ms,received_at_ms)
          VALUES (?,?,?,?,?,'accepted',1,1)`,
          `index-inbox-${i}`,
          turnId,
          `index-bridge-${i}`,
          digest,
          Buffer.from('synthetic'),
        );
      }
    });
    expect(db.get('SELECT count(*) AS n FROM se_sources')).toEqual({ n: 501 });
    const before = captureSnapshot(db);
    db.exec(`CREATE TRIGGER reject_integrity_index_version BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version=70 BEGIN SELECT RAISE(ABORT,'synthetic integrity index failure'); END`);
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('synthetic integrity index failure');
    expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 69 });
    expect(db.get('SELECT max(version) AS version FROM sl_schema_migrations')).toEqual({ version: 69 });
    expect(db.get('SELECT name FROM sqlite_schema WHERE name=?', indexName)).toBeUndefined();
    expect(captureSnapshot(db)).toEqual(before);
    db.exec('DROP TRIGGER reject_integrity_index_version');

    expect(runMigrations(db, defaultMigrationsDir)).toEqual([70, 71, 72, 73, 74, 75]);
    expect(captureSnapshot(db)).toEqual(before);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    const all = vi.spyOn(db, 'all');
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([]);
    const originPages = all.mock.calls.filter(([sql]) => sql.startsWith('SELECT source_id, origin_agent_id'));
    expect(originPages).toHaveLength(3);
    expect(all.mock.calls.filter(([sql]) => /(?:pragma_foreign_key_check|PRAGMA\s+foreign_key_check)/iu.test(sql))).toHaveLength(0);
    all.mockRestore();
    for (const [sql, ...parameters] of originPages) {
      const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...parameters);
      expect(plan.some(({ detail }) => detail.includes(indexName))).toBe(true);
      expect(plan.some(({ detail }) => detail.includes('TEMP B-TREE'))).toBe(false);
    }

    const tail = db.get<{ source_id: string; stable_origin_key: Buffer }>(
      'SELECT source_id,stable_origin_key FROM se_sources ORDER BY source_id COLLATE BINARY DESC LIMIT 1',
    )!;
    db.run('UPDATE se_sources SET stable_origin_key=? WHERE source_id=?', Buffer.from('synthetic-invalid-origin'), tail.source_id);
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('native conversation stable origin does not match its canonical identity');
    db.run('UPDATE se_sources SET stable_origin_key=? WHERE source_id=?', tail.stable_origin_key, tail.source_id);
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([]);
    expect(captureSnapshot(db)).toEqual(before);
  });

  it('rejects an orphan before a forward migration writes any new schema or ledger row', () => {
    const db = databaseAt69();
    db.setForeignKeyEnforcement(false);
    db.run(`INSERT INTO se_sources (source_id,user_id,source_kind,stable_origin_key,source_generation,lifecycle_state,created_at_ms)
      VALUES ('orphan-file','absent-user','FILE',X'01',1,'ACTIVE',1)`);
    db.setForeignKeyEnforcement(true);
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('foreign key invariant failed after migration 69');
    expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 69 });
    expect(db.get('SELECT max(version) AS version FROM sl_schema_migrations')).toEqual({ version: 69 });
    expect(db.get('SELECT name FROM sqlite_schema WHERE name=?', indexName)).toBeUndefined();
    db.run("DELETE FROM se_sources WHERE source_id='orphan-file'");
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([70, 71, 72, 73, 74, 75]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});

it('keeps current-family startup on ledger and semantic guards without a redundant full FK sweep', () => {
  const db = databaseAt69();
  runMigrations(db, defaultMigrationsDir);
  const all = vi.spyOn(db, 'all');
  expect(runMigrations(db, defaultMigrationsDir)).toEqual([]);
  expect(all.mock.calls.filter(([sql]) => /(?:pragma_foreign_key_check|PRAGMA\s+foreign_key_check)/iu.test(sql))).toHaveLength(0);
});
