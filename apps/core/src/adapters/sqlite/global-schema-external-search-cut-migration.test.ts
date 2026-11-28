import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureBackupKey, writeBackupArchive } from '../../composition/backup-archive.js';
import { baselineDatabasePhysicalFiles, stageRestoredDatabase } from '../../composition/backup-restore.js';
import { productionDatabasePlatformPolicy } from '../../composition/database-platform-policy.js';
import { EXTERNAL_SEARCH_CUT_REDACTED as REDACTED, EXTERNAL_SEARCH_CUT_UNKNOWN as UNKNOWN } from '../../modules/source-evidence/external-evidence-search.js';
import { InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { createExternalSearchOperation, externalSearchProfileFixture } from '../../test-support/external-search-operation-fixture.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { readBackupInventory } from './backup-restore-support.js';
import type { SqliteDatabase, SqliteValue } from './database.js';
import { SqliteSourceExternalSearchRepository } from './source-external-search-repository.js';
import { type AttemptRow, decodeAttempt } from './source-external-search-row-codec.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);
const nowMs = Date.UTC(2026, 8, 23, 3);
const digest = 'd'.repeat(64);
const url = 'https://evidence.example/page?canary=MG_PRIVATE';
const states = [
  'RESERVED',
  'SEND_INTENT_DURABLE',
  'SENT',
  'SUCCEEDED',
  'FAILED_RETRYABLE',
  'FAILED_TERMINAL',
  'SENT_UNKNOWN',
  'CANCELLED_BEFORE_SEND',
] as const;

function through(version: number) {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= version))
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  return directory;
}

