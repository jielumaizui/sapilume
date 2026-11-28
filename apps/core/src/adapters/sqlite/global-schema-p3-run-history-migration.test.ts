import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRuntime, AgentRuntimeCommitRejected } from '../../modules/agent-runtime/agent-runtime.js';
import { RunFactLinkRecordSchema } from '../../modules/agent-runtime/agent-runtime-contract.js';
import { nativeRunKey } from '../../modules/agent-runtime/agent-runtime-identity.js';
import type { ContextPort } from '../../modules/context/context-contract.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { AgentRunFactViewSchema } from '../loopback-http/contracts/agent-runtime.js';
import { SqliteAgentRuntimeRepository } from './agent-runtime-repository.js';
import { SqliteContextRepository } from './context-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function databaseAtVersion33() {
  const migrationDirectory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((name) => /^00(?:0[1-9]|[12][0-9]|3[0-3])_.+\.sql$/u.test(name))
    .sort()) {
    copyFileSync(join(defaultMigrationsDir, name), join(migrationDirectory, name));
  }
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, migrationDirectory)).toHaveLength(33);
  return database;
}

describe('P3 Run history migration', () => {
  it('preserves legacy history, publishes provably unique native keys and leaves tuple conflicts detached', async () => {
    const database = databaseAtVersion33();
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    for (const [runId, turnId, nativeSessionId, nativeTurnId] of [
      ['run-unique', 'turn-unique', 'session-unique', 'native-turn-unique'],
      ['run-missing-identity', 'turn-missing-identity', 'session-missing-identity', ''],
      ['run-conflict-a', 'turn-conflict-a', 'session-conflict', 'native-turn-conflict'],
      ['run-conflict-b', 'turn-conflict-b', 'session-conflict', 'native-turn-conflict'],
    ] as const) {
      database.run(
        `INSERT INTO ar_run_coordination_records (
           run_id, turn_id, agent_registration_id, connector_installation_id,
           agent_session_generation, native_session_id, native_turn_id,
           context_permission_generation, deletion_generation_observed,
           observability, state, created_at_ms
         ) VALUES (?, ?, 'agent-1', 'installation-1', 1, ?, ?, 1, 0, 'OBSERVABLE', 'OPEN', 1)`,
        runId,
        turnId,
        nativeSessionId,
        nativeTurnId,
      );
      database.run(
        `INSERT INTO ar_context_delivery_results (
           delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms
         ) VALUES (?, ?, 'UNAVAILABLE', NULL, 5, 1)`,
        `delivery-${runId}`,
        runId,
      );
    }
    database.run(
      `UPDATE ar_context_delivery_results
       SET outcome = 'PREPARED', context_pack_identity = 'legacy-pack-identity'
       WHERE run_id = 'run-unique'`,
    );
    database.run(
      `INSERT INTO ct_context_packs (
         pack_id, pack_identity, request_identity, run_id, agent_registration_id,
         connector_installation_id, agent_session_generation, native_session_id,
         native_turn_id, context_permission_generation, deletion_generation_observed,
         cognition_watermark, renderer_version, rendered_content, truncated,
         evaluated_at_ms, created_at_ms, evidence_answer_state, evidence_answer_reason_code
       ) VALUES (
         'legacy-pack', 'legacy-pack-identity', 'legacy-pack-request', 'run-unique', 'agent-1',
         'installation-1', 1, 'session-unique', 'native-turn-unique', 1, 0,
         0, 'v14', 'legacy Context must not replay', 0, 1, 1, 'EVIDENCE_LIST_ONLY', 'NO_EVIDENCE'
       )`,
    );

    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71,
      72, 73, 74, 75,
    ]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    expect(
      database.get<{ run_key: string; observability: string }>(`SELECT run_key, observability FROM ar_run_coordination_records WHERE run_id = 'run-unique'`),
    ).toEqual({
      run_key: nativeRunKey({
        restoreEpoch: 0,
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-unique',
        nativeTurnId: 'native-turn-unique',
      }),
      observability: 'UNOBSERVABLE',
    });
    expect(
      database.all<{ run_id: string; run_key: string }>(
        `SELECT run_id, run_key FROM ar_run_coordination_records
       WHERE run_id LIKE 'run-conflict-%' OR run_id = 'run-missing-identity'
       ORDER BY run_id`,
      ),
    ).toEqual([
      { run_id: 'run-conflict-a', run_key: 'legacy:run-conflict-a' },
      { run_id: 'run-conflict-b', run_key: 'legacy:run-conflict-b' },
      { run_id: 'run-missing-identity', run_key: 'legacy:run-missing-identity' },
    ]);
    const repository = new SqliteAgentRuntimeRepository(database);
    expect(repository.listRunsPage({ agentRegistrationId: null, state: null, after: null, limit: 10 }).runs).toEqual(
      expect.arrayContaining([expect.objectContaining({ runId: 'run-missing-identity', runKey: 'legacy:run-missing-identity', nativeTurnId: '' })]),
    );
    expect(repository.inspectRun('run-missing-identity', 10)).toMatchObject({ run: { runId: 'run-missing-identity', nativeTurnId: '' } });
    const contextRepository = new SqliteContextRepository(database);
    expect(database.get(`SELECT legacy FROM ct_context_packs WHERE pack_id = 'legacy-pack'`)).toEqual({ legacy: 1 });
    expect(contextRepository.readFrozen({ runId: 'run-unique', nativeTurnId: 'native-turn-unique', packIdentity: 'legacy-pack-identity' })).toBeNull();
    expect(database.get(`SELECT rendered_content FROM ct_context_packs WHERE pack_id = 'legacy-pack'`)).toEqual({
      rendered_content: 'legacy Context must not replay',
    });
    const context = {
      readFrozen: contextRepository.readFrozen.bind(contextRepository),
      explanationSummary: contextRepository.explanationSummary.bind(contextRepository),
    } as unknown as ContextPort;
    const runtime = new AgentRuntime(repository, context, 1_500, () => ({
      conversationCaptureGeneration: 0,
      eligible: true,
      contextPermissionGeneration: 1,
      deletionGenerationObserved: 0,
    }));
    await expect(
      runtime.requestContextForRun(
        {
          conversationCaptureGeneration: 0,
          turnId: repository.findRunById('run-unique')!.turnId,
          userId: 'user-1',
          agentRegistrationId: 'agent-1',
          connectorInstallationId: 'installation-1',
          agentSessionGeneration: 1,
          nativeSessionId: 'session-unique',
          nativeTurnId: 'native-turn-unique',
          contextPermissionGeneration: 1,
          deletionGenerationObserved: 0,
          taskText: 'same native turn after upgrade',
          currentCwd: null,
          signal: new AbortController().signal,
        },
        () => 'ALLOWED',
      ),
    ).rejects.toBeInstanceOf(AgentRuntimeCommitRejected);
    expect(
      database.get(
        `SELECT exposure_id, request_kind, status, outcome, handoff
       FROM ar_context_delivery_results WHERE run_id = 'run-unique'`,
      ),
    ).toEqual({
      exposure_id: 'delivery-run-unique',
      request_kind: 'INITIAL',
      status: 'SETTLED',
      outcome: 'PREPARED',
      handoff: 'UNCONFIRMED',
    });
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    const plan = (sql: string, ...parameters: readonly (string | number)[]) =>
      database
        .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...parameters)
        .map(({ detail }) => detail)
        .join('\n');
    expect(plan(`SELECT run_id FROM ar_context_delivery_results WHERE status = 'PREPARING'`)).toContain('ar_context_exposure_preparing_idx');
    expect(
      plan(
        `SELECT run_id FROM ar_run_coordination_records
         WHERE agent_registration_id = ? AND state = 'OPEN' AND observability = 'OBSERVABLE'`,
        'agent-1',
      ),
    ).toContain('ar_run_open_observable_idx');
    expect(plan(`SELECT run_id FROM ar_run_coordination_records WHERE state = ? ORDER BY created_at_ms DESC, run_id DESC LIMIT 51`, 'OPEN')).toContain(
      'ar_run_state_created_idx',
    );
    expect(
      plan(
        `SELECT run_id FROM ar_run_coordination_records
         WHERE agent_registration_id = ? ORDER BY created_at_ms DESC, run_id DESC LIMIT 51`,
        'agent-1',
      ),
    ).toContain('ar_run_agent_created_idx');
    expect(
      plan(
        `SELECT run_id FROM ar_run_coordination_records
         WHERE agent_registration_id = ? AND state = ?
         ORDER BY created_at_ms DESC, run_id DESC LIMIT 51`,
        'agent-1',
        'OPEN',
      ),
    ).toContain('ar_run_agent_state_created_idx');
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([]);
  });

  it('rolls back the SQL rebuild and native-key publication together when schema publication fails', () => {
    const database = databaseAtVersion33();
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    database.run(
      `INSERT INTO ar_run_coordination_records (
         run_id, turn_id, agent_registration_id, connector_installation_id,
         agent_session_generation, native_session_id, native_turn_id,
         context_permission_generation, deletion_generation_observed,
         observability, state, created_at_ms
       ) VALUES ('run-rollback', 'turn-rollback', 'agent-1', 'installation-1',
                 1, 'session-1', 'native-turn-1', 1, 0, 'OBSERVABLE', 'OPEN', 1)`,
    );
    const schema = database.all(`SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name`);
    const ledger = database.all(`SELECT * FROM sl_schema_migrations ORDER BY version`);
    database.exec(`CREATE TEMP TRIGGER reject_schema_34 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 34 BEGIN SELECT RAISE(ABORT, 'synthetic schema publication failure'); END`);

    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic schema publication failure');
    expect(database.all(`SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name`)).toEqual(schema);
    expect(database.all(`SELECT * FROM sl_schema_migrations ORDER BY version`)).toEqual(ledger);
    expect(database.get(`SELECT run_id, turn_id FROM ar_run_coordination_records`)).toEqual({ run_id: 'run-rollback', turn_id: 'turn-rollback' });
    expect(database.get(`SELECT schema_version FROM sl_schema_metadata`)).toEqual({ schema_version: 33 });
    expect(database.pragmaValue<number>('foreign_keys')).toBe(1);
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);

    database.exec(`DROP TRIGGER reject_schema_34`);
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71,
      72, 73, 74, 75,
    ]);
    expect(database.get(`SELECT schema_version FROM sl_schema_metadata`)).toEqual({ schema_version: 75 });
  });

  it('enforces the exact source and Context fact-link branches in SQLite and shared read contracts', () => {
    const database = databaseAtVersion33();
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    database.run(
      `INSERT INTO ar_run_coordination_records (
         run_id, turn_id, agent_registration_id, connector_installation_id,
         agent_session_generation, native_session_id, native_turn_id,
         context_permission_generation, deletion_generation_observed,
         observability, state, created_at_ms
       ) VALUES ('run-1', 'turn-1', 'agent-1', 'installation-1',
                 1, 'session-1', 'native-turn-1', 1, 0, 'OBSERVABLE', 'OPEN', 1)`,
    );
    database.run(
      `INSERT INTO ar_context_delivery_results (
         delivery_id, run_id, outcome, context_pack_identity, duration_ms, created_at_ms
       ) VALUES ('exposure-1', 'run-1', 'UNAVAILABLE', NULL, 1, 1)`,
    );
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71,
      72, 73, 74, 75,
    ]);

    const insert = (values: readonly (string | number | null)[]) =>
      database.run(
        `INSERT INTO ar_run_fact_links (
           link_id, run_id, exposure_id, kind, source_id, source_revision_id, evidence_span_id,
           native_session_id, native_turn_id, cognition_id, cognitive_revision_id, ordinal, created_at_ms
         ) VALUES (?, 'run-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        ...values,
      );
    expect(() =>
      insert(['source-valid', null, 'SOURCE_TURN', 'source-1', 'revision-1', 'span-1', 'session-1', 'native-turn-1', null, null, null]),
    ).not.toThrow();
    expect(() => insert(['context-valid', 'exposure-1', 'CONTEXT_COGNITION', null, null, null, null, null, 'cognition-1', 'cognitive-1', 0])).not.toThrow();
    expect(() => insert(['source-no-revision', null, 'SOURCE_TURN', 'source-1', null, 'span-1', 'session-1', 'native-turn-1', null, null, null])).toThrow();
    expect(() => insert(['source-no-span', null, 'SOURCE_RESULT', 'source-1', 'revision-1', null, 'session-1', 'native-turn-1', null, null, null])).toThrow();
    expect(() => insert(['source-no-native-turn', null, 'SOURCE_TURN', 'source-1', 'revision-1', 'span-1', 'session-1', null, null, null, null])).toThrow();
    expect(() =>
      insert(['source-with-exposure', 'exposure-1', 'SOURCE_TURN', 'source-1', 'revision-1', 'span-1', 'session-1', 'native-turn-1', null, null, null]),
    ).toThrow();
    expect(() => insert(['context-no-exposure', null, 'CONTEXT_COGNITION', null, null, null, null, null, 'cognition-1', 'cognitive-1', 1])).toThrow();
    expect(() =>
      insert(['context-with-source', 'exposure-1', 'CONTEXT_COGNITION', 'source-1', null, null, null, null, 'cognition-1', 'cognitive-1', 1]),
    ).toThrow();

    const sourceFact = {
      linkId: 'source-contract',
      runId: 'run-1',
      exposureId: null,
      kind: 'SOURCE_TURN',
      sourceId: 'source-1',
      sourceRevisionId: 'revision-1',
      evidenceSpanId: 'span-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      cognitionId: null,
      cognitiveRevisionId: null,
      ordinal: null,
      createdAtMs: 1,
    } as const;
    expect(RunFactLinkRecordSchema.safeParse(sourceFact).success).toBe(true);
    expect(RunFactLinkRecordSchema.safeParse({ ...sourceFact, evidenceSpanId: null }).success).toBe(false);
    expect(RunFactLinkRecordSchema.safeParse({ ...sourceFact, exposureId: 'exposure-1' }).success).toBe(false);
    const { runId: _runId, ...sourceView } = sourceFact;
    expect(AgentRunFactViewSchema.safeParse(sourceView).success).toBe(true);
    expect(AgentRunFactViewSchema.safeParse({ ...sourceView, nativeTurnId: null }).success).toBe(false);
    expect(
      AgentRunFactViewSchema.safeParse({
        ...sourceView,
        exposureId: 'exposure-1',
        kind: 'CONTEXT_COGNITION',
        sourceId: null,
        sourceRevisionId: null,
        evidenceSpanId: null,
        nativeSessionId: null,
        nativeTurnId: null,
        cognitionId: 'cognition-1',
        cognitiveRevisionId: 'cognitive-1',
        ordinal: 0,
      }).success,
    ).toBe(true);
  });
});
