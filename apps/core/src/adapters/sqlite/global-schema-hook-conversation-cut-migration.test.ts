import { createHash } from 'node:crypto';
import { copyFileSync, readdirSync, readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { ensureBackupKey, writeBackupArchive } from '../../composition/backup-archive.js';
import { baselineDatabasePhysicalFiles, stageRestoredDatabase } from '../../composition/backup-restore.js';
import { productionDatabasePlatformPolicy } from '../../composition/database-platform-policy.js';
import { createSourceEvidencePersistenceComposition } from '../../composition/source-evidence-persistence-composition.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { SourceConnectorAcceptanceInput } from '../../modules/source-evidence/source-evidence-contract.js';
import { InMemorySecureCredentialStore } from '../../platform/platform-adapter.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, join, runMigrations } from '../../test-support/global-schema-test-support.js';
import { readBackupInventory } from './backup-restore-support.js';
import { conversationCaptureLogicalIssue } from './source-conversation-capture-integrity.js';
import { CONNECTOR_LIVE_ORDER, CONNECTOR_UNKNOWN_LIVE_ORDER } from './source-evidence-sql.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);
const scope = { userId: 'user-1', agentRegistrationId: 'agent-1', connectorInstallationId: 'installation-1', nativeSessionId: 'session-1' };
const limits = { maxPendingEvents: 1000, maxPendingPayloadBytes: 100_000 };
function fixture(version = 75) {
  const migrations = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= version))
    copyFileSync(join(defaultMigrationsDir, name), join(migrations, name));
  const databasePath = join(harness.temporaryDirectory(), 'synthetic.db');
  const db = harness.databaseAt(databasePath);
  expect(runMigrations(db, migrations)).toHaveLength(version);
  db.exec("INSERT INTO uc_users VALUES ('user-1','en','done',1,1); INSERT INTO uc_agent_registrations VALUES ('agent-1','codex','primary',1,1)");
  const { repository } = createSourceEvidencePersistenceComposition(db, new ReadModelStore(db), process.platform);
  const evidence = new SourceEvidence(repository, { deletionBarrierFor: () => null });
  const sourceId = repository.transact(() => repository.ensureConversationSource(scope)).sourceId;
  return { db, repository, evidence, sourceId, databasePath };
}
function event(
  nativeTurnId: string,
  eventKind: SourceConnectorAcceptanceInput['eventKind'] = 'USER_PROMPT_SUBMITTED',
  origin: SourceConnectorAcceptanceInput['origin'] = 'LIVE',
): SourceConnectorAcceptanceInput {
  const payload = `${nativeTurnId}:${eventKind}`;
  return {
    ...scope,
    nativeTurnId,
    eventKind,
    origin,
    bridgeRequestId: `${nativeTurnId}-${eventKind}`,
    agentSessionGeneration: 1,
    permissionGeneration: 1,
    deletionGenerationObserved: 0,
    stopCycle: eventKind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
    stopHookActive: eventKind === 'ASSISTANT_STOP_OBSERVED' ? false : null,
    payloadSha256: `sha256:${createHash('sha256').update(payload).digest('hex')}`,
    payload,
    cwdHint: null,
    occurredAtMs: 1,
    capturedAtMs: 1,
  };
}
function accept(f: ReturnType<typeof fixture>, input: SourceConnectorAcceptanceInput) {
  return f.evidence.connectorCapture.accept(input, limits);
}
function cut(f: ReturnType<typeof fixture>, nativeTurnId: string) {
  accept(f, event(nativeTurnId));
  return f.evidence.connectorCapture.acceptedHookConversationCut(f.evidence.connectorCapture.findEvent(event(nativeTurnId))!)!;
}
function allocator(f: ReturnType<typeof fixture>) {
  return f.db.all("SELECT CAST(seq AS TEXT) AS seq, typeof(seq) AS type FROM sqlite_sequence WHERE name='se_connector_turns'");
}
function legacyTurn(
  f: ReturnType<typeof fixture>,
  seq: number,
  nativeTurnId: string,
  eventKind: SourceConnectorAcceptanceInput['eventKind'],
  origin: 'LIVE' | 'HISTORY_BACKFILL',
  observed = false,
) {
  const input = event(nativeTurnId, eventKind, origin),
    id = `${nativeTurnId}-${eventKind}`;
  f.db.run(
    `INSERT INTO se_connector_turns (acceptance_seq,acceptance_order_known,connector_turn_id,agent_registration_id,
    connector_installation_id,native_session_id,native_turn_id,event_kind,agent_session_generation_observed,permission_generation_observed,
    deletion_generation_observed,stop_cycle,stop_hook_active,payload_sha256,captured_at_ms,accepted_at_ms,capture_source_id,origin,live_observed_at_ms)
    VALUES (?,?,?,'agent-1','installation-1','session-1',?,?,1,1,0,?,?,?,1,1,?,?,?)`,
    seq,
    seq > 0 ? 1 : 0,
    id,
    nativeTurnId,
    eventKind,
    input.stopCycle,
    input.stopHookActive === null ? null : 0,
    input.payloadSha256.slice(7),
    f.sourceId,
    origin,
    observed ? 1 : null,
  );
  return id;
}

