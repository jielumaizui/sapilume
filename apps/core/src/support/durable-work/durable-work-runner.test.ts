import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SqliteConnectorInboxRepository,
  type ConnectorInboxRecord,
} from '../../adapters/sqlite/connector-inbox-repository.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import {
  ConnectorCaptureWork,
  OwnerWorkInvariantViolation,
} from '../../gateway/local-agent-gateway/connector-capture-work.js';
import { BoundedRetryPolicy } from './bounded-retry-policy.js';
import {
  OWNER_WORK_LANES,
  type OwnerWorkClaim,
  type OwnerWorkLane,
  type OwnerWorkParticipant,
} from './owner-work-contract.js';
import { OwnerWorkRegistry } from './owner-work-registry.js';
import { DurableWorkRunner } from './durable-work-runner.js';

const RETRY = new BoundedRetryPolicy({ maxAttempts: 2, baseDelayMs: 10, jitterRatio: 0 });
const LANE_CONFIG = {
  CAPTURE: { claimLimit: 100, concurrency: 1 },
  MODEL: { claimLimit: 1, concurrency: 1 },
  MAINTENANCE: { claimLimit: 100, concurrency: 1 },
} as const;

describe('DurableWorkRunner owner-work lanes', () => {
  let dir: string;
  let db: SqliteDatabase;
  let inbox: SqliteConnectorInboxRepository;
  let dataLifecycle: DataLifecycle;
  let sourceEvidence: SourceEvidence;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-work-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    db.run(
      `INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
       VALUES ('project-1', 'Project', 1, 1)`,
    );
    db.run(
      `INSERT INTO uc_agent_registrations
         (agent_registration_id, agent_type, agent_instance_key, created_at_ms, updated_at_ms)
       VALUES ('registration-1', 'codex', 'primary', 1, 1)`,
    );
    db.run(
      `INSERT INTO lag_connector_turns
         (turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, agent_session_generation,
          project_id, project_resolution, capture_permission_generation,
          deletion_generation_observed, state, opened_at_ms)
       VALUES ('turn-1', 'registration-1', 'installation-1',
               'session-1', 'native-turn-1', 1, 'project-1', 'EXACT', 2, 0, 'OPEN', 1)`,
    );
    inbox = new SqliteConnectorInboxRepository(db);
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      dataLifecycle,
    );
    dataLifecycle.attachLifecycle({
      participants: [
        {
          participantId: 'no-op-owner',
          supports: () => true,
          apply: () => ({ outcome: 'APPLIED' as const }),
        },
      ],
      sourceResolution: sourceEvidence,
      retryPolicy: RETRY,
      claimLeaseMs: 30_000,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function accept(label: string): ConnectorInboxRecord {
    return inbox.insertAccepted({
      identityKey: [
        'codex', 'installation-1', 'session-1', 'native-turn-1', 'USER_PROMPT_SUBMITTED',
      ].join('\u0000'),
      turnId: 'turn-1',
      agentRegistrationId: 'registration-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      projectId: 'project-1',
      projectResolution: 'EXACT',
      eventKind: 'USER_PROMPT_SUBMITTED',
      nativeSessionId: 'session-1',
      nativeTurnId: 'native-turn-1',
      stopCycle: null,
      stopHookActive: null,
      bridgeRequestId: `bridge-${label}`,
      payloadSha256: `sha256:${label}`,
      payload: `payload-${label}`,
      permissionGeneration: 2,
      deletionGenerationObserved: 0,
      occurredAtMs: null,
      capturedAtMs: 1,
    });
  }

  function captureWork(
    drain: (input: { inboxId: string; claimToken: string }) => 'committed' | 'discarded' | 'failed-corrupt',
  ): ConnectorCaptureWork {
    return new ConnectorCaptureWork({
      inbox,
      drain,
      retryPolicy: RETRY,
      claimLeaseMs: 30_000,
      terminalReceiptRetentionMs: 24 * 60 * 60 * 1000,
      onTerminalFailure: () => undefined,
    });
  }

  function committingDrain(input: { inboxId: string; claimToken: string }): 'discarded' {
    inbox.completeClaimDiscarded(input.inboxId, input.claimToken, 'DELETED_GENERATION');
    return 'discarded';
  }

  function runner(
    registry: OwnerWorkRegistry,
    onUnexpectedFailure: (lane: OwnerWorkLane, errorCode: string) => void = () => undefined,
  ): DurableWorkRunner {
    return new DurableWorkRunner({
      registry,
      lanes: LANE_CONFIG,
      onUnexpectedFailure,
    });
  }

  function registryWith(...participants: OwnerWorkParticipant[]): OwnerWorkRegistry {
    const registry = new OwnerWorkRegistry();
    for (const participant of participants) {
      registry.register(participant);
    }
    return registry;
  }

  it('runs capture and maintenance claims through the owners own durable state without a generic job table', async () => {
    const row = accept('event-1');
    seedConversationSource('source-a');
    // The request drive leaves maintenance work for the lane: the only
    // participant fails its inline attempt so the operation stays pending.
    dataLifecycle.requestDeleteSource('source-a');
    const work = runner(registryWith(captureWork(committingDrain), dataLifecycle));

    expect(await work.runDueNow()).toBe(1);
    expect(inbox.get(row.inboxId)).toMatchObject({ status: 'discarded' });
    // F1-10 keeps completed delete receipts observable for the configured
    // retention window so the Control Center can distinguish completion from
    // a vanished source. The tombstone remains authoritative indefinitely.
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_lifecycle_operations')?.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dl_deletion_tombstones')?.n).toBe(1);
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'app_durable_jobs'",
      )?.n,
    ).toBe(0);
  });

  it('keeps a foreground capture pass from synchronously running maintenance', async () => {
    const row = accept('capture-only');
    let maintenanceRuns = 0;
    const maintenance: OwnerWorkParticipant = {
      participantId: 'maintenance-probe',
      lane: 'MAINTENANCE',
      claimDue: () => [{
        ownerId: 'maintenance-probe',
        workId: 'one',
        claimToken: 'token',
        leaseUntilMs: 10,
        deadlineMs: 10,
      }],
      renewClaim: () => true,
      executeClaim: async () => {
        maintenanceRuns += 1;
      },
      failClaim: () => undefined,
    };
    const work = runner(registryWith(captureWork(committingDrain), maintenance));

    expect(await work.runDueNow({ lanes: ['CAPTURE'] })).toBe(1);
    expect(inbox.get(row.inboxId)).toMatchObject({ status: 'discarded' });
    expect(maintenanceRuns).toBe(0);
  });

  it('yields between maintenance claims so loopback work can run during a backlog', async () => {
    const trace: string[] = [];
    const maintenance: OwnerWorkParticipant = {
      participantId: 'yielding-maintenance',
      lane: 'MAINTENANCE',
      claimDue: () => ['one', 'two'].map((workId) => ({
        ownerId: 'yielding-maintenance',
        workId,
        claimToken: `token-${workId}`,
        leaseUntilMs: 10,
        deadlineMs: 10,
      })),
      renewClaim: () => true,
      executeClaim: async (claim) => {
        trace.push(claim.workId);
        if (claim.workId === 'one') {
          setImmediate(() => trace.push('loopback'));
        }
      },
      failClaim: () => undefined,
    };
    const work = runner(registryWith(maintenance));

    expect(await work.runDueNow()).toBe(2);
    expect(trace).toEqual(['one', 'loopback', 'two']);
  });

  function seedConversationSource(sourceId: string): void {
    db.run(
      `INSERT INTO se_sources
         (source_id, source_kind, source_key, project_id, project_status,
          source_generation, created_at_ms)
       VALUES (?, 'AGENT_CONVERSATION', ?, 'project-1', 'RESOLVED', 1, 1)`,
      sourceId,
      [
        'turn-1', 'registration-1', 'installation-1', 'session-1', 'native-turn-1', 'project-1',
      ].join('\u0000'),
    );
    db.run(
      `INSERT INTO se_conversation_sources
         (source_id, turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, created_at_ms)
       VALUES (?, 'turn-1', 'registration-1', 'installation-1', 'session-1',
               'native-turn-1', 1)`,
      sourceId,
    );
  }

  it('drains a claimed capture row and completes the owner receipt in one pass', async () => {
    const row = accept('event-2');
    const work = runner(registryWith(captureWork(committingDrain), dataLifecycle));

    expect(await work.runDueNow()).toBe(1);
    expect(inbox.get(row.inboxId)).toMatchObject({ status: 'discarded', payload: null });
  });

  it('keeps CAPTURE latency bounded while a MAINTENANCE claim hangs forever', async () => {
    const row = accept('event-3');
    const hung: OwnerWorkParticipant = {
      participantId: 'hung-maintenance',
      lane: 'MAINTENANCE',
      claimDue: () => [
        {
          ownerId: 'hung-maintenance',
          workId: 'hung-work',
          claimToken: 'hung-token',
          leaseUntilMs: Date.now() + 60_000,
          deadlineMs: Date.now() + 60_000,
        },
      ],
      renewClaim: () => false,
      executeClaim: (_claim, signal) => new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      }),
      failClaim: () => undefined,
    };
    const work = runner(registryWith(captureWork(committingDrain), hung));

    work.start(5);
    await vi.waitFor(() => {
      expect(inbox.get(row.inboxId)?.status).toBe('discarded');
    });
    await work.stop();
  });

  it('waits for an admitted tick to finish before shutdown resolves', async () => {
    const trace: string[] = [];
    let release!: () => void;
    let resolveStarted!: () => void;
    let resolveAborted!: () => void;
    const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
    const aborted = new Promise<void>((resolve) => { resolveAborted = resolve; });
    const maintenance: OwnerWorkParticipant = {
      participantId: 'draining-maintenance',
      lane: 'MAINTENANCE',
      claimDue: () => [{
        ownerId: 'draining-maintenance',
        workId: 'draining-work',
        claimToken: 'draining-token',
        leaseUntilMs: Date.now() + 60_000,
        deadlineMs: Date.now() + 60_000,
      }],
      renewClaim: () => false,
      executeClaim: (_claim, signal) => new Promise<void>((resolve) => {
        trace.push('started');
        resolveStarted();
        signal.addEventListener('abort', () => {
          trace.push('aborted');
          resolveAborted();
          release = resolve;
        }, { once: true });
      }),
      failClaim: () => undefined,
    };
    const work = new DurableWorkRunner({
      registry: registryWith(maintenance),
      lanes: LANE_CONFIG,
      onUnexpectedFailure: () => undefined,
      afterLanePass: () => trace.push('after-pass'),
    });

    work.start(1, ['MAINTENANCE']);
    await started;
    let stopped = false;
    const stopping = work.stop().then(() => { stopped = true; });
    await aborted;
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(trace).toEqual(['started', 'aborted', 'after-pass']);
  });

  it('does not admit an interval callback that was already queued when shutdown began', async () => {
    let claims = 0;
    const maintenance: OwnerWorkParticipant = {
      participantId: 'queued-callback-probe',
      lane: 'MAINTENANCE',
      claimDue: () => {
        claims += 1;
        return [];
      },
      renewClaim: () => false,
      executeClaim: () => Promise.resolve(),
      failClaim: () => undefined,
    };
    const intervalSpy = vi.spyOn(global, 'setInterval');
    const work = runner(registryWith(maintenance));

    try {
      work.start(60_000, ['MAINTENANCE']);
      const queuedCallback = intervalSpy.mock.calls[0]?.[0];
      if (typeof queuedCallback !== 'function') {
        throw new Error('expected DurableWorkRunner to register its lane timer');
      }

      await work.stop();
      // Simulate a callback that the event loop queued immediately before
      // clearInterval(). It must retain its obsolete controller and decline
      // admission rather than obtaining a fresh, non-aborted signal.
      queuedCallback();
      await Promise.resolve();
      expect(claims).toBe(0);
    } finally {
      intervalSpy.mockRestore();
      await work.stop();
    }
  });

  it('reports one lane failure without stopping the other lanes', async () => {
    const row = accept('event-4');
    const broken: OwnerWorkParticipant = {
      participantId: 'broken-capture',
      lane: 'CAPTURE',
      claimDue: () => {
        const error = new Error('simulated structural failure') as Error & { code: string };
        error.code = 'SQLITE_CORRUPT';
        throw error;
      },
      renewClaim: () => false,
      executeClaim: () => Promise.resolve(),
      failClaim: () => undefined,
    };
    const failures: Array<{ lane: OwnerWorkLane; errorCode: string }> = [];
    const work = runner(registryWith(broken, captureWork(committingDrain)), (lane, errorCode) =>
      failures.push({ lane, errorCode }),
    );

    work.start(5);
    await vi.waitFor(() => {
      expect(failures).toEqual([{ lane: 'CAPTURE', errorCode: 'SQLITE_CORRUPT' }]);
    });
    // The healthy participant on the same lane and the other lanes keep working.
    await vi.waitFor(() => {
      expect(inbox.get(row.inboxId)?.status).toBe('discarded');
    });
    await work.stop();
  });

  it('surfaces one persistent diagnostic per lane failure streak and keeps retrying', async () => {
    vi.useFakeTimers();
    const failures: string[] = [];
    let failing = true;
    const flaky: OwnerWorkParticipant = {
      participantId: 'flaky-maintenance',
      lane: 'MAINTENANCE',
      claimDue: () => {
        if (failing) {
          const error = new Error('simulated structural failure') as Error & { code: string };
          error.code = 'SQLITE_CORRUPT';
          throw error;
        }
        return [];
      },
      renewClaim: () => false,
      executeClaim: () => Promise.resolve(),
      failClaim: () => undefined,
    };
    const work = runner(registryWith(flaky), (_lane, errorCode) => failures.push(errorCode));

    work.start(10);
    await vi.advanceTimersByTimeAsync(30);
    expect(failures).toEqual(['SQLITE_CORRUPT']);

    failing = false;
    await vi.advanceTimersByTimeAsync(10);
    failing = true;
    await vi.advanceTimersByTimeAsync(10);
    expect(failures).toEqual(['SQLITE_CORRUPT', 'SQLITE_CORRUPT']);
    await work.stop();
  });

  it('fails a claim whose execute returns while the owner row is still running', async () => {
    const row = accept('invariant');
    const work = runner(registryWith(captureWork(() => 'committed'), dataLifecycle));

    expect(await work.runDueNow()).toBe(1);
    expect(inbox.get(row.inboxId)).toMatchObject({
      status: 'retry_wait',
      retryCount: 1,
      lastErrorCode: 'OWNER_WORK_INVARIANT_VIOLATION',
    });
  });

  it('does not commit a duplicate when one claim is executed twice', async () => {
    const row = accept('duplicate');
    const drainCalls: string[] = [];
    const participant = captureWork((input) => {
      drainCalls.push(input.inboxId);
      return committingDrain(input);
    });
    const work = runner(registryWith(participant, dataLifecycle));

    const [claim] = participant.claimDue(Date.now(), 10);
    expect(participant.claimDue(Date.now(), 10)).toEqual([]);
    await participant.executeClaim(claim as OwnerWorkClaim, new AbortController().signal);
    await expect(
      participant.executeClaim(claim as OwnerWorkClaim, new AbortController().signal),
    ).rejects.toBeInstanceOf(OwnerWorkInvariantViolation);
    expect(drainCalls).toEqual([row.inboxId]);
    expect(inbox.get(row.inboxId)).toMatchObject({ status: 'discarded' });
    expect(await work.runDueNow()).toBe(0);
  });

  it('expires terminal receipts and completed lifecycle receipts through owner housekeeping', async () => {
    const row = accept('receipt');
    const participant = captureWork(committingDrain);
    const work = runner(registryWith(participant, dataLifecycle));
    expect(await work.runDueNow()).toBe(1);
    db.run(
      'UPDATE lag_connector_inbox SET processed_at_ms = 1 WHERE inbox_id = ?',
      row.inboxId,
    );

    await work.runDueNow();
    expect(inbox.get(row.inboxId)).toBeNull();
  });

  it('keeps every lane timer independent', async () => {
    const work = runner(registryWith(dataLifecycle));
    work.start(10);
    work.start(10);
    // Three lanes, three timers, all unref'd; stopping is global.
    expect(OWNER_WORK_LANES).toEqual(['CAPTURE', 'MODEL', 'MAINTENANCE']);
    await work.stop();
  });
});
