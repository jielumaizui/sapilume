import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteAgentRuntimeRepository } from './agent-runtime-repository.js';
import { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import { ContextDeadlineExceeded, ContextSelectionUnavailable, type ContextPort } from '../../modules/context/context-contract.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('global AgentRuntime repository', () => {
  it('coordinates, replays and reconciles more than the Control Center page size exactly', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);

    const delivered = repository.insertRunWithDelivery(
      {
        runId: 'run-1',
        turnId: 'turn-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        contextPermissionGeneration: 2,
        deletionGenerationObserved: 0,
        observability: 'OBSERVABLE',
        state: 'OPEN',
      },
      {
        outcome: 'INDEX_STALE',
        contextPackIdentity: null,
        durationMs: 7,
        content: null,
      },
      () => undefined,
    );

    expect(delivered).toMatchObject({
      record: { runId: 'run-1', turnId: 'turn-1' },
      delivery: { outcome: 'INDEX_STALE', contextPackIdentity: null },
    });
    expect(new AgentRuntime(repository, new DeterministicContextPort('context'), 1_500).requestRunStop('run-1')).toEqual({
      outcome: 'UNSUPPORTED_BY_CONNECTOR',
      detail: "This Agent connector observes run boundaries but cannot interrupt active work. Stop it in the Agent's native surface.",
    });
    expect(repository.findRunById('run-1')?.runStopResult).toBe('UNSUPPORTED_BY_CONNECTOR');
    expect(repository.listOpenRuns(10)).toEqual([
      {
        ...delivered.record,
        runStopResult: 'UNSUPPORTED_BY_CONNECTOR',
      },
    ]);
    for (let index = 2; index <= 102; index += 1) {
      repository.insertRunWithDelivery(
        {
          runId: `run-${index}`,
          turnId: `turn-${index}`,
          agentRegistrationId: 'agent-1',
          connectorInstallationId: 'installation-1',
          agentSessionGeneration: 1,
          nativeSessionId: index === 102 ? 'session-current' : `session-${index}`,
          nativeTurnId: `native-turn-${index}`,
          contextPermissionGeneration: 2,
          deletionGenerationObserved: 0,
          observability: 'OBSERVABLE',
          state: 'OPEN',
        },
        {
          outcome: 'INDEX_STALE',
          contextPackIdentity: null,
          durationMs: 1,
          content: null,
        },
        () => undefined,
      );
    }
    expect(
      repository.findLatestOpenRunForSession({
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-current',
      })?.runId,
    ).toBe('run-102');
    expect(
      repository.deleteRunsForAgentOutsideSession({
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        activeNativeSessionIds: ['session-current'],
      }),
    ).toBe(101);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_run_coordination_records')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_context_delivery_results')?.count).toBe(1);
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);
  });

  it('owns Context turns independently from SourceEvidence ConnectorTurns', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-owner-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);

    repository.insertRunWithDelivery(
      {
        runId: 'context-run-1',
        turnId: 'context-turn-without-source-capture',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        observability: 'OBSERVABLE',
        state: 'OPEN',
      },
      {
        outcome: 'INDEX_STALE',
        contextPackIdentity: null,
        durationMs: 1,
        content: null,
      },
      () => undefined,
    );

    expect(repository.findRunByTurnId('context-turn-without-source-capture')).toMatchObject({
      runId: 'context-run-1',
      turnId: 'context-turn-without-source-capture',
    });
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_connector_turns')?.count).toBe(0);
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);
  });

  it('rolls back both the run and delivery when the final owner check rejects', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-guard-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);

    expect(() =>
      repository.insertRunWithDelivery(
        {
          runId: 'rejected-run',
          turnId: 'rejected-turn',
          agentRegistrationId: 'agent-1',
          connectorInstallationId: 'installation-1',
          agentSessionGeneration: 1,
          nativeSessionId: 'session-1',
          nativeTurnId: 'native-turn-1',
          contextPermissionGeneration: 1,
          deletionGenerationObserved: 0,
          observability: 'OBSERVABLE',
          state: 'OPEN',
        },
        {
          outcome: 'UNAVAILABLE',
          contextPackIdentity: null,
          durationMs: 1,
          content: null,
        },
        () => {
          throw new Error('SESSION_CLOSED');
        },
      ),
    ).toThrow('SESSION_CLOSED');

    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_run_coordination_records')?.count).toBe(0);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_context_delivery_results')?.count).toBe(0);
  });

  it('keeps worker failure as UNAVAILABLE and true deadline as transient TIMEOUT', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-timeout-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const deterministic = new DeterministicContextPort('context');
    let preparedSignal: AbortSignal | undefined;
    const deadlineContext: ContextPort = {
      prepare: (request) => {
        preparedSignal = request.signal;
        return deterministic.prepare(request);
      },
      commit: () => {
        throw new ContextDeadlineExceeded();
      },
      readFrozen: (input) => deterministic.readFrozen(input),
      explanationSummary: (input) => deterministic.explanationSummary(input),
      explain: () => null,
      latestPackForCognition: () => null,
      qualifyEvidenceAnswer: (input) => deterministic.qualifyEvidenceAnswer(input),
      evidenceAnswerQualificationStatus: () => deterministic.evidenceAnswerQualificationStatus(),
      close: () => Promise.resolve(),
    };
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(database), deadlineContext, 1_500);

    const signal = new AbortController().signal;
    const result = await runtime.beginTurnAndDeliverContext(
      {
        turnId: 'timeout-turn',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        taskText: 'deadline test',
        currentCwd: null,
        signal,
      },
      () => 'ALLOWED',
    );

    expect(result).toMatchObject({ transient: true, outcome: 'TIMEOUT' });
    expect(preparedSignal).toBe(signal);
    const unavailableContext: ContextPort = {
      ...deadlineContext,
      prepare: () => Promise.reject(new ContextSelectionUnavailable()),
      commit: (prepared, committer) => committer(prepared),
    };
    const unavailableResult = await new AgentRuntime(new SqliteAgentRuntimeRepository(database), unavailableContext, 1_500).beginTurnAndDeliverContext(
      {
        turnId: 'unavailable-turn',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-unavailable',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        taskText: 'worker fault test',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(unavailableResult).toMatchObject({
      delivery: { outcome: 'UNAVAILABLE', contextPackIdentity: null },
    });
    const noPackResult = await new AgentRuntime(new SqliteAgentRuntimeRepository(database), unavailableContext, 0).beginTurnAndDeliverContext(
      {
        turnId: 'timeout-no-pack-turn',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-2',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        taskText: 'no-pack deadline test',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(noPackResult).toMatchObject({ transient: true, outcome: 'TIMEOUT' });
    for (const table of ['ct_context_packs']) {
      expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`)?.count).toBe(0);
    }
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_coordination_records')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_context_delivery_results')?.count).toBe(1);
  });

  it.each([9_000, 20_000])('records Context duration from the monotonic clock when wall time becomes %i', async (completedAtMs) => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-monotonic-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);

    let prepared = false;
    const context = new (class extends DeterministicContextPort {
      override async prepare(request: Parameters<ContextPort['prepare']>[0]) {
        const result = await super.prepare(request);
        prepared = true;
        return result;
      }
    })('stable context');
    const wallClock = vi.spyOn(Date, 'now').mockImplementation(() => (prepared ? completedAtMs : 10_000));
    const monotonicClock = vi.spyOn(performance, 'now').mockImplementation(() => (prepared ? 150 : 100));

    try {
      const result = await new AgentRuntime(new SqliteAgentRuntimeRepository(database), context, 1_500).beginTurnAndDeliverContext(
        {
          turnId: `monotonic-turn-${completedAtMs}`,
          userId: 'user-1',
          agentRegistrationId: 'agent-1',
          connectorInstallationId: 'installation-1',
          agentSessionGeneration: 1,
          nativeSessionId: 'session-1',
          nativeTurnId: `native-monotonic-turn-${completedAtMs}`,
          contextPermissionGeneration: 1,
          deletionGenerationObserved: 0,
          taskText: 'monotonic duration test',
          currentCwd: null,
          signal: new AbortController().signal,
        },
        () => 'ALLOWED',
      );

      expect(result).toMatchObject({ delivery: { outcome: 'EMPTY', durationMs: 50 } });
      expect(database.get<{ durationMs: number }>('SELECT duration_ms AS durationMs FROM ar_context_delivery_results')).toEqual({ durationMs: 50 });
    } finally {
      monotonicClock.mockRestore();
      wallClock.mockRestore();
    }
  });

  it('shares one terminal resolution for concurrent requests of the same turn', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-concurrent-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const deterministic = new DeterministicContextPort('shared context');
    let releasePrepare!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    let prepareCalls = 0;
    const context: ContextPort = {
      prepare: async (request) => {
        prepareCalls += 1;
        await gate;
        return deterministic.prepare(request);
      },
      commit: (prepared, committer) => deterministic.commit(prepared, committer),
      readFrozen: (input) => deterministic.readFrozen(input),
      explanationSummary: (input) => deterministic.explanationSummary(input),
      explain: () => null,
      latestPackForCognition: () => null,
      qualifyEvidenceAnswer: (input) => deterministic.qualifyEvidenceAnswer(input),
      evidenceAnswerQualificationStatus: () => deterministic.evidenceAnswerQualificationStatus(),
      close: () => Promise.resolve(),
    };
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(database), context, 1_500);
    const input = {
      turnId: 'concurrent-turn',
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      contextPermissionGeneration: 1,
      deletionGenerationObserved: 0,
      taskText: 'same turn',
      currentCwd: null,
      signal: new AbortController().signal,
    } as const;

    const first = runtime.beginTurnAndDeliverContext(input, () => 'ALLOWED');
    const duplicate = runtime.beginTurnAndDeliverContext(input, () => 'ALLOWED');
    releasePrepare();
    const [winner, replay] = await Promise.all([first, duplicate]);

    expect(prepareCalls).toBe(1);
    expect(replay).toEqual(winner);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_coordination_records')?.count).toBe(1);
  });
});
