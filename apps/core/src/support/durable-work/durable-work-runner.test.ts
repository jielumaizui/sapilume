import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SqliteConnectorInboxRepository,
  type ConnectorInboxRecord,
} from '../../adapters/sqlite/connector-inbox-repository.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { forceDefaultDenyPermissions } from '../../adapters/sqlite/backup-restore-support.js';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import { BoundedRetryPolicy } from './bounded-retry-policy.js';
import { DurableWorkRunner } from './durable-work-runner.js';

describe('DurableWorkRunner', () => {
  let dir: string;
  let db: SqliteDatabase;
  let inbox: SqliteConnectorInboxRepository;
  let dataLifecycle: DataLifecycle;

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
         (agent_registration_id, agent_type, created_at_ms, updated_at_ms)
       VALUES ('registration-1', 'codex', 1, 1)`,
    );
    db.run(
      `INSERT INTO lag_connector_turns
         (turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, agent_session_generation,
          project_id, project_resolution, capture_permission_generation,
          deletion_generation_observed, state, opened_at_ms)
       VALUES ('turn-owner-1', 'registration-1', 'installation-1',
               'session-1', 'turn-1', 1, 'project-1', 'EXACT', 2, 0, 'OPEN', 1)`,
    );
    inbox = new SqliteConnectorInboxRepository(db);
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    dataLifecycle.attachLifecycle(
      [
        {
          participantName: 'no-op-owner',
          propagateSourceDeletion: () => undefined,
          propagateLegacySourceDeletion: () => undefined,
        },
      ],
      { currentSourceGeneration: () => null },
      new BoundedRetryPolicy({ maxAttempts: 2, baseDelayMs: 10, jitterRatio: 0 }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function accept(
    label: string,
    nativeTurnId = 'turn-1',
    turnId = 'turn-owner-1',
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED' =
      'USER_PROMPT_SUBMITTED',
    stopCycle: number | null = null,
  ): ConnectorInboxRecord {
    const bridgeRequestId = `bridge-${label}`;
    if (eventKind === 'ASSISTANT_STOP_OBSERVED') {
      db.run(
        `UPDATE lag_connector_turns
         SET last_stop_cycle = MAX(last_stop_cycle, ?)
         WHERE turn_id = ?`,
        stopCycle,
        turnId,
      );
    }
    const identityKey = [
      'codex',
      'installation-1',
      'session-1',
      nativeTurnId,
      eventKind,
      ...(eventKind === 'ASSISTANT_STOP_OBSERVED' ? [bridgeRequestId] : []),
    ].join('\u0000');
    return inbox.insertAccepted({
      identityKey,
      turnId,
      agentRegistrationId: 'registration-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      projectId: 'project-1',
      projectResolution: 'EXACT',
      eventKind,
      nativeSessionId: 'session-1',
      nativeTurnId,
      stopCycle,
      stopHookActive: eventKind === 'ASSISTANT_STOP_OBSERVED' ? false : null,
      bridgeRequestId,
      payloadSha256: `sha256:${label}`,
      payload: `payload-${label}`,
      permissionGeneration: 2,
      deletionGenerationObserved: 0,
      occurredAtMs: null,
      capturedAtMs: 1,
    });
  }

  function runner(
    drainInbox: (inboxId: string) => void,
    onUnexpectedFailure: (errorCode: string) => void = () => undefined,
    onInboxTerminalFailure: (failure: { inboxId: string; attempts: number }) => void = () =>
      undefined,
  ): DurableWorkRunner {
    const retryPolicy = new BoundedRetryPolicy({
      maxAttempts: 2,
      baseDelayMs: 10,
      jitterRatio: 0,
    });
    return new DurableWorkRunner({
      inbox,
      dataLifecycle,
      drainInbox,
      retryPolicy,
      terminalReceiptRetentionMs: 24 * 60 * 60 * 1000,
      onInboxTerminalFailure,
      onDeletionTerminalFailure: () => undefined,
      onFailureSnapshot: () => undefined,
      onUnexpectedFailure,
    });
  }

  it('uses the accepted inbox row itself as the one durable queue state', () => {
    const row = accept('event-1');
    const drained: string[] = [];
    const work = runner((inboxId) => {
      drained.push(inboxId);
      inbox.markDiscarded(inboxId);
    });

    expect(work.runDueNow()).toBe(1);
    expect(drained).toEqual([row.inboxId]);
    expect(inbox.dueAccepted(Date.now(), 100)).toEqual([]);
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'app_durable_jobs'",
      )?.n,
    ).toBe(0);
  });

  it('persists retry and terminal failure on the inbox row without a second state machine', () => {
    const row = accept('event-2');
    const terminal: Array<{ inboxId: string; attempts: number }> = [];
    const work = runner(() => {
      throw new Error('always fails');
    }, undefined, (failure) => terminal.push(failure));

    work.runDueNow();
    expect(inbox.get(row.inboxId)).toMatchObject({ status: 'accepted', retryCount: 1 });
    expect(inbox.dueAccepted(Date.now(), 100)).toEqual([]);

    db.run(
      'UPDATE lag_connector_inbox SET next_retry_at_ms = ? WHERE inbox_id = ?',
      Date.now() - 1,
      row.inboxId,
    );
    work.runDueNow();
    expect(inbox.get(row.inboxId)).toMatchObject({
      status: 'failed',
      payload: null,
      retryCount: 2,
      lastErrorCode: 'Error',
    });
    expect(terminal).toEqual([
      {
        inboxId: row.inboxId,
        eventKind: 'USER_PROMPT_SUBMITTED',
        errorCode: 'Error',
        attempts: 2,
      },
    ]);
  });

  it('treats a drain that returns with an accepted owner row as a bounded failure', () => {
    const row = accept('incomplete-drain');
    const work = runner(() => undefined);

    work.runDueNow();
    expect(inbox.get(row.inboxId)).toMatchObject({
      status: 'accepted',
      retryCount: 1,
      lastErrorCode: 'CONNECTOR_INBOX_DRAIN_INCOMPLETE',
    });
    db.run(
      'UPDATE lag_connector_inbox SET next_retry_at_ms = ? WHERE inbox_id = ?',
      Date.now() - 1,
      row.inboxId,
    );
    work.runDueNow();
    expect(inbox.get(row.inboxId)).toMatchObject({
      status: 'failed',
      retryCount: 2,
      lastErrorCode: 'CONNECTOR_INBOX_DRAIN_INCOMPLETE',
    });
  });

  it('requires exactly one owner-state transition and purges only expired receipts', () => {
    const expired = accept('expired-receipt');
    inbox.markDiscarded(expired.inboxId);
    expect(() => inbox.markDiscarded(expired.inboxId)).toThrowError(
      expect.objectContaining({ code: 'CONNECTOR_INBOX_STATE_CORRUPT' }),
    );
    db.run(
      'UPDATE lag_connector_inbox SET processed_at_ms = 1 WHERE inbox_id = ?',
      expired.inboxId,
    );

    const retained = accept(
      'retained-receipt',
      'turn-1',
      'turn-owner-1',
      'ASSISTANT_STOP_OBSERVED',
      1,
    );
    inbox.markFailedTerminal(retained.inboxId, 'TEST_TERMINAL');
    expect(inbox.purgeTerminalReceipts(1, 100)).toBe(1);
    expect(inbox.get(expired.inboxId)).toBeNull();
    expect(inbox.get(retained.inboxId)).toMatchObject({ status: 'failed' });
  });

  it('terminally discards and clears accepted payloads from an unverified restore lineage', () => {
    const unverified = accept('legacy-unverified');
    forceDefaultDenyPermissions(db, Date.now());
    const drained: string[] = [];
    const work = runner((inboxId) => drained.push(inboxId));

    expect(work.runDueNow()).toBe(0);
    expect(drained).toEqual([]);
    expect(inbox.get(unverified.inboxId)).toMatchObject({
      status: 'discarded',
      payload: null,
      lastErrorCode: 'RESTORE_LINEAGE_UNCONFIRMED',
    });
    expect(
      db.get<{ kind: string }>(
        "SELECT kind FROM app_activity_log WHERE kind = 'RESTORE_UNVERIFIED_INBOX_DISCARDED'",
      ),
    ).toEqual({ kind: 'RESTORE_UNVERIFIED_INBOX_DISCARDED' });
  });

  it('does not overtake a retrying earlier event in the same conversation', () => {
    const first = accept('ordered-1');
    const second = accept(
      'ordered-2',
      'turn-1',
      'turn-owner-1',
      'ASSISTANT_STOP_OBSERVED',
      1,
    );
    db.run(
      'UPDATE lag_connector_inbox SET next_retry_at_ms = ? WHERE inbox_id = ?',
      Date.now() + 60_000,
      first.inboxId,
    );
    const drained: string[] = [];
    const work = runner((inboxId) => {
      drained.push(inboxId);
      inbox.markDiscarded(inboxId);
    });

    expect(work.runDueNow()).toBe(0);
    expect(drained).toEqual([]);

    db.run(
      'UPDATE lag_connector_inbox SET next_retry_at_ms = ? WHERE inbox_id = ?',
      Date.now() - 1,
      first.inboxId,
    );
    work.runDueNow();
    work.runDueNow();
    expect(drained).toEqual([first.inboxId, second.inboxId]);
  });

  it('does not let a retrying turn block an independent later turn in the same session', () => {
    const retrying = accept('retrying-turn-1');
    db.run(
      `UPDATE lag_connector_turns SET state = 'ENDED', ended_at_ms = 2
       WHERE turn_id = 'turn-owner-1'`,
    );
    db.run(
      `INSERT INTO lag_connector_turns
         (turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, agent_session_generation,
          project_id, project_resolution, capture_permission_generation,
          deletion_generation_observed, state, opened_at_ms)
       VALUES ('turn-owner-2', 'registration-1', 'installation-1',
               'session-1', 'turn-2', 1, 'project-1', 'EXACT', 2, 0, 'OPEN', 2)`,
    );
    const independent = accept('independent-turn-2', 'turn-2', 'turn-owner-2');
    db.run(
      'UPDATE lag_connector_inbox SET next_retry_at_ms = ? WHERE inbox_id = ?',
      Date.now() + 60_000,
      retrying.inboxId,
    );
    const drained: string[] = [];
    const work = runner((inboxId) => {
      drained.push(inboxId);
      inbox.markDiscarded(inboxId);
    });

    expect(work.runDueNow()).toBe(1);
    expect(drained).toEqual([independent.inboxId]);
    expect(inbox.get(retrying.inboxId)?.status).toBe('accepted');
  });

  it('surfaces one persistent diagnostic per unexpected failure streak and keeps retrying', () => {
    vi.useFakeTimers();
    const failures: string[] = [];
    let fail = true;
    const dueAccepted = inbox.dueAccepted.bind(inbox);
    vi.spyOn(inbox, 'dueAccepted').mockImplementation((nowMs, limit) => {
      if (fail) {
        const error = new Error('simulated structural failure') as Error & { code: string };
        error.code = 'SQLITE_CORRUPT';
        throw error;
      }
      return dueAccepted(nowMs, limit);
    });
    const work = runner(() => undefined, (errorCode) => failures.push(errorCode));

    work.start(10);
    vi.advanceTimersByTime(30);
    expect(failures).toEqual(['SQLITE_CORRUPT']);

    fail = false;
    vi.advanceTimersByTime(10);
    fail = true;
    vi.advanceTimersByTime(10);
    expect(failures).toEqual(['SQLITE_CORRUPT', 'SQLITE_CORRUPT']);
    work.stop();
  });
});
