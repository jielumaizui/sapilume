import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { stableOriginKey } from '../../modules/source-evidence/source-evidence-values.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import type { SqliteDatabase } from './database.js';
import { conversationCaptureLogicalIssue } from './source-conversation-capture-integrity.js';
import { SqliteSourceEvidenceRepository } from './source-evidence-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);
function legacy(version = 63) {
  const migrations = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= version))
    copyFileSync(join(defaultMigrationsDir, name), join(migrations, name));
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'synthetic.db'));
  expect(runMigrations(db, migrations)).toEqual(Array.from({ length: version }, (_, i) => i + 1));
  db.exec("INSERT INTO uc_users VALUES ('user-1','en','done',1,1); INSERT INTO uc_agent_registrations VALUES ('agent-1','codex','primary',1,1)");
  return db;
}
const digest = createHash('sha256').update('synthetic').digest('hex');
function source(
  db: SqliteDatabase,
  id: string,
  session: string,
  state = 'ACTIVE',
  key = stableOriginKey('AGENT_CONVERSATION', ['agent-1', 'installation-1', session]),
) {
  db.run(
    `INSERT INTO se_sources (source_id,user_id,source_kind,stable_origin_key,origin_agent_id,connector_installation_id,
      native_session_id,source_generation,lifecycle_state,created_at_ms)
    VALUES (?,'user-1','AGENT_CONVERSATION',?,'agent-1','installation-1',?,1,?,1)`,
    id,
    key,
    session,
    state,
  );
  db.run(`INSERT INTO se_source_organizations (source_id,display_name,observed_path_hint,organization_revision,updated_at_ms) VALUES (?,NULL,NULL,1,1)`, id);
}
function turn(
  db: SqliteDatabase,
  id: string,
  session: string,
  options: { seq?: number; nativeTurn?: string; assistant?: boolean; origin?: string; status?: string } = {},
) {
  const { seq = 1, nativeTurn = id, assistant = false, origin = 'LIVE', status = 'accepted' } = options;
  db.run(
    `INSERT INTO se_connector_turns (acceptance_seq,acceptance_order_known,connector_turn_id,agent_registration_id,
      connector_installation_id,native_session_id,native_turn_id,event_kind,
    agent_session_generation_observed,permission_generation_observed,deletion_generation_observed,stop_cycle,payload_sha256,
      stop_hook_active,captured_at_ms,accepted_at_ms,origin)
    VALUES (?,?,?,'agent-1','installation-1',?,?,?,1,1,0,?,?,?,1,1,?)`,
    seq,
    Number(seq > 0),
    id,
    session,
    nativeTurn,
    assistant ? 'ASSISTANT_STOP_OBSERVED' : 'USER_PROMPT_SUBMITTED',
    assistant ? 1 : null,
    digest,
    assistant ? 0 : null,
    origin,
  );
  const terminal = ['committed', 'discarded', 'failed', 'purged'].includes(status);
  db.run(
    `INSERT INTO se_connector_inbox (inbox_id,connector_turn_id,bridge_request_id,payload_sha256,payload,status,due_at_ms,
      claim_token,claimed_at_ms,lease_until_ms,received_at_ms,processed_at_ms)
    VALUES (?,?,?,?,?,?,1,?,?,?,1,?)`,
    `inbox-${id}`,
    id,
    `bridge-${id}`,
    digest,
    terminal ? null : Buffer.from('synthetic'),
    status === 'purged' ? 'failed' : status,
    status === 'running' ? 'claim' : null,
    status === 'running' ? 1 : null,
    status === 'running' ? 2 : null,
    terminal ? 1 : null,
  );
  if (status === 'purged') db.run('DELETE FROM se_connector_inbox WHERE connector_turn_id=?', id);
}
function snapshot(db: SqliteDatabase) {
  return {
    schema: db.all('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name'),
    rows: ['sl_schema_metadata', 'sl_schema_migrations', 'se_sources', 'se_source_organizations', 'se_connector_turns', 'se_connector_inbox'].map((table) =>
      db.all(`SELECT * FROM ${table} ORDER BY rowid`),
    ),
    sequence: db.all('SELECT name,CAST(seq AS TEXT) AS seq FROM sqlite_sequence ORDER BY name'),
  };
}
function healthy(db: SqliteDatabase) {
  expect(db.get('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  expect(db.get('PRAGMA integrity_check')).toEqual({ integrity_check: 'ok' });
  expect(conversationCaptureLogicalIssue(db)).toBeNull();
}
function acceptFresh(db: SqliteDatabase) {
  return new SourceEvidence(new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)), { deletionBarrierFor: () => null }).connectorCapture.accept(
    {
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'fresh-session',
      nativeTurnId: 'fresh-turn',
      eventKind: 'USER_PROMPT_SUBMITTED',
      origin: 'LIVE',
      bridgeRequestId: 'fresh-bridge',
      agentSessionGeneration: 1,
      permissionGeneration: 1,
      deletionGenerationObserved: 0,
      stopCycle: null,
      stopHookActive: null,
      payloadSha256: `sha256:${digest}`,
      payload: 'synthetic',
      cwdHint: null,
      occurredAtMs: 1,
      capturedAtMs: 1,
    },
    { maxPendingEvents: 10_000, maxPendingPayloadBytes: 1_000_000 },
  );
}

