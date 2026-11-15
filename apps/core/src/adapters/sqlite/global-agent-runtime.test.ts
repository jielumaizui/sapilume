import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { AgentRuntime, AgentRuntimeCommitRejected, AgentRuntimeExposureSettlementLost } from '../../modules/agent-runtime/agent-runtime.js';
import { type ContextPort } from '../../modules/context/context-contract.js';
import { ContextDeadlineExceeded, ContextSelectionUnavailable } from '../../modules/context/context-errors.js';
import { DeterministicContextPort } from '../../test-support/deterministic-context.js';
import { SqliteAgentRuntimeRepository } from './agent-runtime-repository.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';

const directories: string[] = [];
const databases: SqliteDatabase[] = [];
const runBudget = {
  refreshLimit: 2,
  contextConfigRevision: 0,
  contextTimeoutMs: 1_500,
  contextMaxItems: 20,
  contextMaxChars: 2_200,
} as const;
const eligibleContext = () => ({ conversationCaptureGeneration: 0, eligible: true, contextPermissionGeneration: 1, deletionGenerationObserved: 0 });
const ineligibleContext = () => ({ conversationCaptureGeneration: 0, eligible: false, contextPermissionGeneration: 0, deletionGenerationObserved: 0 });

function openRuntimeFixture(prefix: string): SqliteDatabase {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  const database = openDatabase(join(directory, 'sapilume.db'), 1_000);
  databases.push(database);
  runMigrations(database, defaultMigrationsDir);
  return database;
}

