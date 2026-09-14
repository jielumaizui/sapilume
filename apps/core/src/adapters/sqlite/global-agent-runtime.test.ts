import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqliteAgentRuntimeRepository } from './agent-runtime-repository.js';
import { AgentRuntime, AgentRuntimeCommitRejected } from '../../modules/agent-runtime/agent-runtime.js';
import { ContextDeadlineExceeded, ContextSelectionUnavailable, type ContextPort } from '../../modules/context/context-contract.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];
const runBudget = {
  refreshLimit: 2,
  contextConfigRevision: 0,
  contextTimeoutMs: 1_500,
  contextMaxItems: 20,
  contextMaxChars: 2_200,
} as const;
const eligibleContext = () => ({ eligible: true, contextPermissionGeneration: 1, deletionGenerationObserved: 0 });
const ineligibleContext = () => ({ eligible: false, contextPermissionGeneration: 0, deletionGenerationObserved: 0 });

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('global AgentRuntime repository', () => {
  it('keeps boundary truth monotonic and records bounded handoff evidence only for PREPARED Context', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-observation-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);
    const runtime = new AgentRuntime(repository, new DeterministicContextPort(), 1_500, eligibleContext);
    const begun = repository.beginInitialExposure(
      {
        runId: 'run-observed',
        turnId: 'turn-observed',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-observed',
        initialContextEligible: true,
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        ...runBudget,
        observability: 'OBSERVABLE',
        state: 'OPEN',
      },
      'exposure-observed',
    );
    const delivery = repository.settleExposure({
      runId: begun.record.runId,
      exposureId: begun.exposureId,
      outcome: 'PREPARED',
      detailCode: null,
      contextPackIdentity: 'pack-observed',
      durationMs: 1,
    });

    const handoff = {
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-observed',
      runId: begun.record.runId,
      exposureId: delivery.exposureId,
      observedAtMs: 10,
    } as const;
    expect(runtime.reportContextHandoff({ ...handoff, reportId: 'failure-1', handoff: 'FAILED' })).toEqual({
      outcome: 'RECORDED',
      handoff: 'FAILED',
    });
    expect(runtime.reportContextHandoff({ ...handoff, reportId: 'success-1', handoff: 'REPORTED' })).toEqual({
      outcome: 'RECORDED',
      handoff: 'REPORTED',
    });
    expect(runtime.reportContextHandoff({ ...handoff, reportId: 'success-2', handoff: 'REPORTED' })).toEqual({
      outcome: 'ALREADY_RECORDED',
      handoff: 'REPORTED',
    });
    expect(runtime.reportContextHandoff({ ...handoff, reportId: 'success-1', handoff: 'FAILED' })).toEqual({
      outcome: 'REPORT_CONFLICT',
      handoff: 'REPORTED',
    });

    const boundary = {
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-observed',
      observedAtMs: 20,
    } as const;
    expect(runtime.observeRunBoundary({ ...boundary, eventId: 'stop-unknown', boundary: 'UNKNOWN' })).toMatchObject({
      changed: true,
      record: { state: 'OPEN', stopObservedAtMs: 20 },
    });
    expect(runtime.observeRunBoundary({ ...boundary, eventId: 'terminal-1', boundary: 'TERMINAL' })).toMatchObject({
      changed: true,
      record: { state: 'ENDED', closeReason: 'NATIVE_TURN_END' },
    });
    expect(runtime.observeRunBoundary({ ...boundary, eventId: 'late-continuation', boundary: 'CONTINUATION_REQUESTED' })).toMatchObject({
      changed: false,
      record: { state: 'ENDED', closeReason: 'NATIVE_TURN_END' },
    });
    await expect(
      runtime.requestContextForRun(
        {
          turnId: 'turn-observed',
          userId: 'user-1',
          agentRegistrationId: 'agent-1',
          connectorInstallationId: 'installation-1',
          agentSessionGeneration: 1,
          nativeSessionId: 'session-1',
          nativeTurnId: 'native-turn-observed',
          contextPermissionGeneration: 1,
          deletionGenerationObserved: 0,
          taskText: 'must not reopen an ended Run',
          currentCwd: null,
          signal: new AbortController().signal,
        },
        () => 'ALLOWED',
      ),
    ).rejects.toBeInstanceOf(AgentRuntimeCommitRejected);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_context_delivery_results WHERE run_id = ?', begun.record.runId)?.count).toBe(1);
  });

  it('keeps more than the Control Center page size as history while detaching retired sessions', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);

    const begun = repository.beginInitialExposure(
      {
        runId: 'run-1',
        turnId: 'turn-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        initialContextEligible: true,
        contextPermissionGeneration: 2,
        deletionGenerationObserved: 0,
        ...runBudget,
        observability: 'OBSERVABLE',
        state: 'OPEN',
      },
      'exposure-1',
    );
    const delivery = repository.settleExposure({
      runId: begun.record.runId,
      exposureId: begun.exposureId,
      outcome: 'INDEX_STALE',
      detailCode: 'INDEX_STALE',
      contextPackIdentity: null,
      durationMs: 7,
    });

    expect(begun.record).toMatchObject({ runId: 'run-1', turnId: 'turn-1' });
    expect(delivery).toMatchObject({ exposureId: 'exposure-1', outcome: 'INDEX_STALE', contextPackIdentity: null });
    const runtime = new AgentRuntime(repository, new DeterministicContextPort('context'), 1_500, eligibleContext);
    const beforeStopRevision = repository.findRunById('run-1')!.revision;
    expect(runtime.requestRunStop('run-1')).toEqual({
      outcome: 'UNSUPPORTED_BY_CONNECTOR',
      detail: "This Agent connector observes run boundaries but cannot interrupt active work. Stop it in the Agent's native surface.",
    });
    expect(repository.findRunById('run-1')).toMatchObject({ runStopResult: 'UNSUPPORTED_BY_CONNECTOR', revision: beforeStopRevision + 1 });
    expect(runtime.requestRunStop('run-1')).toMatchObject({ outcome: 'UNSUPPORTED_BY_CONNECTOR' });
    expect(repository.findRunById('run-1')?.revision).toBe(beforeStopRevision + 1);
    expect(repository.listRunsPage({ agentRegistrationId: null, state: 'OPEN', after: null, limit: 10 }).runs).toEqual([
      { ...repository.findRunById('run-1')!, runStopResult: 'UNSUPPORTED_BY_CONNECTOR' },
    ]);
    for (let index = 2; index <= 102; index += 1) {
      const next = repository.beginInitialExposure(
        {
          runId: `run-${index}`,
          turnId: `turn-${index}`,
          agentRegistrationId: 'agent-1',
          connectorInstallationId: 'installation-1',
          agentSessionGeneration: 1,
          nativeSessionId: index === 102 ? 'session-current' : `session-${index}`,
          nativeTurnId: `native-turn-${index}`,
          initialContextEligible: true,
          contextPermissionGeneration: 2,
          deletionGenerationObserved: 0,
          ...runBudget,
          observability: 'OBSERVABLE',
          state: 'OPEN',
        },
        `exposure-${index}`,
      );
      repository.settleExposure({
        runId: next.record.runId,
        exposureId: next.exposureId,
        outcome: 'INDEX_STALE',
        detailCode: 'INDEX_STALE',
        contextPackIdentity: null,
        durationMs: 1,
      });
    }
    expect(
      repository.detachRunsForAgentSession({
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        activeNativeSessionIds: ['session-current'],
      }),
    ).toBe(101);
    expect(repository.findRunByTurnId('turn-102')).toMatchObject({ runId: 'run-102', observability: 'OBSERVABLE' });
    expect(repository.findRunByTurnId('turn-1')).toMatchObject({ runId: 'run-1', observability: 'UNOBSERVABLE' });
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_run_coordination_records')?.count).toBe(102);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_context_delivery_results')?.count).toBe(102);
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

    const begun = repository.beginInitialExposure(
      {
        runId: 'context-run-1',
        turnId: 'context-turn-without-source-capture',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        initialContextEligible: true,
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        ...runBudget,
        observability: 'OBSERVABLE',
        state: 'OPEN',
      },
      'context-exposure-1',
    );
    repository.settleExposure({
      runId: begun.record.runId,
      exposureId: begun.exposureId,
      outcome: 'INDEX_STALE',
      detailCode: 'INDEX_STALE',
      contextPackIdentity: null,
      durationMs: 1,
    });

    expect(repository.findRunByTurnId('context-turn-without-source-capture')).toMatchObject({
      runId: 'context-run-1',
      turnId: 'context-turn-without-source-capture',
    });
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_connector_turns')?.count).toBe(0);
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);
  });

  it('freezes the Context NEXT_RUN budget on the first native Run observation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-budget-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    let budget = {
      contextConfigRevision: 3,
      contextTimeoutMs: 1_200,
      contextMaxItems: 7,
      contextMaxChars: 900,
    };
    let preparedBudget: { readonly maxItems: number; readonly outputBudgetChars: number } | null = null;
    const context = new (class extends DeterministicContextPort {
      override async prepare(request: Parameters<ContextPort['prepare']>[0]) {
        preparedBudget = { maxItems: request.maxItems, outputBudgetChars: request.outputBudgetChars };
        return super.prepare(request);
      }
    })('frozen context');
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(database), context, () => budget, eligibleContext);
    const input = {
      turnId: 'budget-turn',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-budget-turn',
    } as const;

    const created = runtime.ensureNativeRun(input);
    budget = { contextConfigRevision: 4, contextTimeoutMs: 250, contextMaxItems: 1, contextMaxChars: 256 };
    const delivered = await runtime.requestContextForRun(
      {
        ...input,
        userId: 'user-1',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        taskText: 'budget snapshot',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );

    expect(created.record).toMatchObject({
      refreshLimit: 2,
      contextConfigRevision: 3,
      contextTimeoutMs: 1_200,
      contextMaxItems: 7,
      contextMaxChars: 900,
    });
    expect(delivered.record).toMatchObject({ runId: created.record.runId, contextConfigRevision: 3 });
    expect(preparedBudget).toEqual({ maxItems: 7, outputBudgetChars: 900 });
  });

  it('rolls back Context content but settles the accepted Exposure when the final owner check rejects', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-guard-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(database), new DeterministicContextPort('context'), 1_500, eligibleContext);
    const result = await runtime.requestContextForRun(
      {
        turnId: 'rejected-turn',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        taskText: 'final recheck',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'REJECTED',
    );

    expect(result).toMatchObject({ delivery: { outcome: 'REJECTED', detailCode: 'REJECTED' } });
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_run_coordination_records')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_context_delivery_results')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('keeps every accepted timeout and worker failure as Run-first history without a Context Pack', async () => {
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
    const repository = new SqliteAgentRuntimeRepository(database);
    const runtime = new AgentRuntime(repository, deadlineContext, 1_500, eligibleContext);

    const signal = new AbortController().signal;
    const result = await runtime.requestContextForRun(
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
    expect(repository.findRunByTurnId('timeout-turn')).toMatchObject({
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      state: 'OPEN',
    });
    expect(repository.latestDeliveryResult(repository.findRunByTurnId('timeout-turn')!.runId)).toMatchObject({
      outcome: 'TIMEOUT',
      contextPackIdentity: null,
    });
    const unavailableContext: ContextPort = {
      ...deadlineContext,
      prepare: () => Promise.reject(new ContextSelectionUnavailable()),
      commit: (prepared, committer) => committer(prepared),
    };
    const unavailableResult = await new AgentRuntime(
      new SqliteAgentRuntimeRepository(database),
      unavailableContext,
      1_500,
      eligibleContext,
    ).requestContextForRun(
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
    const unexpectedPrepareContext: ContextPort = {
      ...unavailableContext,
      prepare: () => Promise.reject(new Error('synthetic preparation fault')),
    };
    const unexpectedPrepare = await new AgentRuntime(
      new SqliteAgentRuntimeRepository(database),
      unexpectedPrepareContext,
      1_500,
      eligibleContext,
    ).requestContextForRun(
      {
        turnId: 'unexpected-prepare-turn',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-unexpected-prepare',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        taskText: 'unexpected preparation fault',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(unexpectedPrepare).toMatchObject({ delivery: { outcome: 'UNAVAILABLE' } });
    const unexpectedCommitContext: ContextPort = {
      ...deadlineContext,
      commit: () => {
        throw new Error('synthetic commit fault');
      },
    };
    const unexpectedCommit = await new AgentRuntime(
      new SqliteAgentRuntimeRepository(database),
      unexpectedCommitContext,
      1_500,
      eligibleContext,
    ).requestContextForRun(
      {
        turnId: 'unexpected-commit-turn',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-unexpected-commit',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        taskText: 'unexpected commit fault',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(unexpectedCommit).toMatchObject({ delivery: { outcome: 'UNAVAILABLE', detailCode: 'CONTEXT_COMMIT_FAILED' } });
    const prepareDeadlineContext: ContextPort = {
      ...unavailableContext,
      prepare: () => Promise.reject(new ContextDeadlineExceeded()),
    };
    const noPackResult = await new AgentRuntime(new SqliteAgentRuntimeRepository(database), prepareDeadlineContext, 250, eligibleContext).requestContextForRun(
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
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_coordination_records')?.count).toBe(5);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_context_delivery_results')?.count).toBe(5);
    expect(database.get<{ count: number }>("SELECT COUNT(*) AS count FROM ar_context_delivery_results WHERE status = 'PREPARING'")?.count).toBe(0);
  });

  it('scopes native turn coordination to the canonical restore epoch', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-runtime-restore-epoch-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(database), new DeterministicContextPort(), 1_500, ineligibleContext);
    const identity = {
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
    } as const;
    const firstTurnId = runtime.nativeTurnCoordinationId(identity);
    const first = runtime.ensureNativeRun({
      ...identity,
      turnId: firstTurnId,
      agentSessionGeneration: 1,
    });
    database.run('UPDATE sl_schema_metadata SET restore_epoch = 1 WHERE metadata_id = 1');
    const secondTurnId = runtime.nativeTurnCoordinationId(identity);
    const second = runtime.ensureNativeRun({
      ...identity,
      turnId: secondTurnId,
      agentSessionGeneration: 1,
    });

    expect(secondTurnId).not.toBe(firstTurnId);
    expect(second.record.runId).not.toBe(first.record.runId);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_coordination_records')?.count).toBe(2);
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
      const result = await new AgentRuntime(new SqliteAgentRuntimeRepository(database), context, 1_500, eligibleContext).requestContextForRun(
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
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(database), context, 1_500, eligibleContext);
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

    const first = runtime.requestContextForRun(input, () => 'ALLOWED');
    const duplicate = runtime.requestContextForRun(input, () => 'ALLOWED');
    expect(
      database.get(
        `SELECT run.state, exposure.status
       FROM ar_run_coordination_records AS run
       JOIN ar_context_delivery_results AS exposure USING (run_id)
       WHERE run.native_turn_id = 'native-turn-1'`,
      ),
    ).toEqual({ state: 'OPEN', status: 'PREPARING' });
    releasePrepare();
    const [winner, replay] = await Promise.all([first, duplicate]);

    expect(prepareCalls).toBe(1);
    expect(replay).toEqual(winner);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_coordination_records')?.count).toBe(1);
  });
});