describe('DS-01 real historical migrations and immutable acceptance binding', () => {
  it.each([1, 30, 48, 52, 63])('preserves historical origin bytes and supported nullable identities from schema %s', (version) => {
    const db = legacy(version);
    const tuples = ['session-A', 'session-a', 'part|with:delimiters', '中文😀'];
    // Literal length-prefixed bytes from the unchanged historical native-origin contract.
    const historicalKeys = [
      '000000124147454e545f434f4e564552534154494f4e000000076167656e742d310000000e696e7374616c6c6174696f6e2d310000000973657373696f6e2d41',
      '000000124147454e545f434f4e564552534154494f4e000000076167656e742d310000000e696e7374616c6c6174696f6e2d310000000973657373696f6e2d61',
      '000000124147454e545f434f4e564552534154494f4e000000076167656e742d310000000e696e7374616c6c6174696f6e2d3100000014706172747c776974683a64656c696d6974657273',
      '000000124147454e545f434f4e564552534154494f4e000000076167656e742d310000000e696e7374616c6c6174696f6e2d310000000ae4b8ade69687f09f9880',
    ];
    db.transaction(() => {
      for (const [index, session] of tuples.entries()) source(db, `source-${index}`, session, 'ACTIVE', Buffer.from(historicalKeys[index]!, 'hex'));
      for (const [id, kind, agent, install, session] of [
        ['partial', 'AGENT_CONVERSATION', 'agent-1', null, null],
        ['unmapped', 'AGENT_CONVERSATION', null, null, null],
        ['file', 'FILE', null, null, null],
      ])
        db.run(
          `INSERT INTO se_sources (source_id,user_id,source_kind,stable_origin_key,origin_agent_id,connector_installation_id,
            native_session_id,source_generation,lifecycle_state,created_at_ms)
        VALUES (?,'user-1',?,?,?,?,?,1,'ACTIVE',1)`,
          id!,
          kind!,
          Buffer.from(`opaque-${id}`),
          agent!,
          install!,
          session!,
        );
    });
    const before = db.all('SELECT source_id, stable_origin_key FROM se_sources ORDER BY source_id');
    expect(runMigrations(db, defaultMigrationsDir)).toEqual(Array.from({ length: 75 - version }, (_, i) => i + version + 1));
    expect(db.all('SELECT source_id,stable_origin_key FROM se_sources ORDER BY source_id')).toEqual(before);
    expect(db.get('SELECT count(*) AS n FROM se_conversation_heads')).toEqual({ n: 4 });
    expect(db.get('SELECT count(*) AS n FROM se_connector_turns')).toEqual({ n: 0 });
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([]);
    healthy(db);
  });

  it('binds pending, terminal and purged turns without inventing content or a missing USER event', () => {
    const db = legacy();
    db.transaction(() => {
      turn(db, 'user', 'session', { seq: 7 });
      turn(db, 'assistant', 'session', { seq: 8, nativeTurn: 'user', assistant: true, origin: 'HISTORY_BACKFILL' });
      turn(db, 'assistant-only', 'session', { seq: 9, assistant: true, origin: 'HISTORY_BACKFILL' });
      turn(db, 'failed', 'session', { seq: 10, status: 'failed' });
      turn(db, 'purged', 'session', { seq: 11, status: 'purged' });
    });
    const before = db.all('SELECT * FROM se_connector_inbox ORDER BY inbox_id');
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    expect(db.get('SELECT count(*) AS n FROM se_sources')).toEqual({ n: 1 });
    expect(db.get('SELECT count(DISTINCT capture_source_id) AS n FROM se_connector_turns')).toEqual({ n: 1 });
    expect(db.all('SELECT * FROM se_connector_inbox ORDER BY inbox_id')).toEqual(before);
    expect(db.get("SELECT count(*) AS n FROM se_connector_turns WHERE native_turn_id='assistant-only' AND event_kind='USER_PROMPT_SUBMITTED'")).toEqual({
      n: 0,
    });
    for (const table of ['se_source_revisions', 'se_content_objects', 'se_evidence', 'ar_run_coordination_records'])
      expect(db.get(`SELECT count(*) AS n FROM ${table}`)).toEqual({ n: 0 });
    healthy(db);
  });

  it.each(['DELETE_PENDING', 'CONTENT_REMOVED'])('retires only unfinished work bound to a historical %s Source', (state) => {
    const db = legacy();
    source(db, 'deleted', 'session', state);
    const statuses = ['accepted', 'running', 'retry_wait', 'failed', 'discarded', 'committed', 'purged'];
    db.transaction(() => statuses.forEach((status, index) => turn(db, status, 'session', { seq: index + 1, status })));
    const terminal = db.all("SELECT * FROM se_connector_inbox WHERE status IN ('failed','discarded','committed') ORDER BY inbox_id");
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    expect(db.get('SELECT generation,active_source_id FROM se_conversation_heads')).toEqual({ generation: 1, active_source_id: null });
    expect(db.all('SELECT DISTINCT capture_source_id FROM se_connector_turns')).toEqual([{ capture_source_id: 'deleted' }]);
    for (const id of statuses.slice(0, 3))
      expect(
        db.get('SELECT status,payload,claim_token,claimed_at_ms,lease_until_ms,last_error_code FROM se_connector_inbox WHERE connector_turn_id=?', id),
      ).toEqual({ status: 'discarded', payload: null, claim_token: null, claimed_at_ms: null, lease_until_ms: null, last_error_code: 'DELETED_GENERATION' });
    expect(db.all("SELECT * FROM se_connector_inbox WHERE connector_turn_id IN ('failed','discarded','committed') ORDER BY inbox_id")).toEqual(terminal);
    expect(db.get("SELECT count(*) AS n FROM se_connector_inbox WHERE connector_turn_id='purged'")).toEqual({ n: 0 });
    healthy(db);
  });

  it.each(['50000', '9007199254740991', '9007199254740993', '9223372036854775807'])(
    'preserves exact SQLite highwater %s and negative unknown order',
    (highwater) => {
      const db = legacy();
      turn(db, 'unknown', 'session', { seq: -7, status: 'purged' });
      turn(db, 'known', 'session', { seq: 7, status: 'purged' });
      db.run("UPDATE sqlite_sequence SET seq=CAST(? AS INTEGER) WHERE name='se_connector_turns'", highwater);
      expect(runMigrations(db, defaultMigrationsDir)).toEqual([64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
      expect(db.get("SELECT CAST(seq AS TEXT) AS seq FROM sqlite_sequence WHERE name='se_connector_turns'")).toEqual({ seq: highwater });
      expect(db.all('SELECT acceptance_seq,acceptance_order_known FROM se_connector_turns ORDER BY acceptance_seq')).toEqual([
        { acceptance_seq: -7, acceptance_order_known: 0 },
        { acceptance_seq: 7, acceptance_order_known: 1 },
      ]);
      if (highwater === '50000') {
        acceptFresh(db);
        expect(db.get("SELECT acceptance_seq FROM se_connector_turns WHERE native_turn_id='fresh-turn'")).toEqual({ acceptance_seq: 50001 });
      } else {
        const before = snapshot(db);
        expect(() => acceptFresh(db)).toThrow();
        expect(snapshot(db)).toEqual(before);
      }
      healthy(db);
    },
  );

  it('crosses both preparation and native Source pages without splitting a family', () => {
    const db = legacy();
    db.transaction(() => {
      for (let index = 0; index < 601; index++) turn(db, `turn-${String(index).padStart(4, '0')}`, `session-${index}`, { seq: index + 1 });
      turn(db, 'z-assistant', 'session-0', { seq: 602, nativeTurn: 'turn-0000', assistant: true, origin: 'HISTORY_BACKFILL' });
    });
    expect(runMigrations(db, defaultMigrationsDir)).toEqual([64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    expect(db.get('SELECT count(*) AS n FROM se_sources')).toEqual({ n: 601 });
    expect(db.get('SELECT count(*) AS n FROM se_connector_turns')).toEqual({ n: 602 });
    expect(db.get("SELECT count(DISTINCT capture_source_id) AS n FROM se_connector_turns WHERE native_turn_id='turn-0000'")).toEqual({ n: 1 });
    healthy(db);
  });

  it.each(['wrong-blob', 'text-storage', 'last-source-page', 'late-turn-page', 'sql-publication'])(
    'rolls back the complete v64 transaction on %s failure',
    (failure) => {
      const db = legacy();
      db.transaction(() => {
        if (failure === 'late-turn-page') {
          for (let i = 0; i < 601; i++) turn(db, `turn-${String(i).padStart(4, '0')}`, `session-${i}`, { seq: i + 1 });
          turn(db, 'z-invalid', 'broken', { seq: 602, nativeTurn: '' });
        } else if (failure === 'last-source-page') {
          for (let i = 0; i < 501; i++) source(db, `source-${String(i).padStart(4, '0')}`, `session-${i}`);
          db.run("UPDATE se_sources SET stable_origin_key=X'00' WHERE source_id='source-0500'");
        } else {
          source(db, 'source', 'session', 'CONTENT_REMOVED');
          turn(db, 'turn', 'session', { status: 'running' });
          if (failure === 'wrong-blob') db.run("UPDATE se_sources SET stable_origin_key=X'00'");
          if (failure === 'text-storage') db.run('UPDATE se_sources SET stable_origin_key=CAST(stable_origin_key AS TEXT)');
        }
      });
      if (failure === 'sql-publication')
        db.exec(
          `CREATE TEMP TRIGGER reject_schema_64 BEFORE UPDATE OF schema_version ON sl_schema_metadata
          WHEN NEW.schema_version=64 BEGIN SELECT RAISE(ABORT,'synthetic schema publication failure'); END`,
        );
      const before = snapshot(db);
      const legacyAlter = db.get('PRAGMA legacy_alter_table');
      expect(() => runMigrations(db, defaultMigrationsDir)).toThrow();
      expect(snapshot(db)).toEqual(before);
      expect(db.get('PRAGMA foreign_keys')).toEqual({ foreign_keys: 1 });
      expect(db.get('PRAGMA legacy_alter_table')).toEqual(legacyAlter);
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
      expect(db.all("SELECT name FROM sqlite_schema WHERE name='se_capture_binding_v64' OR name='se_conversation_heads' OR name LIKE 'se_%_next'")).toEqual([]);
      if (failure === 'sql-publication') {
        db.exec('DROP TRIGGER temp.reject_schema_64');
        expect(runMigrations(db, defaultMigrationsDir)).toEqual([64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
        healthy(db);
      }
    },
  );

  it('rejects a semantically corrupted native key on an already migrated startup', () => {
    const db = legacy();
    source(db, 'source', 'session');
    runMigrations(db, defaultMigrationsDir);
    db.run("UPDATE se_sources SET stable_origin_key=X'00'");
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(conversationCaptureLogicalIssue(db)).toBe('native conversation stable origin does not match its canonical identity');
    expect(() => runMigrations(db, defaultMigrationsDir)).toThrow();
  });
});