afterEach(() => {
  while (databases.length > 0) databases.pop()?.close();
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('global AgentRuntime repository', () => {
  it('checks the exact deletion guard inside the native boundary transaction and preserves rejected state', () => {
    const database = openRuntimeFixture('sapilume-runtime-boundary-guard-');
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);
    let denied = false;
    let guardFailed = false;
    const checked: string[] = [];
    const runtime = new AgentRuntime(repository, new DeterministicContextPort(), 1_500, eligibleContext, (key) => {
      expect(database.inTransaction).toBe(true);
      checked.push(key);
      if (guardFailed) throw new Error('synthetic deletion guard failure');
      return denied;
    });
    const identity = {
      turnId: 'turn-guard',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-guard',
      nativeTurnId: 'native-turn-guard',
    };
    const created = runtime.ensureNativeRun(identity).record;
    const boundary = { ...identity, eventId: 'terminal-guard', boundary: 'TERMINAL' as const, observedAtMs: 20 };
    checked.length = 0;
    denied = true;
    expect(runtime.observeRunBoundary(boundary)).toBeNull();
    expect(checked).toEqual([created.runKey]);
    expect(runtime.findRun(created.runId)).toEqual(created);
    denied = false;
    guardFailed = true;
    expect(() => runtime.observeRunBoundary(boundary)).toThrow('synthetic deletion guard failure');
    expect(runtime.findRun(created.runId)).toEqual(created);
    guardFailed = false;
    expect(runtime.observeRunBoundary(boundary)).toMatchObject({ changed: true, record: { state: 'ENDED', closeReason: 'NATIVE_TURN_END' } });
    expect(runtime.observeRunBoundary(boundary)).toMatchObject({ changed: false, record: { state: 'ENDED' } });
    expect(database.inTransaction).toBe(false);
  });

  it('rolls back loser Context fact links when an Exposure was already settled', () => {
    const database = openRuntimeFixture('sapilume-runtime-settlement-loser-');
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);
    const begun = repository.beginInitialExposure(
      {
        conversationCaptureGeneration: 0,
        runId: 'run-race',
        turnId: 'turn-race',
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
      'exposure-race',
    );
    repository.settleExposure({
      runId: begun.record.runId,
      exposureId: begun.exposureId,
      outcome: 'TIMEOUT',
      detailCode: 'DELIVERY_TIMEOUT',
      contextPackIdentity: null,
      durationMs: 1,
    });

    expect(() =>
      database.transaction(() =>
        repository.settleExposureInContextTransaction({
          runId: begun.record.runId,
          exposureId: begun.exposureId,
          outcome: 'PREPARED',
          contextPackIdentity: 'loser-pack',
          durationMs: 2,
          includedRevisionRefs: [{ cognitionId: 'loser-cognition', cognitiveRevisionId: 'loser-revision', ordinal: 0 }],
        }),
      ),
    ).toThrow(AgentRuntimeExposureSettlementLost);
    expect(repository.findDeliveryByExposureId(begun.exposureId)).toMatchObject({ outcome: 'TIMEOUT', contextPackIdentity: null });
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_run_fact_links WHERE run_id = ?', begun.record.runId)?.count).toBe(0);
  });

  it('returns the authoritative settled winner when Context loses the commit race', async () => {
    const database = openRuntimeFixture('sapilume-runtime-settlement-winner-');
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);
    const context = new (class extends DeterministicContextPort {
      override commit<T>(prepared: Parameters<ContextPort['commit']>[0], committer: (prepared: Parameters<ContextPort['commit']>[0]) => T): T {
        repository.settleExposure({
          runId: prepared.runId,
          exposureId: prepared.request.exposureId,
          outcome: 'TIMEOUT',
          detailCode: 'DELIVERY_TIMEOUT',
          contextPackIdentity: null,
          durationMs: 1,
        });
        return super.commit(prepared, committer);
      }
    })('late context');
    const result = await new AgentRuntime(repository, context, 1_500, eligibleContext).requestContextForRun(
      {
        conversationCaptureGeneration: 0,
        turnId: 'turn-race',
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        taskText: 'settlement race',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );

    expect(result).toMatchObject({ transient: true, outcome: 'TIMEOUT', delivery: { outcome: 'TIMEOUT', contextPackIdentity: null } });
    expect(repository.findDeliveryByExposureId(result.delivery.exposureId)).toEqual(result.delivery);
  });

  it('keeps boundary truth monotonic and records bounded handoff evidence only for PREPARED Context', async () => {
    const database = openRuntimeFixture('sapilume-global-runtime-observation-');
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);
    const runtime = new AgentRuntime(repository, new DeterministicContextPort(), 1_500, eligibleContext);
    const begun = repository.beginInitialExposure(
      {
        conversationCaptureGeneration: 0,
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
    runtime.attachJudgmentDeliveryObserver(() => {
      throw new Error('checkpoint unavailable');
    });
    expect(() => runtime.reportContextHandoff({ ...handoff, reportId: 'success-1', handoff: 'REPORTED' })).toThrow('checkpoint unavailable');
    expect(repository.findDeliveryByExposureId(delivery.exposureId)?.handoff).toBe('REPORTED');
    const reconciled: string[] = [];
    runtime.attachJudgmentDeliveryObserver((exposureId) => reconciled.push(exposureId));
    expect(runtime.reportContextHandoff({ ...handoff, reportId: 'success-1', handoff: 'REPORTED' })).toEqual({
      outcome: 'ALREADY_RECORDED',
      handoff: 'REPORTED',
    });
    expect(reconciled).toEqual([delivery.exposureId]);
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
          conversationCaptureGeneration: 0,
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

  it('keeps user end, native terminal, stop, and suggestion dismissals as separate controls', () => {
    const database = openRuntimeFixture('sapilume-global-runtime-controls-');
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(database), new DeterministicContextPort(), 1_500, eligibleContext);
    const created = runtime.ensureNativeRun({
      turnId: 'turn-controls',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-controls',
    }).record;

    expect(
      runtime.controls.end({ runId: created.runId, commandId: '11111111-1111-4111-8111-111111111111', expectedRevision: created.revision + 1, endedAtMs: 10 }),
    ).toBe('REVISION_CONFLICT');
    expect(runtime.controls.dismiss({ runId: created.runId, reason: 'CONTEXT_ATTEMPT_FAILED' })).toMatchObject({
      changed: true,
      record: { revision: created.revision + 1, dismissedReasons: ['CONTEXT_ATTEMPT_FAILED'] },
    });
    expect(runtime.controls.dismiss({ runId: created.runId, reason: 'CONTEXT_ATTEMPT_FAILED' })).toMatchObject({
      changed: false,
      record: { revision: created.revision + 1 },
    });
    const ended = runtime.controls.end({
      runId: created.runId,
      commandId: '22222222-2222-4222-8222-222222222222',
      expectedRevision: created.revision + 1,
      endedAtMs: 20,
    });
    expect(ended).toMatchObject({
      outcome: 'ENDED',
      changed: true,
      record: { state: 'ENDED', closeReason: 'USER_END_COORDINATION', endCommandId: '22222222-2222-4222-8222-222222222222' },
    });
    expect(runtime.requestRunStop(created.runId)).toMatchObject({ outcome: 'UNSUPPORTED_BY_CONNECTOR' });
    expect(runtime.findRun(created.runId)).toMatchObject({ state: 'ENDED', closeReason: 'USER_END_COORDINATION' });
    expect(runtime.controls.end({ runId: created.runId, commandId: '22222222-2222-4222-8222-222222222222', expectedRevision: 1, endedAtMs: 30 })).toMatchObject(
      { outcome: 'ENDED', changed: false, record: { closeReason: 'USER_END_COORDINATION' } },
    );
    expect(
      runtime.observeRunBoundary({
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-controls',
        eventId: 'terminal-after-user-end',
        boundary: 'TERMINAL',
        observedAtMs: 40,
      }),
    ).toMatchObject({ changed: true, record: { closeReason: 'USER_END_COORDINATION' } });

    const nativeFirst = runtime.ensureNativeRun({
      turnId: 'turn-native-first',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-native-first',
    }).record;
    runtime.observeRunBoundary({
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-native-first',
      eventId: 'terminal-first',
      boundary: 'TERMINAL',
      observedAtMs: 50,
    });
    expect(
      runtime.controls.end({
        runId: nativeFirst.runId,
        commandId: '33333333-3333-4333-8333-333333333333',
        expectedRevision: nativeFirst.revision,
        endedAtMs: 60,
      }),
    ).toMatchObject({ outcome: 'ALREADY_ENDED', changed: false, record: { closeReason: 'NATIVE_TURN_END', endCommandId: null } });

    const otherRun = runtime.ensureNativeRun({
      turnId: 'turn-command-conflict',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-command-conflict',
    }).record;
    expect(
      runtime.controls.end({
        runId: otherRun.runId,
        commandId: '22222222-2222-4222-8222-222222222222',
        expectedRevision: otherRun.revision,
        endedAtMs: 70,
      }),
    ).toBe('COMMAND_CONFLICT');
    expect(runtime.findRun(otherRun.runId)).toMatchObject({ state: 'OPEN', endCommandId: null });
  });

  it('keeps more than the Control Center page size as history while detaching retired sessions', () => {
    const database = openRuntimeFixture('sapilume-global-runtime-');
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);

    const begun = repository.beginInitialExposure(
      {
        conversationCaptureGeneration: 0,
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
          conversationCaptureGeneration: 0,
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
    expect(repository.findRunById('run-102')).toMatchObject({ turnId: 'turn-102', observability: 'OBSERVABLE' });
    expect(repository.findRunById('run-1')).toMatchObject({ turnId: 'turn-1', observability: 'UNOBSERVABLE' });
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_run_coordination_records')?.count).toBe(102);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_context_delivery_results')?.count).toBe(102);
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);
  });

  it('owns Context turns independently from SourceEvidence ConnectorTurns', () => {
    const database = openRuntimeFixture('sapilume-global-runtime-owner-');
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);

    const begun = repository.beginInitialExposure(
      {
        conversationCaptureGeneration: 0,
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

    expect(repository.findRunById('context-run-1')).toMatchObject({
      runId: 'context-run-1',
      turnId: 'context-turn-without-source-capture',
    });
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM se_connector_turns')?.count).toBe(0);
    expect(database.all(`PRAGMA foreign_key_check`)).toEqual([]);
  });

  it('freezes the Context NEXT_RUN budget on the first native Run observation', async () => {
    const database = openRuntimeFixture('sapilume-global-runtime-budget-');
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    let budget = {
      refreshLimit: 2,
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
    budget = { refreshLimit: 0, contextConfigRevision: 4, contextTimeoutMs: 250, contextMaxItems: 1, contextMaxChars: 256 };
    const delivered = await runtime.requestContextForRun(
      {
        conversationCaptureGeneration: 0,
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
    await expect(
      runtime.requestExplicitContext(
        {
          conversationCaptureGeneration: 0,
          ...input,
          userId: 'user-1',
          contextPermissionGeneration: 1,
          deletionGenerationObserved: 0,
          currentCwd: null,
          signal: new AbortController().signal,
          runId: created.record.runId,
          baseExposureId: delivered.delivery.exposureId,
          requestId: 'ed602133-6a91-4174-9cb8-411c8b322cd8',
          queryText: 'uses the frozen refresh limit',
        },
        () => 'ALLOWED',
      ),
    ).resolves.toMatchObject({ delivery: { outcome: 'EMPTY' } });

    const nextInput = { ...input, turnId: 'next-budget-turn', nativeTurnId: 'native-next-budget-turn' };
    const next = await runtime.requestContextForRun(
      {
        conversationCaptureGeneration: 0,
        ...nextInput,
        userId: 'user-1',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        taskText: 'next budget snapshot',
        currentCwd: null,
        signal: new AbortController().signal,
      },
      () => 'ALLOWED',
    );
    expect(next.record.refreshLimit).toBe(0);
    await expect(
      runtime.requestExplicitContext(
        {
          conversationCaptureGeneration: 0,
          ...nextInput,
          userId: 'user-1',
          contextPermissionGeneration: 1,
          deletionGenerationObserved: 0,
          currentCwd: null,
          signal: new AbortController().signal,
          runId: next.record.runId,
          baseExposureId: next.delivery.exposureId,
          requestId: '90c49054-1503-49af-8f8c-c783ac57265d',
          queryText: 'must be rejected by the new Run budget',
        },
        () => 'ALLOWED',
      ),
    ).rejects.toMatchObject({ code: 'AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_REACHED' });
  });

  it('rolls back Context content but settles the accepted Exposure when the final owner check rejects', async () => {
    const database = openRuntimeFixture('sapilume-global-runtime-guard-');
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    let allowed = true;
    const context = new (class extends DeterministicContextPort {
      override async prepare(request: Parameters<ContextPort['prepare']>[0]) {
        const prepared = await super.prepare(request);
        allowed = false;
        return prepared;
      }
    })('context');
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(database), context, 1_500, eligibleContext);
    const result = await runtime.requestContextForRun(
      {
        conversationCaptureGeneration: 0,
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
      () => (allowed ? 'ALLOWED' : 'REJECTED'),
    );

    expect(result).toMatchObject({ delivery: { outcome: 'REJECTED', detailCode: 'REJECTED' } });
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_run_coordination_records')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_context_delivery_results')?.count).toBe(1);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
  });

  it('rejects an accepted Context attempt when the user ends coordination before commit', async () => {
    const database = openRuntimeFixture('sapilume-global-runtime-end-race-');
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const deterministic = new DeterministicContextPort('must not commit');
    let releasePrepare!: () => void;
    let markPrepareStarted!: () => void;
    const prepareGate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    const prepareStarted = new Promise<void>((resolve) => {
      markPrepareStarted = resolve;
    });
    const context = new (class extends DeterministicContextPort {
      override async prepare(request: Parameters<ContextPort['prepare']>[0]) {
        markPrepareStarted();
        await prepareGate;
        return deterministic.prepare(request);
      }
    })();
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(database), context, 1_500, eligibleContext);
    const input = {
      conversationCaptureGeneration: 0,
      turnId: 'end-race-turn',
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-end-race-turn',
      contextPermissionGeneration: 1,
      deletionGenerationObserved: 0,
      taskText: 'end while Context is preparing',
      currentCwd: null,
      signal: new AbortController().signal,
    } as const;

    const pending = runtime.requestContextForRun(input, () => 'ALLOWED');
    await prepareStarted;
    const preparing = runtime.listRuns({ agentRegistrationId: 'agent-1', state: 'OPEN', after: null, limit: 1 }).runs[0] ?? null;
    expect(preparing).not.toBeNull();
    expect(
      runtime.controls.end({
        runId: preparing!.runId,
        commandId: '44444444-4444-4444-8444-444444444444',
        expectedRevision: preparing!.revision,
        endedAtMs: 100,
      }),
    ).toMatchObject({ outcome: 'ENDED', changed: true });
    releasePrepare();

    await expect(pending).resolves.toMatchObject({
      record: { runId: preparing!.runId },
      delivery: { outcome: 'REJECTED', detailCode: 'REJECTED' },
      content: null,
    });
    expect(runtime.findRun(preparing!.runId)).toMatchObject({ state: 'ENDED', closeReason: 'USER_END_COORDINATION' });
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ct_context_packs')?.count).toBe(0);
    expect(database.get<{ count: number }>('SELECT count(*) AS count FROM ar_run_fact_links WHERE run_id = ?', preparing!.runId)?.count).toBe(0);
  });

  it('keeps every accepted timeout and worker failure as Run-first history without a Context Pack', async () => {
    const database = openRuntimeFixture('sapilume-global-runtime-timeout-');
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
        conversationCaptureGeneration: 0,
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
    expect(repository.findRunById(result.record.runId)).toMatchObject({
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      state: 'OPEN',
    });
    expect(repository.findDeliveryByExposureId(result.delivery.exposureId)).toMatchObject({
      outcome: 'TIMEOUT',
      contextPackIdentity: null,
    });
    const refreshTimeout = await runtime.requestExplicitContext(
      {
        conversationCaptureGeneration: 0,
        userId: 'user-1',
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        agentSessionGeneration: 1,
        nativeSessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        contextPermissionGeneration: 1,
        deletionGenerationObserved: 0,
        currentCwd: null,
        signal,
        runId: result.record.runId,
        baseExposureId: result.delivery.exposureId,
        requestId: '7aa2dbb2-a142-4d45-8bf0-6b9cddc2bd18',
        queryText: 'deadline refresh',
      },
      () => 'ALLOWED',
    );
    expect(refreshTimeout).toMatchObject({ transient: true, outcome: 'TIMEOUT', record: { runId: result.record.runId } });
    expect(refreshTimeout.delivery.exposureId).not.toBe(result.delivery.exposureId);
    expect(repository.findDeliveryByExposureId(refreshTimeout.delivery.exposureId)?.exposureId).toBe(refreshTimeout.delivery.exposureId);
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
        conversationCaptureGeneration: 0,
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
        conversationCaptureGeneration: 0,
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
        conversationCaptureGeneration: 0,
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
        conversationCaptureGeneration: 0,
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
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_context_delivery_results')?.count).toBe(6);
    expect(database.get<{ count: number }>("SELECT COUNT(*) AS count FROM ar_context_delivery_results WHERE status = 'PREPARING'")?.count).toBe(0);
  });

  it('scopes native turn coordination to the canonical restore epoch', () => {
    const database = openRuntimeFixture('sapilume-global-runtime-restore-epoch-');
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
    const database = openRuntimeFixture('sapilume-global-runtime-monotonic-');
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
          conversationCaptureGeneration: 0,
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
    const database = openRuntimeFixture('sapilume-global-runtime-concurrent-');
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
      conversationCaptureGeneration: 0,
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

  it('admits only one of two different concurrent explicit requests and never queues the loser', async () => {
    const database = openRuntimeFixture('sapilume-global-runtime-refresh-race-');
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let prepareCalls = 0;
    const context = new (class extends DeterministicContextPort {
      override async prepare(request: Parameters<ContextPort['prepare']>[0]) {
        prepareCalls += 1;
        if (request.taskText === 'blocked refresh') await gate;
        return super.prepare(request);
      }
    })('race context');
    const runtime = new AgentRuntime(new SqliteAgentRuntimeRepository(database), context, () => ({ ...runBudget }), eligibleContext);
    const input = {
      turnId: 'refresh-race-turn',
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-refresh-race-turn',
      contextPermissionGeneration: 1,
      deletionGenerationObserved: 0,
      currentCwd: null,
      signal: new AbortController().signal,
    } as const;
    const initial = await runtime.requestContextForRun({ conversationCaptureGeneration: 0, ...input, taskText: 'initial query' }, () => 'ALLOWED');
    const winner = runtime.requestExplicitContext(
      {
        conversationCaptureGeneration: 0,
        ...input,
        runId: initial.record.runId,
        baseExposureId: initial.delivery.exposureId,
        requestId: 'ab443b5c-7764-4cc5-8394-125f90f8a538',
        queryText: 'blocked refresh',
      },
      () => 'ALLOWED',
    );
    await expect(
      runtime.requestExplicitContext(
        {
          conversationCaptureGeneration: 0,
          ...input,
          runId: initial.record.runId,
          baseExposureId: initial.delivery.exposureId,
          requestId: 'd7db38e1-d881-4805-9cc8-76d1cfb6a25f',
          queryText: 'must not queue',
        },
        () => 'ALLOWED',
      ),
    ).rejects.toMatchObject({ code: 'AGENT_RUNTIME_CONTEXT_REQUEST_IN_FLIGHT' });
    release();
    await expect(winner).resolves.toMatchObject({ delivery: { outcome: 'EMPTY' } });
    expect(prepareCalls).toBe(2);
    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM ar_context_delivery_results')?.count).toBe(2);
  });

  it('keeps one initial and two explicit Context attempts independent while enforcing idempotency, base and budget', async () => {
    const database = openRuntimeFixture('sapilume-global-runtime-refresh-');
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const repository = new SqliteAgentRuntimeRepository(database);
    const runtime = new AgentRuntime(repository, new DeterministicContextPort('bounded context'), () => ({ ...runBudget }), eligibleContext);
    const input = {
      turnId: 'refresh-turn',
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-refresh-turn',
      contextPermissionGeneration: 1,
      deletionGenerationObserved: 0,
      currentCwd: null,
      signal: new AbortController().signal,
    } as const;
    const initial = await runtime.requestContextForRun({ conversationCaptureGeneration: 0, ...input, taskText: 'initial query' }, () => 'ALLOWED');
    const other = await runtime.requestContextForRun(
      { conversationCaptureGeneration: 0, ...input, turnId: 'other-refresh-turn', nativeTurnId: 'native-other-refresh-turn', taskText: 'other initial query' },
      () => 'ALLOWED',
    );
    await expect(
      runtime.requestExplicitContext(
        {
          conversationCaptureGeneration: 0,
          ...input,
          runId: initial.record.runId,
          baseExposureId: other.delivery.exposureId,
          requestId: '6e68dde8-ac8f-4eeb-a0b8-7ff7e54821c5',
          queryText: 'cross-run base',
        },
        () => 'ALLOWED',
      ),
    ).rejects.toMatchObject({ code: 'AGENT_RUNTIME_CONTEXT_BASE_MISMATCH' });
    const first = await runtime.requestExplicitContext(
      {
        conversationCaptureGeneration: 0,
        ...input,
        runId: initial.record.runId,
        baseExposureId: initial.delivery.exposureId,
        requestId: '82acfdb5-78f1-49c0-86a5-11ff458b0999',
        queryText: 'first follow-up query',
      },
      () => 'ALLOWED',
    );
    const firstReplay = await runtime.requestExplicitContext(
      {
        conversationCaptureGeneration: 0,
        ...input,
        runId: initial.record.runId,
        baseExposureId: initial.delivery.exposureId,
        requestId: '82acfdb5-78f1-49c0-86a5-11ff458b0999',
        queryText: 'first follow-up query',
      },
      () => 'ALLOWED',
    );
    await expect(
      runtime.requestExplicitContext(
        {
          conversationCaptureGeneration: 0,
          ...input,
          runId: initial.record.runId,
          baseExposureId: initial.delivery.exposureId,
          requestId: '82acfdb5-78f1-49c0-86a5-11ff458b0999',
          queryText: 'changed query with the same base',
        },
        () => 'ALLOWED',
      ),
    ).rejects.toMatchObject({ code: 'AGENT_RUNTIME_CONTEXT_REQUEST_CONFLICT' });
    const second = await runtime.requestExplicitContext(
      {
        conversationCaptureGeneration: 0,
        ...input,
        runId: initial.record.runId,
        baseExposureId: first.delivery.exposureId,
        requestId: '1d31701c-bbba-4683-b2d6-447c469b27cf',
        queryText: 'second follow-up query',
      },
      () => 'ALLOWED',
    );
    const initialReplayAfterRefresh = await runtime.requestContextForRun(
      { conversationCaptureGeneration: 0, ...input, taskText: 'initial query' },
      () => 'ALLOWED',
    );

    if ('transient' in initial || 'transient' in first || 'transient' in firstReplay || 'transient' in second) {
      throw new Error('deterministic Context fixture must settle every explicit request');
    }
    if ('transient' in initialReplayAfterRefresh) throw new Error('deterministic INITIAL replay must remain settled');

    expect(firstReplay).toMatchObject({ delivery: first.delivery, content: first.content });
    expect(initialReplayAfterRefresh).toMatchObject({ delivery: initial.delivery, content: initial.content });
    expect([initial.delivery.exposureId, first.delivery.exposureId, second.delivery.exposureId]).toEqual([
      expect.any(String),
      expect.any(String),
      expect.any(String),
    ]);
    expect(new Set([initial.delivery.exposureId, first.delivery.exposureId, second.delivery.exposureId])).toHaveProperty('size', 3);
    expect(repository.findDeliveryByExposureId(initial.delivery.exposureId)).toEqual(initial.delivery);
    expect(repository.inspectRun(initial.record.runId, 50)?.exposures.map(({ attemptNo, requestKind }) => ({ attemptNo, requestKind }))).toEqual([
      { attemptNo: 1, requestKind: 'INITIAL' },
      { attemptNo: 2, requestKind: 'EXPLICIT_REFRESH' },
      { attemptNo: 3, requestKind: 'EXPLICIT_REFRESH' },
    ]);
    await expect(
      runtime.requestExplicitContext(
        {
          conversationCaptureGeneration: 0,
          ...input,
          runId: initial.record.runId,
          baseExposureId: second.delivery.exposureId,
          requestId: '986a6930-ac84-4587-936b-87a4108855b6',
          queryText: 'over budget query',
        },
        () => 'ALLOWED',
      ),
    ).rejects.toMatchObject({ code: 'AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_REACHED' });
    await expect(
      runtime.requestExplicitContext(
        {
          conversationCaptureGeneration: 0,
          ...input,
          runId: initial.record.runId,
          baseExposureId: initial.delivery.exposureId,
          requestId: '1d31701c-bbba-4683-b2d6-447c469b27cf',
          queryText: 'changed idempotent parameters',
        },
        () => 'ALLOWED',
      ),
    ).rejects.toMatchObject({ code: 'AGENT_RUNTIME_CONTEXT_REQUEST_CONFLICT' });
  });
});