it('migrates only a provable upper fence, preserves legacy facts and resumes inference after a fresh pair', () => {
  const f = fixture(65);
  legacyTurn(f, 1, 'old', 'USER_PROMPT_SUBMITTED', 'LIVE');
  legacyTurn(f, 2, 'old', 'ASSISTANT_STOP_OBSERVED', 'LIVE');
  legacyTurn(f, 3, 'observed', 'USER_PROMPT_SUBMITTED', 'HISTORY_BACKFILL', true);
  legacyTurn(f, 4, 'observed', 'ASSISTANT_STOP_OBSERVED', 'HISTORY_BACKFILL', true);
  legacyTurn(f, 5, 'unobserved', 'ASSISTANT_STOP_OBSERVED', 'HISTORY_BACKFILL');
  legacyTurn(f, -1, 'unknown', 'USER_PROMPT_SUBMITTED', 'LIVE');
  const facts = () =>
    f.db.all('SELECT acceptance_seq,acceptance_order_known,connector_turn_id,origin,live_observed_at_ms FROM se_connector_turns ORDER BY acceptance_seq');
  const before = facts(),
    high = allocator(f);
  expect(runMigrations(f.db, defaultMigrationsDir)).toEqual([66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
  expect(facts()).toEqual(before);
  expect(allocator(f)).toEqual(high);
  expect(
    f.db.all(`SELECT acceptance_seq,live_order_unknown_before_seq AS fence FROM se_connector_turns
    WHERE live_order_unknown_before_seq IS NOT NULL ORDER BY acceptance_seq`),
  ).toEqual([
    { acceptance_seq: -1, fence: 5 },
    { acceptance_seq: 3, fence: 5 },
    { acceptance_seq: 4, fence: 5 },
  ]);
  expect(f.db.get('SELECT COUNT(*) AS n FROM se_connector_turns WHERE hook_target_cut_json IS NOT NULL OR first_live_observation_seq IS NOT NULL')).toEqual({
    n: 0,
  });
  expect(accept(f, event('observed')).outcome).toBe('NO_CHANGE_IDEMPOTENT');
  expect(allocator(f)).toEqual(high);
  expect(cut(f, 'before-fresh-pair').target).toBeNull();
  accept(f, event('fresh'));
  accept(f, event('fresh', 'ASSISTANT_STOP_OBSERVED'));
  expect(cut(f, 'after-fresh-pair').target?.nativeTurnId).toBe('fresh');
  expect(conversationCaptureLogicalIssue(f.db)).toBeNull();
  expect(f.db.all('PRAGMA foreign_key_check')).toEqual([]);
});

it('does not miss a NULL unknown fence beside a bounded legacy fence', () => {
  const f = fixture(65);
  legacyTurn(f, -1, 'bounded', 'USER_PROMPT_SUBMITTED', 'LIVE');
  expect(runMigrations(f.db, defaultMigrationsDir)).toEqual([66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
  legacyTurn(f, -2, 'unbounded', 'USER_PROMPT_SUBMITTED', 'LIVE');
  accept(f, event('fresh'));
  accept(f, event('fresh', 'ASSISTANT_STOP_OBSERVED'));
  expect(cut(f, 'command').target).toBeNull();
  expect(f.repository.hasUnknownConnectorLiveOrderSince(f.sourceId, 1)).toBe(true);
});

it('preserves prior positive and negative cuts when earlier HISTORY events are first observed LIVE after the commands', () => {
  const f = fixture();
  accept(f, event('historical', 'USER_PROMPT_SUBMITTED', 'HISTORY_BACKFILL'));
  accept(f, event('historical', 'ASSISTANT_STOP_OBSERVED', 'HISTORY_BACKFILL'));
  accept(f, event('original'));
  accept(f, event('original', 'ASSISTANT_STOP_OBSERVED'));
  const positive = cut(f, 'positive-command');
  const negative = cut(f, 'negative-command');
  expect(positive.target?.nativeTurnId).toBe('original');
  expect(negative.target).toBeNull();
  accept(f, event('historical'));
  accept(f, event('historical', 'ASSISTANT_STOP_OBSERVED'));
  expect(cut(f, 'later-command').target?.nativeTurnId).toBe('historical');
  expect(conversationCaptureLogicalIssue(f.db)).toBeNull();
  f.db.close();
  const reopened = harness.databaseAt(f.databasePath);
  expect(runMigrations(reopened, defaultMigrationsDir)).toEqual([]);
  const { repository } = createSourceEvidencePersistenceComposition(reopened, new ReadModelStore(reopened), process.platform);
  expect(repository.readConnectorHookCut(positive.commandTurnId)).toEqual(positive);
  expect(repository.readConnectorHookCut(negative.commandTurnId)).toEqual(negative);
  expect(reopened.all('PRAGMA foreign_key_check')).toEqual([]);
});

it('allocates one first observation even for an unknown original HISTORY acceptance and preserves gap on replay', () => {
  const f = fixture(65);
  const user = legacyTurn(f, -1, 'historical', 'USER_PROMPT_SUBMITTED', 'HISTORY_BACKFILL');
  const assistant = legacyTurn(f, -2, 'historical', 'ASSISTANT_STOP_OBSERVED', 'HISTORY_BACKFILL');
  runMigrations(f.db, defaultMigrationsDir);
  expect(accept(f, event('historical')).outcome).toBe('NO_CHANGE_IDEMPOTENT');
  const input = { ...event('historical', 'ASSISTANT_STOP_OBSERVED'), continuityGap: { code: 'SYNTHETIC', afterCursor: null } };
  expect(accept(f, input).outcome).toBe('NO_CHANGE_IDEMPOTENT');
  expect(f.repository.connectorLiveTurn(user)).toMatchObject({ acceptanceSeq: null, liveObservationSeq: 1, liveObservationHasGap: false });
  expect(f.repository.connectorLiveTurn(assistant)).toMatchObject({ acceptanceSeq: null, liveObservationSeq: 2, liveObservationHasGap: true });
  const before = f.db.all('SELECT * FROM se_connector_turns ORDER BY acceptance_seq'),
    high = allocator(f);
  accept(f, { ...event('historical', 'ASSISTANT_STOP_OBSERVED'), capturedAtMs: 999 });
  expect(f.db.all('SELECT * FROM se_connector_turns ORDER BY acceptance_seq')).toEqual(before);
  expect(allocator(f)).toEqual(high);
  expect(cut(f, 'command').target).toBeNull();
});

it('rolls back the allocator and all acceptance facts on observation or cut publication failure', () => {
  const f = fixture();
  accept(f, event('historical', 'USER_PROMPT_SUBMITTED', 'HISTORY_BACKFILL'));
  const high = allocator(f),
    before = f.db.all('SELECT * FROM se_connector_turns');
  f.db.exec(`CREATE TEMP TRIGGER reject_observation BEFORE UPDATE OF first_live_observation_seq ON se_connector_turns
    BEGIN SELECT RAISE(ABORT,'synthetic observation failure'); END`);
  expect(() => accept(f, event('historical'))).toThrow('synthetic observation failure');
  expect(allocator(f)).toEqual(high);
  expect(f.db.all('SELECT * FROM se_connector_turns')).toEqual(before);
  f.db.exec('DROP TRIGGER reject_observation');
  f.db.exec(`CREATE TEMP TRIGGER reject_hook_cut BEFORE UPDATE OF hook_target_cut_json ON se_connector_turns
    BEGIN SELECT RAISE(ABORT,'synthetic cut failure'); END`);
  const inbox = f.db.all('SELECT * FROM se_connector_inbox');
  expect(() => accept(f, event('command'))).toThrow('synthetic cut failure');
  expect(allocator(f)).toEqual(high);
  expect(f.db.all('SELECT * FROM se_connector_turns')).toEqual(before);
  expect(f.db.all('SELECT * FROM se_connector_inbox')).toEqual(inbox);
  f.db.exec('DROP TRIGGER reject_hook_cut');
  accept(f, event('historical'));
  expect(allocator(f)).toEqual([{ seq: '2', type: 'integer' }]);
});

it.each([9007199254740991n, 9007199254740993n, 9223372036854775807n])(
  'retains exhausted integer high-water %s without rounding or partial observation',
  (high) => {
    const f = fixture();
    accept(f, event('historical', 'USER_PROMPT_SUBMITTED', 'HISTORY_BACKFILL'));
    f.db.run("UPDATE sqlite_sequence SET seq=? WHERE name='se_connector_turns'", high);
    const before = f.db.all('SELECT * FROM se_connector_turns');
    expect(() => accept(f, event('historical'))).toThrow();
    expect(allocator(f)).toEqual([{ seq: String(high), type: 'integer' }]);
    expect(f.db.all('SELECT * FROM se_connector_turns')).toEqual(before);
    expect(conversationCaptureLogicalIssue(f.db)).toBeNull();
  },
);

it('uses the final safe observation integer once and atomically rejects the next acceptance', () => {
  const f = fixture();
  accept(f, event('historical', 'USER_PROMPT_SUBMITTED', 'HISTORY_BACKFILL'));
  f.db.run("UPDATE sqlite_sequence SET seq=? WHERE name='se_connector_turns'", 9007199254740990n);
  accept(f, event('historical'));
  expect(allocator(f)).toEqual([{ seq: '9007199254740991', type: 'integer' }]);
  expect(() => accept(f, event('new-command'))).toThrow();
  expect(allocator(f)).toEqual([{ seq: '9007199254740991', type: 'integer' }]);
  expect(f.db.get('SELECT COUNT(*) AS n FROM se_connector_turns')).toEqual({ n: 1 });
});

it.each(['missing', 'duplicate', 'real', 'null', 'negative', 'behind'] as const)(
  'rejects a %s original allocator without assigning an observation',
  (damage) => {
    const f = fixture();
    accept(f, event('historical', 'USER_PROMPT_SUBMITTED', 'HISTORY_BACKFILL'));
    if (damage === 'missing') f.db.run("DELETE FROM sqlite_sequence WHERE name='se_connector_turns'");
    if (damage === 'duplicate') f.db.run("INSERT INTO sqlite_sequence(name,seq) VALUES ('se_connector_turns',1)");
    if (damage === 'real') f.db.run("UPDATE sqlite_sequence SET seq=1.0 WHERE name='se_connector_turns'");
    if (damage === 'null') f.db.run("UPDATE sqlite_sequence SET seq=NULL WHERE name='se_connector_turns'");
    if (damage === 'negative') f.db.run("UPDATE sqlite_sequence SET seq=-1 WHERE name='se_connector_turns'");
    if (damage === 'behind') f.db.run("UPDATE sqlite_sequence SET seq=0 WHERE name='se_connector_turns'");
    const high = allocator(f),
      before = f.db.all('SELECT * FROM se_connector_turns');
    expect(() => accept(f, event('historical'))).toThrow();
    expect(allocator(f)).toEqual(high);
    expect(f.db.all('SELECT * FROM se_connector_turns')).toEqual(before);
    expect(conversationCaptureLogicalIssue(f.db)).not.toBeNull();
  },
);

it('starts an uninitialized allocator for an unobserved legacy negative HISTORY turn without inventing old order', () => {
  const f = fixture(65);
  legacyTurn(f, -1, 'historical', 'USER_PROMPT_SUBMITTED', 'HISTORY_BACKFILL');
  f.db.run("DELETE FROM sqlite_sequence WHERE name='se_connector_turns'");
  runMigrations(f.db, defaultMigrationsDir);
  expect(allocator(f)).toEqual([]);
  accept(f, event('historical'));
  expect(allocator(f)).toEqual([{ seq: '1', type: 'integer' }]);
  expect(f.db.get('SELECT acceptance_seq,first_live_observation_seq FROM se_connector_turns')).toEqual({ acceptance_seq: -1, first_live_observation_seq: 1 });
});

it('rolls back schema, columns and fences when publishing migration 66 fails', () => {
  const f = fixture(65);
  legacyTurn(f, -1, 'unknown', 'USER_PROMPT_SUBMITTED', 'LIVE');
  const schema = f.db.all('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name'),
    high = allocator(f);
  f.db.exec(`CREATE TEMP TRIGGER reject_schema_66 BEFORE UPDATE OF schema_version ON sl_schema_metadata
    WHEN NEW.schema_version=66 BEGIN SELECT RAISE(ABORT,'synthetic publication failure'); END`);
  expect(() => runMigrations(f.db, defaultMigrationsDir)).toThrow('synthetic publication failure');
  expect(f.db.all('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name')).toEqual(schema);
  expect(allocator(f)).toEqual(high);
  expect(f.db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 65 });
  f.db.exec('DROP TRIGGER reject_schema_66');
  expect(runMigrations(f.db, defaultMigrationsDir)).toEqual([66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
});

it('uses ordered source metadata and two indexed unknown-fence probes without sorting payloads', () => {
  const f = fixture();
  const plan = (sql: string, ...args: (string | number)[]) => f.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...args).map((row) => row.detail);
  const pair = plan(
    `SELECT connector_turn_id FROM se_connector_turns WHERE capture_source_id=? AND (${CONNECTOR_LIVE_ORDER})<?
    ORDER BY (${CONNECTOR_LIVE_ORDER}) DESC LIMIT 2`,
    f.sourceId,
    20,
  );
  expect(pair.some((line) => /SEARCH .* USING INDEX se_connector_turns_capture_source/u.test(line))).toBe(true);
  expect(pair.some((line) => /TEMP B-TREE|SCAN se_connector_turns/u.test(line))).toBe(false);
  for (const bound of ['IS NULL', '>= 10']) {
    const unknown = plan(
      `SELECT 1 FROM se_connector_turns WHERE capture_source_id=? AND (${CONNECTOR_UNKNOWN_LIVE_ORDER})
      AND live_order_unknown_before_seq ${bound} LIMIT 1`,
      f.sourceId,
    );
    expect(unknown.some((line) => /SEARCH .* USING .*INDEX se_connector_turns_unknown_live_order/u.test(line))).toBe(true);
    expect(unknown.some((line) => /TEMP B-TREE|SCAN se_connector_turns/u.test(line))).toBe(false);
  }
});

it('rejects a persisted cut with mismatched command, target or malformed metadata during restart validation', () => {
  const f = fixture();
  accept(f, event('pair'));
  accept(f, event('pair', 'ASSISTANT_STOP_OBSERVED'));
  const original = cut(f, 'command');
  expect(conversationCaptureLogicalIssue(f.db)).toBeNull();
  for (const value of [{ ...original, nativeSessionId: 'other-session' }, { ...original, target: { ...original.target!, nativeTurnId: 'other-turn' } }, {}]) {
    f.db.run('UPDATE se_connector_turns SET hook_target_cut_json=? WHERE connector_turn_id=?', JSON.stringify(value), original.commandTurnId);
    expect(conversationCaptureLogicalIssue(f.db)).not.toBeNull();
    expect(() => runMigrations(f.db, defaultMigrationsDir)).toThrow();
  }
  f.db.run('UPDATE se_connector_turns SET hook_target_cut_json=? WHERE connector_turn_id=?', JSON.stringify(original), original.commandTurnId);
  expect(runMigrations(f.db, defaultMigrationsDir)).toEqual([]);
});

it.each([65, 66])('authenticates a schema %s synthetic backup and preserves its order facts through real staging restore', async (version) => {
  const f = fixture(version);
  f.db.run("INSERT INTO app_installations VALUES ('hook-archive',43119,1,NULL,NULL)");
  if (version === 65) {
    legacyTurn(f, 1, 'historical', 'USER_PROMPT_SUBMITTED', 'HISTORY_BACKFILL', true);
    legacyTurn(f, 2, 'historical', 'ASSISTANT_STOP_OBSERVED', 'HISTORY_BACKFILL', true);
  } else {
    // Freeze genuine v66 facts without asking the current runtime owner to write an old schema.
    const user = legacyTurn(f, 1, 'historical', 'USER_PROMPT_SUBMITTED', 'HISTORY_BACKFILL', true);
    f.db.run('UPDATE se_connector_turns SET first_live_observation_seq=2,first_live_observation_has_gap=0 WHERE connector_turn_id=?', user);
    const assistant = legacyTurn(f, 3, 'historical', 'ASSISTANT_STOP_OBSERVED', 'LIVE');
    const assistantEvent = event('historical', 'ASSISTANT_STOP_OBSERVED');
    f.db.run(
      `INSERT INTO se_connector_inbox (inbox_id,connector_turn_id,bridge_request_id,payload_sha256,payload,status,due_at_ms,received_at_ms)
      VALUES ('historical-inbox',?,'historical-request',?,?,'accepted',1,1)`,
      assistant,
      assistantEvent.payloadSha256.slice(7),
      Buffer.from(assistantEvent.payload),
    );
    const command = legacyTurn(f, 4, 'command', 'USER_PROMPT_SUBMITTED', 'LIVE');
    const frozen = {
      ...scope,
      captureSourceId: f.sourceId,
      commandTurnId: command,
      commandNativeTurnId: 'command',
      commandAcceptanceSeq: 4,
      target: { connectorTurnId: assistant, nativeTurnId: 'historical', liveObservationSeq: 3 },
    };
    const { userId: _user, ...acceptedCut } = frozen;
    f.db.run('UPDATE se_connector_turns SET hook_target_cut_json=? WHERE connector_turn_id=?', JSON.stringify(acceptedCut), command);
  }
  const oldFacts = f.db.all('SELECT acceptance_seq,connector_turn_id,origin,live_observed_at_ms FROM se_connector_turns ORDER BY acceptance_seq');
  const high = allocator(f),
    inventory = readBackupInventory(f.db);
  const oldCut = version === 66 ? f.repository.readConnectorHookCut('command-USER_PROMPT_SUBMITTED') : null;
  const directory = harness.temporaryDirectory(),
    snapshotPath = join(directory, 'snapshot.db'),
    archivePath = join(directory, 'synthetic.sapbk');
  await f.db.backup(snapshotPath);
  const credentials = new InMemorySecureCredentialStore(),
    key = await ensureBackupKey(credentials);
  try {
    await writeBackupArchive({
      key,
      databasePath: snapshotPath,
      archivePath,
      manifest: { createdAtMs: 1, installationId: 'hook-archive', schemaVersion: version, inventory },
    });
  } finally {
    key.fill(0);
  }
  const digest = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
  const dataDir = harness.temporaryDirectory();
  const staged = await stageRestoredDatabase(
    {
      dataDir,
      dbPath: join(dataDir, 'target.db'),
      credentials,
      migrationsDir: defaultMigrationsDir,
      sqliteBusyTimeoutMs: 1000,
      physicalFiles: baselineDatabasePhysicalFiles,
      databasePolicy: productionDatabasePlatformPolicy,
    },
    archivePath,
  );
  try {
    expect(staged.preview).toMatchObject({ schemaVersion: version, inventory });
    expect(staged.stagingDb.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    expect(staged.stagingDb.all('SELECT acceptance_seq,connector_turn_id,origin,live_observed_at_ms FROM se_connector_turns ORDER BY acceptance_seq')).toEqual(
      oldFacts,
    );
    expect(staged.stagingDb.all("SELECT CAST(seq AS TEXT) AS seq,typeof(seq) AS type FROM sqlite_sequence WHERE name='se_connector_turns'")).toEqual(high);
    expect(conversationCaptureLogicalIssue(staged.stagingDb)).toBeNull();
    const { repository } = createSourceEvidencePersistenceComposition(staged.stagingDb, new ReadModelStore(staged.stagingDb), process.platform);
    const restored = new SourceEvidence(repository, { deletionBarrierFor: () => null });
    if (oldCut != null) {
      expect(restored.connectorCapture.acceptedHookConversationCut(restored.connectorCapture.findEvent(event('command'))!)).toEqual(oldCut);
      expect(restored.resolveHookConversationCut(oldCut)).toEqual({ state: 'PENDING' });
      expect(
        staged.stagingDb.get(
          'SELECT first_live_observation_seq FROM se_connector_turns WHERE event_kind=? AND native_turn_id=?',
          'USER_PROMPT_SUBMITTED',
          'historical',
        ),
      ).toEqual({ first_live_observation_seq: 2 });
    } else {
      expect(staged.stagingDb.all('SELECT first_live_observation_seq,live_order_unknown_before_seq,hook_target_cut_json FROM se_connector_turns')).toEqual(
        [0, 1].map(() => ({ first_live_observation_seq: null, live_order_unknown_before_seq: 2, hook_target_cut_json: null })),
      );
    }
    restored.connectorCapture.accept(event('fresh'), limits);
    restored.connectorCapture.accept(event('fresh', 'ASSISTANT_STOP_OBSERVED'), limits);
    restored.connectorCapture.accept(event('fresh-command'), limits);
    expect(restored.connectorCapture.acceptedHookConversationCut(restored.connectorCapture.findEvent(event('fresh-command'))!)?.target?.nativeTurnId).toBe(
      'fresh',
    );
    expect(staged.stagingDb.all('PRAGMA foreign_key_check')).toEqual([]);
  } finally {
    staged.stagingDb.close();
  }
  expect(createHash('sha256').update(readFileSync(archivePath)).digest('hex')).toBe(digest);
  expect(f.db.all('SELECT acceptance_seq,connector_turn_id,origin,live_observed_at_ms FROM se_connector_turns ORDER BY acceptance_seq')).toEqual(oldFacts);
});

it('rejects an earlier same-scope assistant substituted for the frozen adjacent pair', () => {
  const f = fixture();
  for (const pair of ['first', 'second']) {
    accept(f, event(pair));
    accept(f, event(pair, 'ASSISTANT_STOP_OBSERVED'));
  }
  const original = cut(f, 'command');
  expect(original.target?.nativeTurnId).toBe('second');
  const older = f.evidence.connectorCapture.findEvent(event('first', 'ASSISTANT_STOP_OBSERVED'))!;
  const facts = f.repository.connectorLiveTurn(older.connectorTurnId)!;
  const forged = {
    ...original,
    target: { connectorTurnId: older.connectorTurnId, nativeTurnId: older.nativeTurnId, liveObservationSeq: facts.liveObservationSeq! },
  };
  f.db.run('UPDATE se_connector_turns SET hook_target_cut_json=? WHERE connector_turn_id=?', JSON.stringify(forged), original.commandTurnId);
  expect(conversationCaptureLogicalIssue(f.db)).not.toBeNull();
  expect(() => runMigrations(f.db, defaultMigrationsDir)).toThrow();
});

it('rejects an impossible upper fence below a known positive HISTORY acceptance', () => {
  const f = fixture(65);
  const id = legacyTurn(f, 3, 'historical', 'USER_PROMPT_SUBMITTED', 'HISTORY_BACKFILL', true);
  runMigrations(f.db, defaultMigrationsDir);
  // Simulate an authenticated but logically corrupt runtime database.
  f.db.pragmaValue('ignore_check_constraints=ON');
  try {
    f.db.run('UPDATE se_connector_turns SET live_order_unknown_before_seq=1 WHERE connector_turn_id=?', id);
  } finally {
    f.db.pragmaValue('ignore_check_constraints=OFF');
  }
  expect(conversationCaptureLogicalIssue(f.db)).not.toBeNull();
  expect(() => runMigrations(f.db, defaultMigrationsDir)).toThrow();
});

it.each(['command-gap', 'user-gap', 'unknown-fence'])('rejects a nonempty persisted target blocked by %s', (reason) => {
  const f = fixture();
  if (reason === 'unknown-fence') legacyTurn(f, -1, 'unknown', 'USER_PROMPT_SUBMITTED', 'LIVE');
  const gap = { code: 'SYNTHETIC_GAP', afterCursor: null };
  accept(f, { ...event('pair'), continuityGap: reason === 'user-gap' ? gap : null });
  const assistant = accept(f, event('pair', 'ASSISTANT_STOP_OBSERVED'));
  const command = { ...event('command'), continuityGap: reason === 'command-gap' ? gap : null };
  accept(f, command);
  const original = f.evidence.connectorCapture.acceptedHookConversationCut(f.evidence.connectorCapture.findEvent(command)!)!;
  expect(original.target).toBeNull();
  const target = f.repository.connectorLiveTurn(assistant.connectorTurnId)!;
  const forged = {
    ...original,
    target: { connectorTurnId: target.connectorTurnId, nativeTurnId: target.nativeTurnId, liveObservationSeq: target.liveObservationSeq! },
  };
  f.db.run('UPDATE se_connector_turns SET hook_target_cut_json=? WHERE connector_turn_id=?', JSON.stringify(forged), original.commandTurnId);
  expect(conversationCaptureLogicalIssue(f.db)).toContain('original adjacent pair');
  expect(() => runMigrations(f.db, defaultMigrationsDir)).toThrow();
});

it('rejects a substituted same-scope target through authenticated backup staging before enabling WAL', async () => {
  const f = fixture();
  f.db.run("INSERT INTO app_installations VALUES ('hook-corrupt-archive',43119,1,NULL,NULL)");
  for (const pair of ['first', 'second']) {
    accept(f, event(pair));
    accept(f, event(pair, 'ASSISTANT_STOP_OBSERVED'));
  }
  const original = cut(f, 'command');
  const older = f.evidence.connectorCapture.findEvent(event('first', 'ASSISTANT_STOP_OBSERVED'))!;
  const target = f.repository.connectorLiveTurn(older.connectorTurnId)!;
  const forged = {
    ...original,
    target: { connectorTurnId: target.connectorTurnId, nativeTurnId: target.nativeTurnId, liveObservationSeq: target.liveObservationSeq! },
  };
  f.db.run('UPDATE se_connector_turns SET hook_target_cut_json=? WHERE connector_turn_id=?', JSON.stringify(forged), original.commandTurnId);
  const directory = harness.temporaryDirectory(),
    snapshotPath = join(directory, 'snapshot.db'),
    archivePath = join(directory, 'synthetic.sapbk');
  await f.db.backup(snapshotPath);
  const credentials = new InMemorySecureCredentialStore(),
    key = await ensureBackupKey(credentials);
  try {
    await writeBackupArchive({
      key,
      databasePath: snapshotPath,
      archivePath,
      manifest: { createdAtMs: 1, installationId: 'hook-corrupt-archive', schemaVersion: 75, inventory: readBackupInventory(f.db) },
    });
  } finally {
    key.fill(0);
  }
  const digest = createHash('sha256').update(readFileSync(archivePath)).digest('hex'),
    dataDir = harness.temporaryDirectory();
  const enabled: string[] = [];
  const policy = {
    ...productionDatabasePlatformPolicy,
    openDatabase: (path: string, timeout: number) => {
      const db = productionDatabasePlatformPolicy.openDatabase(path, timeout);
      const enable = db.enableWriteAheadLog.bind(db);
      db.enableWriteAheadLog = () => {
        enabled.push(path);
        enable();
      };
      return db;
    },
  };
  await expect(
    stageRestoredDatabase(
      {
        dataDir,
        dbPath: join(dataDir, 'target.db'),
        credentials,
        migrationsDir: defaultMigrationsDir,
        sqliteBusyTimeoutMs: 1000,
        physicalFiles: baselineDatabasePhysicalFiles,
        databasePolicy: policy,
      },
      archivePath,
    ),
  ).rejects.toMatchObject({ code: 'INCOMPATIBLE_SCHEMA_FAMILY', message: expect.stringContaining('original adjacent pair') });
  expect(enabled).toEqual([]);
  expect(createHash('sha256').update(readFileSync(archivePath)).digest('hex')).toBe(digest);
  expect(readdirSync(dataDir).filter((name) => name.startsWith('.sapilume-restore-'))).toEqual([]);
});