// Literal migration fixture with the actual FK graph; business lifecycle is exercised by the work/Core suites.
function fixture(version = 64) {
  const databasePath = join(harness.temporaryDirectory(), 'migration.db');
  const database = harness.databaseAt(databasePath);
  runMigrations(database, through(version));
  database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
  database.run(
    `INSERT INTO cg_triggers (
       trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
     ) VALUES ('trigger-1', 'EXPLICIT_COMMAND', 0, 'test', 1, 1)`,
  );
  database.run(
    `INSERT INTO cg_operations (
       operation_id, trigger_id, operation_kind, model_purpose, state, input_digest,
       created_at_ms, updated_at_ms, terminal_at_ms
     ) VALUES ('operation-1', 'trigger-1', 'INTERPRETATION', 'COGNITION_INTERPRETATION',
       'completed', 'sha256:test', 1, 1, 1)`,
  );
  database.run(`INSERT INTO cg_cognitions VALUES ('cognition-1', NULL, 'ACTIVE', 1, NULL)`);
  database.run(
    `INSERT INTO cg_revisions (
       cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
       applicability_json, allowed_influence_json, temporal_validity, uncertainty,
       assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
     ) VALUES ('revision-1', 'cognition-1', 1, 'Check maintenance history', 'UserDecision',
       '{"summary":"production dependencies","activities":[],"objects":[],"toolsTechnologies":[],"environments":[],"audiences":[]}',
       '["RETRIEVAL"]', 'STANDING', 0, 'USER_CONFIRMED', 'operation-1', 'ACTIVE', 1)`,
  );
  database.run(`UPDATE cg_cognitions SET current_revision_id = 'revision-1' WHERE cognition_id = 'cognition-1'`);
  database.run(
    `INSERT INTO se_sources (
       source_id, user_id, source_kind, stable_origin_key, source_generation,
       lifecycle_state, created_at_ms
     ) VALUES ('source-1', 'user-1', 'USER_COMMAND', ?, 1, 'ACTIVE', 1)`,
    Buffer.from('source-1'),
  );
  database.run(`INSERT INTO se_content_objects VALUES ('content-1', ?, 4, ?, 1, NULL)`, 'a'.repeat(64), Buffer.from('norm'));
  database.run(
    `INSERT INTO se_source_revisions (
       source_revision_id, source_id, revision_seq, revision_kind, completeness,
       content_id, permission_generation_observed, deletion_generation_observed,
       occurred_at_ms, captured_at_ms, committed_at_ms
     ) VALUES ('source-revision-1', 'source-1', 1, 'USER_COMMAND_RECORDED', 'COMPLETE',
       'content-1', 1, 0, 1, 1, 1)`,
  );
  database.run(
    `INSERT INTO se_evidence (
       evidence_id, source_revision_id, role, fragment_ordinal, agent_registration_id, created_at_ms
     ) VALUES ('evidence-1', 'source-revision-1', 'USER', 0, NULL, 1)`,
  );
  database.run(`INSERT INTO se_evidence_spans VALUES ('span-1', 'evidence-1', 0, 4, ?, 1, 1, 1)`, 'a'.repeat(64));
  database.run(
    `INSERT INTO se_user_command_receipts (
       command_id, typed_kind, source_id, source_revision_id, evidence_span_id,
       command_fingerprint, created_at_ms
     ) VALUES ('standard-command-1', 'JUDGMENT_STANDARD_COMMAND_V1', 'source-1',
       'source-revision-1', 'span-1', ?, 1)`,
    'b'.repeat(64),
  );
  database.run(
    `INSERT INTO cg_judgment_standard_payloads (
       cognitive_revision_id, semantic_form, command_id, payload_version,
       payload_json, canonical_digest, norm_source_revision_id,
       norm_evidence_span_id, material_applicability_covered, created_at_ms
     ) VALUES ('revision-1', 'JUDGMENT_STANDARD_V1', 'standard-command-1', 1,
       '{}', ?, 'source-revision-1', 'span-1', 1, 1)`,
    'c'.repeat(64),
  );
  const repository = new SqliteSourceExternalSearchRepository(database);
  const operation = createExternalSearchOperation(repository, externalSearchProfileFixture(), 1);
  database.run(
    `INSERT INTO cg_evidence_gaps
    (gap_id,gap_identity,target_kind,judgment_revision_id,requirement_ordinal,requirement_json,applicability_json,state,
     source_cut_digest,causal_root_ref,auto_search_depth,generation,created_at_ms,updated_at_ms)
    VALUES (?,?,'STANDARD_REQUIREMENT','revision-1',0,'{}','{}','OPEN',?,'judgment:revision-1',0,1,1,1)`,
    operation.gapId,
    digest,
    digest,
  );
  database.run(
    `INSERT INTO cg_judgment_evidence_checkpoints
    (checkpoint_id,kind,judgment_revision_id,target_gap_id,target_gap_generation,
     checkpoint_ordinal,distinct_situation_count,owner_fact_refs_json,result,created_at_ms)
    VALUES (?,'AUTOMATIC_SEARCH_CHECKPOINT','revision-1',?,1,3,3,'[]','PUBLIC_QUERY_APPROVAL_REQUIRED',1)`,
    operation.checkpointId,
    operation.gapId,
  );
  database.run(
    `INSERT INTO cg_external_evidence_query_plans
    (plan_id,plan_generation,parent_plan_id,gap_id,gap_generation,checkpoint_id,snapshot_json,canonical_digest,created_at_ms)
    VALUES (?,1,NULL,?,1,?,'{}',?,1)`,
    operation.initialPlanId,
    operation.gapId,
    operation.checkpointId,
    operation.initialPlanDigest,
  );
  const live = (kind: 'SEARCH' | 'FETCH', resultId: string) =>
    kind === 'SEARCH' ? { planId: operation.initialPlanId, roundOrdinal: 1, queryDigest: digest } : { resultId, url };
  const insert = (kind: 'SEARCH' | 'FETCH', state: (typeof states)[number], overrides: Record<string, SqliteValue> = {}) => {
    const resultId = randomUUID();
    const cut = live(kind, resultId);
    const beforeSend = state === 'RESERVED' || state === 'CANCELLED_BEFORE_SEND';
    const pending = beforeSend || state === 'SEND_INTENT_DURABLE';
    const row: Record<string, SqliteValue> = {
      attempt_id: randomUUID(),
      operation_id: operation.operationId,
      attempt_kind: kind,
      round_ordinal: 1,
      result_id: kind === 'SEARCH' ? null : resultId,
      request_identity: randomUUID(),
      state,
      request_digest: digest,
      destination_json: JSON.stringify(
        kind === 'SEARCH'
          ? { adapter: 'TAVILY_SEARCH_V1', destinationFingerprint: operation.destinationFingerprint }
          : { url, egressClass: 'PUBLIC_HTTPS_SSRF_GUARDED' },
      ),
      input_snapshot_json: beforeSend ? null : JSON.stringify({ ...cut, ...(kind === 'SEARCH' ? { maxResults: 5 } : { maximumBytes: 1024 }) }),
      accepted_input_cut_json: pending ? null : state === 'SENT_UNKNOWN' ? '{}' : JSON.stringify(cut),
      credential_ref: kind === 'SEARCH' ? 'synthetic-credential' : null,
      credential_slot_ordinal: kind === 'SEARCH' ? 1 : null,
      quota_pool_ref: kind === 'SEARCH' ? 'default' : null,
      reserved_credits: kind === 'SEARCH' ? 1 : 0,
      reserved_requests: 1,
      reserved_bytes: kind === 'SEARCH' ? 0 : 1024,
      actual_credits: state === 'SUCCEEDED' ? (kind === 'SEARCH' ? 1 : 0) : null,
      actual_bytes: state === 'SUCCEEDED' ? (kind === 'SEARCH' ? 0 : 100) : null,
      known_cost_microusd: state === 'SUCCEEDED' && kind === 'FETCH' ? 0 : null,
      response_status: state === 'SUCCEEDED' ? 200 : null,
      response_digest: state === 'SUCCEEDED' ? 'e'.repeat(64) : null,
      error_code: state === 'SENT_UNKNOWN' ? 'ORIGINAL_UNCERTAINTY' : null,
      created_at_ms: nowMs,
      intent_at_ms: beforeSend ? null : nowMs + 1,
      sent_at_ms: pending || state === 'SENT_UNKNOWN' ? null : nowMs + 2,
      settled_at_ms: state === 'RESERVED' || state === 'SEND_INTENT_DURABLE' || state === 'SENT' ? null : nowMs + 3,
      ...overrides,
    };
    const entries = Object.entries(row);
    database.run(
      `INSERT INTO se_external_search_attempts (${entries.map(([key]) => key).join(',')}) VALUES (${entries.map(() => '?').join(',')})`,
      ...entries.map(([, value]) => value),
    );
    return String(row.attempt_id);
  };
  return { database, databasePath, repository, operation, live, insert };
}

function row(database: SqliteDatabase, id: string) {
  return database.get<AttemptRow>('SELECT * FROM se_external_search_attempts WHERE attempt_id=?', id)!;
}
function snapshot(database: SqliteDatabase) {
  const tables = [
    'sl_schema_metadata',
    'sl_schema_migrations',
    'se_external_search_operations',
    'se_external_search_attempts',
    'se_external_search_results',
    'se_external_search_budget_buckets',
    'se_external_search_pool_usage',
    'se_external_search_circuits',
    'se_web_source_receipts',
  ];
  return {
    schema: database.all('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name'),
    sequence: database.all('SELECT name,CAST(seq AS TEXT) AS seq FROM sqlite_sequence ORDER BY name'),
    data: tables.map((table) => [table, database.all(`SELECT * FROM ${table}`)]),
  };
}

describe('migration 0065 external-search accepted cuts', () => {
  it('upgrades schema63 through both forward migrations and preserves a previously confirmed unknown live cut', () => {
    const f = fixture(63);
    const id = f.insert('FETCH', 'SENT_UNKNOWN', { sent_at_ms: nowMs + 2 });
    const current = row(f.database, id);
    f.database.run(
      'UPDATE se_external_search_attempts SET accepted_input_cut_json=? WHERE attempt_id=?',
      JSON.stringify(f.live('FETCH', current.result_id!)),
      id,
    );
    const before = row(f.database, id);
    expect(runMigrations(f.database, defaultMigrationsDir)).toEqual([64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    expect(row(f.database, id)).toEqual(before);
    expect(decodeAttempt(row(f.database, id))).toMatchObject({ state: 'SENT_UNKNOWN', sentAtMs: nowMs + 2 });
    const migrated = snapshot(f.database);
    expect(runMigrations(f.database, defaultMigrationsDir)).toEqual([]);
    expect(snapshot(f.database)).toEqual(migrated);
  });

  it('keeps populated high-water identities entirely in SQLite integer arithmetic', () => {
    const f = fixture();
    const high = '9007199254740993';
    const id = f.insert('SEARCH', 'SUCCEEDED', { attempt_seq: high });
    f.database.run(
      'UPDATE se_external_search_operations SET budget_settled_attempt_seq=CAST(? AS INTEGER) WHERE operation_id=?',
      high,
      f.operation.operationId,
    );
    expect(runMigrations(f.database, defaultMigrationsDir)).toEqual([65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    expect(f.database.get('SELECT CAST(attempt_seq AS TEXT) AS seq FROM se_external_search_attempts WHERE attempt_id=?', id)).toEqual({ seq: high });
    expect(
      f.database.get('SELECT CAST(budget_settled_attempt_seq AS TEXT) AS seq FROM se_external_search_operations WHERE operation_id=?', f.operation.operationId),
    ).toEqual({ seq: high });
    const next = f.insert('SEARCH', 'RESERVED');
    expect(f.database.get('SELECT CAST(attempt_seq AS TEXT) AS seq FROM se_external_search_attempts WHERE attempt_id=?', next)).toEqual({
      seq: '9007199254740994',
    });
  });

  it('preserves original attempt constraints, unique identities, foreign keys and send limits after rebuilding', () => {
    for (const version of [64, 65, 66]) {
      const f = fixture(version);
      for (const override of [
        { attempt_kind: 'OTHER' },
        { state: 'OTHER' },
        { round_ordinal: 0 },
        { round_ordinal: 3 },
        { reserved_credits: 2 },
        { reserved_requests: 0 },
        { reserved_bytes: -1 },
        { actual_credits: -1 },
        { actual_credits: 2 },
        { actual_bytes: -1 },
        { known_cost_microusd: -1 },
        { response_status: 99 },
        { response_status: 600 },
        { response_digest: 'x'.repeat(64) },
        { credential_ref: null },
        { credential_slot_ordinal: null },
        { quota_pool_ref: null },
        { request_digest: null },
        { operation_id: 'missing-operation' },
      ])
        expect(() => f.insert('SEARCH', 'SENT', override)).toThrow();
      const id = f.insert('SEARCH', 'SENT');
      const original = row(f.database, id);
      for (const key of ['attempt_id', 'request_identity'] as const) expect(() => f.insert('SEARCH', 'SENT', { [key]: original[key] })).toThrow();
      const sequence = f.database.get<{ seq: string }>('SELECT CAST(attempt_seq AS TEXT) AS seq FROM se_external_search_attempts WHERE attempt_id=?', id)!.seq;
      expect(() => f.insert('SEARCH', 'SENT', { attempt_seq: sequence })).toThrow();
      expect(() => f.insert('FETCH', 'SENT', { credential_ref: 'forbidden' })).toThrow();
      f.database.run('UPDATE se_external_search_operations SET send_intent_count=2 WHERE operation_id=?', f.operation.operationId);
      const reserved = f.insert('SEARCH', 'RESERVED');
      expect(() =>
        f.database.run("UPDATE se_external_search_attempts SET state='SEND_INTENT_DURABLE',intent_at_ms=? WHERE attempt_id=?", nowMs, reserved),
      ).toThrow();
    }
  });

  it('rejects malformed and cross-kind FETCH cuts through SQL and the decoder without weakening JSON byte bounds', () => {
    const f = fixture(65);
    const id = f.insert('FETCH', 'SENT');
    const original = row(f.database, id);
    const live = f.live('FETCH', original.result_id!);
    const bad: unknown[] = [
      null,
      [],
      'cut',
      {},
      { ...live, resultId: randomUUID() },
      { ...live, url: null },
      { ...live, url: 1 },
      { ...live, extra: true },
      f.live('SEARCH', original.result_id!),
      { schema: REDACTED.schema },
      { ...REDACTED, reason: 'OTHER' },
      { ...UNKNOWN, extra: true },
      { schema: 'OTHER' },
    ];
    for (const value of bad) {
      const cut = JSON.stringify(value);
      expect(() => f.insert('FETCH', 'SENT', { accepted_input_cut_json: cut })).toThrow();
      expect(() => f.database.run('UPDATE se_external_search_attempts SET accepted_input_cut_json=? WHERE attempt_id=?', cut, id)).toThrow();
      expect(() => decodeAttempt({ ...original, accepted_input_cut_json: cut })).toThrow();
    }
    expect(() => f.database.run('UPDATE se_external_search_attempts SET accepted_input_cut_json=NULL WHERE attempt_id=?', id)).toThrow();
    expect(() => f.insert('FETCH', 'SENT', { accepted_input_cut_json: '{' })).toThrow();
    for (const [key, limit] of [
      ['input_snapshot_json', 8192],
      ['destination_json', 4096],
    ] as const) {
      const base = JSON.stringify({ value: 'é' });
      const exact = base + ' '.repeat(limit - Buffer.byteLength(base));
      expect(() => f.insert('SEARCH', 'SENT', { [key]: exact })).not.toThrow();
      expect(() => f.insert('SEARCH', 'SENT', { [key]: exact + ' ' })).toThrow();
    }
  });

  it.each([false, true])('authenticates a real schema64 SAPBK02 before validating old cuts (corrupt: %s)', async (corrupt) => {
    const f = fixture();
    f.database.run("INSERT INTO app_installations VALUES ('archive-installation',43119,1,NULL,NULL)");
    const id = f.insert('SEARCH', 'SUCCEEDED', corrupt ? { accepted_input_cut_json: '{}' } : {});
    const inventory = readBackupInventory(f.database);
    f.database.disableWriteAheadLog();
    f.database.close();
    const credentials = new InMemorySecureCredentialStore();
    const key = await ensureBackupKey(credentials);
    const archivePath = join(harness.temporaryDirectory(), 'synthetic.sapbk');
    await writeBackupArchive({
      key,
      databasePath: f.databasePath,
      archivePath,
      manifest: { createdAtMs: nowMs, installationId: 'archive-installation', schemaVersion: 64, inventory },
    });
    key.fill(0);
    const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
    const before = [hash(f.databasePath), hash(archivePath)];
    const dataDir = harness.temporaryDirectory();
    const dependencies = {
      dataDir,
      dbPath: join(dataDir, 'sapilume.db'),
      credentials,
      migrationsDir: defaultMigrationsDir,
      sqliteBusyTimeoutMs: 1000,
      physicalFiles: baselineDatabasePhysicalFiles,
      databasePolicy: productionDatabasePlatformPolicy,
    };
    if (corrupt) await expect(stageRestoredDatabase(dependencies, archivePath)).rejects.toThrow('CHECK constraint failed');
    else {
      const staged = await stageRestoredDatabase(dependencies, archivePath);
      try {
        expect(staged.preview).toMatchObject({ schemaVersion: 64, inventory });
        expect(staged.stagingDb.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
        expect(decodeAttempt(row(staged.stagingDb, id))).toMatchObject({ state: 'SUCCEEDED', actualCredits: 1 });
      } finally {
        staged.stagingDb.close();
      }
    }
    expect([hash(f.databasePath), hash(archivePath)]).toEqual(before);
    expect(existsSync(dependencies.dbPath)).toBe(false);
  });

  it('rejects a matching fractional row and cut instead of relying on their mismatch', () => {
    const old = fixture();
    const cut = JSON.stringify({ planId: old.operation.initialPlanId, roundOrdinal: 1.5, queryDigest: digest });
    old.insert('SEARCH', 'SENT', { round_ordinal: 1.5, accepted_input_cut_json: cut });
    const before = snapshot(old.database);
    expect(() => runMigrations(old.database, defaultMigrationsDir)).toThrow();
    expect(snapshot(old.database)).toEqual(before);
    const current = fixture(65);
    const currentCut = JSON.stringify({ planId: current.operation.initialPlanId, roundOrdinal: 1.5, queryDigest: digest });
    expect(() => current.insert('SEARCH', 'SENT', { round_ordinal: 1.5, accepted_input_cut_json: currentCut })).toThrow();
    const id = current.insert('SEARCH', 'SENT');
    expect(() =>
      current.database.run('UPDATE se_external_search_attempts SET round_ordinal=1.5, accepted_input_cut_json=? WHERE attempt_id=?', currentCut, id),
    ).toThrow();
  });

  it('preserves all columns in the old eight-state SEARCH/FETCH matrix and normalizes only pre-response uncertainty', () => {
    const f = fixture();
    const ids = (['SEARCH', 'FETCH'] as const).flatMap((kind) => states.map((state) => f.insert(kind, state)));
    const before = ids.map((id) => row(f.database, id));
    const unrelated = snapshot(f.database).data.filter(
      ([name]) => name !== 'sl_schema_metadata' && name !== 'sl_schema_migrations' && name !== 'se_external_search_attempts',
    );
    expect(runMigrations(f.database, defaultMigrationsDir)).toEqual([65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    ids.forEach((id, index) => {
      const old = before[index]!;
      const next = row(f.database, id);
      expect(next).toEqual({ ...old, accepted_input_cut_json: old.state === 'SENT_UNKNOWN' ? JSON.stringify(UNKNOWN) : old.accepted_input_cut_json });
      expect(() => decodeAttempt(next)).not.toThrow();
    });
    expect(
      snapshot(f.database).data.filter(([name]) => name !== 'sl_schema_metadata' && name !== 'sl_schema_migrations' && name !== 'se_external_search_attempts'),
    ).toEqual(unrelated);
    expect(f.database.all('PRAGMA foreign_key_check')).toEqual([]);
    const after = snapshot(f.database);
    expect(runMigrations(f.database, defaultMigrationsDir)).toEqual([]);
    expect(snapshot(f.database)).toEqual(after);
  });

  it.each(['initial', 'current', 'both'] as const)('redacts missing %s plan payload after validating old rows without altering terminal facts', (missing) => {
    const f = fixture();
    const ids = (['SEARCH', 'FETCH'] as const).flatMap((kind) => states.map((state) => f.insert(kind, state)));
    f.database.run(
      `UPDATE se_external_search_operations SET status='COMPLETED', initial_plan_id=?,current_plan_id=?`,
      missing === 'current' ? f.operation.initialPlanId : randomUUID(),
      missing === 'initial' ? f.operation.currentPlanId : randomUUID(),
    );
    const before = ids.map((id) => row(f.database, id));
    expect(runMigrations(f.database, defaultMigrationsDir)).toEqual([65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    ids.forEach((id, index) => {
      const old = before[index]!;
      const next = row(f.database, id);
      expect(next).toEqual({
        ...old,
        input_snapshot_json: null,
        accepted_input_cut_json: JSON.stringify(REDACTED),
        destination_json: JSON.stringify(
          old.attempt_kind === 'SEARCH'
            ? { adapter: 'TAVILY_SEARCH_V1', destinationFingerprint: f.operation.destinationFingerprint }
            : { egressClass: 'PUBLIC_HTTPS_SSRF_GUARDED' },
        ),
      });
      expect(() => decodeAttempt(next)).not.toThrow();
      expect(JSON.stringify(next)).not.toContain('MG_PRIVATE');
    });
    expect(f.repository.read(f.operation.operationId)?.status).toBe('COMPLETED');
  });

  it.each(['QUEUED', 'COMPLETED'] as const)('allows real plan DELETE across all eight states while preserving a %s operation boundary', (status) => {
    const f = fixture(65);
    const ids = (['SEARCH', 'FETCH'] as const).flatMap((kind) =>
      states.map((state) => f.insert(kind, state, state === 'SENT_UNKNOWN' ? { accepted_input_cut_json: JSON.stringify(UNKNOWN) } : {})),
    );
    f.database.run('UPDATE se_external_search_operations SET status=?', status);
    const before = ids.map((id) => row(f.database, id));
    expect(f.database.run('DELETE FROM cg_external_evidence_query_plans WHERE plan_id=?', f.operation.initialPlanId).changes).toBe(1);
    ids.forEach((id, index) => {
      const { input_snapshot_json: _input, accepted_input_cut_json: _cut, destination_json: _destination, ...facts } = row(f.database, id);
      const { input_snapshot_json: _oldInput, accepted_input_cut_json: _oldCut, destination_json: _oldDestination, ...oldFacts } = before[index]!;
      expect(facts).toEqual(oldFacts);
      expect(decodeAttempt(row(f.database, id)).acceptedInputCut).toEqual(REDACTED);
    });
    expect(f.repository.read(f.operation.operationId)?.status).toBe(status === 'QUEUED' ? 'INVALIDATED' : 'COMPLETED');
    expect(f.database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it.each([
    ['SENT', '{}'],
    ['SUCCEEDED', '{}'],
    ['FAILED_TERMINAL', '{"roundOrdinal":1}'],
    ['SENT_UNKNOWN', '{"roundOrdinal":1}'],
  ] as const)('rolls back invalid old %s cut %s before missing-plan redaction', (state, cut) => {
    const f = fixture();
    f.insert('SEARCH', state, { accepted_input_cut_json: cut });
    f.database.run('UPDATE se_external_search_operations SET initial_plan_id=?', randomUUID());
    const before = snapshot(f.database);
    expect(() => runMigrations(f.database, defaultMigrationsDir)).toThrow();
    expect(snapshot(f.database)).toEqual(before);
    expect(f.database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 64 });
  });

  it.each(['sent_at_ms', 'actual_credits', 'actual_bytes', 'known_cost_microusd', 'response_status', 'response_digest'] as const)(
    'does not launder old empty unknown cuts carrying %s facts',
    (field) => {
      const f = fixture();
      f.insert('SEARCH', 'SENT_UNKNOWN', { [field]: field === 'response_digest' ? digest : field === 'response_status' ? 200 : 0 });
      const before = snapshot(f.database);
      expect(() => runMigrations(f.database, defaultMigrationsDir)).toThrow();
      expect(snapshot(f.database)).toEqual(before);
    },
  );

  it('uses equivalent strict SQL INSERT/UPDATE and decoder guards for live SEARCH cuts', () => {
    const f = fixture(65);
    const id = f.insert('SEARCH', 'SENT');
    const original = row(f.database, id);
    const live = JSON.parse(original.accepted_input_cut_json!);
    const bad = [
      {},
      { roundOrdinal: 1 },
      { ...live, extra: 1 },
      { ...live, planId: null },
      { ...live, planId: live.planId + '\u0000x' },
      { ...live, roundOrdinal: 1.5 },
      { ...live, roundOrdinal: '1' },
      { ...live, roundOrdinal: true },
      { ...live, roundOrdinal: null },
      { ...live, roundOrdinal: 2 },
      { ...live, queryDigest: 'D'.repeat(64) },
      { ...live, queryDigest: digest + '0' },
      { ...live, queryDigest: 'e'.repeat(64) },
      { schema: UNKNOWN.schema },
      { ...REDACTED, extra: 1 },
      { schema: REDACTED.schema },
      { ...REDACTED, reason: 'OTHER' },
      [],
      null,
    ];
    for (const value of bad) {
      const cut = JSON.stringify(value);
      expect(() => f.insert('SEARCH', 'SENT', { accepted_input_cut_json: cut })).toThrow();
      expect(() => f.database.run('UPDATE se_external_search_attempts SET accepted_input_cut_json=? WHERE attempt_id=?', cut, id)).toThrow();
      expect(() => decodeAttempt({ ...original, accepted_input_cut_json: cut })).toThrow();
      expect(row(f.database, id)).toEqual(original);
    }
    for (const round of ['1', '1.0', '1e0']) {
      const cut = `{"planId":"${live.planId}","roundOrdinal":${round},"queryDigest":"${digest}"}`;
      const valid = f.insert('SEARCH', 'SENT', { accepted_input_cut_json: cut });
      expect(decodeAttempt(row(f.database, valid)).roundOrdinal).toBe(1);
    }
    const duplicate = `{"planId":"${live.planId}","planId":"${live.planId}","roundOrdinal":1,"queryDigest":"${digest}"}`;
    expect(() => f.insert('SEARCH', 'SENT', { accepted_input_cut_json: duplicate })).toThrow();
    expect(() =>
      f.insert('SEARCH', 'SENT', { request_digest: digest + '\u0000x', accepted_input_cut_json: JSON.stringify({ ...live, queryDigest: digest + '\u0000x' }) }),
    ).toThrow();
  });

  it('keeps full UUIDs and decoded UTF-8 URL byte limits aligned with the original stored result boundary', () => {
    const f = fixture(65);
    for (const resultId of [randomUUID(), '00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff']) {
      for (const value of ['a'.repeat(4096), 'é'.repeat(2048)]) {
        const id = f.insert('FETCH', 'SENT', { result_id: resultId, accepted_input_cut_json: JSON.stringify({ resultId, url: value }) });
        expect(() => decodeAttempt(row(f.database, id))).not.toThrow();
      }
    }
    const id = f.insert('FETCH', 'SENT');
    const original = row(f.database, id);
    const resultId = original.result_id!;
    for (const value of ['', 'a'.repeat(4097), 'é'.repeat(2048) + 'x', 'a'.repeat(3000) + '😀'.repeat(600)]) {
      const cut = JSON.stringify({ resultId, url: value });
      expect(() => f.insert('FETCH', 'SENT', { result_id: resultId, accepted_input_cut_json: cut })).toThrow();
      expect(() => f.database.run('UPDATE se_external_search_attempts SET accepted_input_cut_json=? WHERE attempt_id=?', cut, id)).toThrow();
      expect(() => decodeAttempt({ ...original, accepted_input_cut_json: cut })).toThrow();
    }
    expect(() =>
      f.insert('FETCH', 'SENT', { result_id: resultId + '\u0000x', accepted_input_cut_json: JSON.stringify({ resultId: resultId + '\u0000x', url }) }),
    ).toThrow();
  });

  it('retains original JSON byte bounds and permits only the new proven-unsent durable cancellation shape', () => {
    const f = fixture(65);
    const cut = JSON.stringify({ planId: f.operation.initialPlanId, roundOrdinal: 1, queryDigest: digest });
    expect(() => f.insert('SEARCH', 'SENT', { accepted_input_cut_json: cut + ' '.repeat(8192 - Buffer.byteLength(cut)) })).not.toThrow();
    expect(() => f.insert('SEARCH', 'SENT', { accepted_input_cut_json: cut + ' '.repeat(8193 - Buffer.byteLength(cut)) })).toThrow();
    const cancelled = f.insert('SEARCH', 'CANCELLED_BEFORE_SEND', { intent_at_ms: nowMs + 1 });
    expect(decodeAttempt(row(f.database, cancelled))).toMatchObject({ state: 'CANCELLED_BEFORE_SEND', intentAtMs: nowMs + 1, sentAtMs: null });
    for (const state of states.filter((state) => state !== 'SENT_UNKNOWN'))
      expect(() => f.insert('SEARCH', state, { accepted_input_cut_json: JSON.stringify(UNKNOWN) })).toThrow();
    expect(() => f.insert('SEARCH', 'CANCELLED_BEFORE_SEND', { intent_at_ms: nowMs + 1, sent_at_ms: nowMs + 2 })).toThrow();
    expect(() => f.insert('SEARCH', 'CANCELLED_BEFORE_SEND', { intent_at_ms: nowMs + 1, accepted_input_cut_json: cut })).toThrow();
  });

  it.each(['50000', '9007199254740991', '9007199254740993', '9223372036854775807'])(
    'preserves SQLite allocator %s after deleting every old attempt',
    (high) => {
      const f = fixture();
      f.insert('SEARCH', 'RESERVED');
      f.database.run('DELETE FROM se_external_search_attempts');
      f.database.run("UPDATE sqlite_sequence SET seq=CAST(? AS INTEGER) WHERE name='se_external_search_attempts'", high);
      expect(runMigrations(f.database, defaultMigrationsDir)).toEqual([65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
      expect(f.database.get("SELECT CAST(seq AS TEXT) AS seq FROM sqlite_sequence WHERE name='se_external_search_attempts'")).toEqual({ seq: high });
      if (high === '9223372036854775807') expect(() => f.insert('SEARCH', 'RESERVED')).toThrow();
      else {
        const id = f.insert('SEARCH', 'RESERVED');
        expect(f.database.get('SELECT CAST(attempt_seq AS TEXT) AS seq FROM se_external_search_attempts WHERE attempt_id=?', id)).toEqual({
          seq: String(BigInt(high) + 1n),
        });
      }
    },
  );

  it.each(['publication', 'ledger'] as const)('rolls back schema, facts and sequence on %s failure and then retries the original runner', (stage) => {
    const f = fixture();
    f.insert('FETCH', 'SUCCEEDED');
    f.database.exec(
      stage === 'publication'
        ? "CREATE TEMP TRIGGER fail_65 BEFORE UPDATE ON sl_schema_metadata WHEN NEW.schema_version=65 BEGIN SELECT RAISE(ABORT,'synthetic MG failure'); END"
        : "CREATE TEMP TRIGGER fail_65 BEFORE INSERT ON sl_schema_migrations WHEN NEW.version=65 BEGIN SELECT RAISE(ABORT,'synthetic MG failure'); END",
    );
    const before = snapshot(f.database);
    expect(() => runMigrations(f.database, defaultMigrationsDir)).toThrow('synthetic MG failure');
    expect(snapshot(f.database)).toEqual(before);
    f.database.exec('DROP TRIGGER temp.fail_65');
    expect(runMigrations(f.database, defaultMigrationsDir)).toEqual([65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
    expect(f.database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
