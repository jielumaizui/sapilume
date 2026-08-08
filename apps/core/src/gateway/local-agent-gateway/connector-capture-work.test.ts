import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import {
  SqliteConnectorInboxRepository,
  type ConnectorInboxRecord,
} from '../../adapters/sqlite/connector-inbox-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { BoundedRetryPolicy } from '../../support/durable-work/bounded-retry-policy.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import {
  ConnectorCaptureWork,
  OwnerWorkInvariantViolation,
  type CaptureTerminalFailure,
} from './connector-capture-work.js';

describe('ConnectorCaptureWork (CAPTURE lane participant)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let inbox: SqliteConnectorInboxRepository;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-capture-work-'));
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
  });

  afterEach(() => {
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

  function participant(
    drain: (input: { inboxId: string; claimToken: string }) => 'committed' | 'discarded' | 'failed-corrupt',
    onTerminalFailure: (failure: CaptureTerminalFailure) => void = () => undefined,
  ): ConnectorCaptureWork {
    return new ConnectorCaptureWork({
      inbox,
      drain,
      retryPolicy: new BoundedRetryPolicy({ maxAttempts: 2, baseDelayMs: 10, jitterRatio: 0 }),
      claimLeaseMs: 30_000,
      terminalReceiptRetentionMs: 24 * 60 * 60 * 1000,
      onTerminalFailure,
    });
  }

  async function execute(work: ConnectorCaptureWork, claim: OwnerWorkClaim): Promise<void> {
    await work.executeClaim(claim, new AbortController().signal);
  }

  it('claims due rows without copying payload or business state', () => {
    const row = accept('one');
    const work = participant(() => 'committed');

    const claims = work.claimDue(Date.now(), 10);

    expect(claims).toHaveLength(1);
    expect(Object.keys(claims[0] as object).sort()).toEqual(
      ['claimToken', 'deadlineMs', 'leaseUntilMs', 'ownerId', 'workId'].sort(),
    );
    expect(claims[0]).toMatchObject({ ownerId: 'connector-capture-work', workId: row.inboxId });
    expect(inbox.get(row.inboxId)?.status).toBe('running');
  });

  it('commits the business result and the claim completion in one owner transaction', async () => {
    const row = accept('two');
    let observedStatus: string | null = null;
    const work = participant(({ inboxId, claimToken }) => {
      // The owner drain runs while the claim is held and commits under the
      // same token, exactly like the gateway drain transaction.
      observedStatus = inbox.get(inboxId)?.status ?? null;
      inbox.completeClaimDiscarded(inboxId, claimToken, 'DELETED_GENERATION');
      return 'discarded';
    });
    const [claim] = work.claimDue(Date.now(), 10);

    await execute(work, claim as OwnerWorkClaim);

    expect(observedStatus).toBe('running');
    expect(inbox.get(row.inboxId)).toMatchObject({ status: 'discarded', payload: null });
  });

  it('treats a drain that returns while the claim is still running as an invariant failure', async () => {
    accept('three');
    const work = participant(() => 'committed');
    const [claim] = work.claimDue(Date.now(), 10);

    await expect(execute(work, claim as OwnerWorkClaim)).rejects.toBeInstanceOf(
      OwnerWorkInvariantViolation,
    );
  });

  it('fails a throwing claim into bounded retry and then terminal failure with the payload cleared', async () => {
    const row = accept('four');
    const terminal: CaptureTerminalFailure[] = [];
    const work = participant(
      () => {
        throw new Error('simulated persistent drain failure');
      },
      (failure) => terminal.push(failure),
    );
    const abort = new AbortController();

    const first = work.claimDue(Date.now(), 10);
    await expect(work.executeClaim(first[0] as OwnerWorkClaim, abort.signal)).rejects.toThrow(
      'simulated persistent drain failure',
    );
    work.failClaim(first[0] as OwnerWorkClaim, { errorCode: 'Error' });
    expect(inbox.get(row.inboxId)).toMatchObject({
      status: 'retry_wait',
      retryCount: 1,
      payload: 'payload-four',
    });

    const second = work.claimDue(Date.now() + 11, 10);
    await expect(work.executeClaim(second[0] as OwnerWorkClaim, abort.signal)).rejects.toThrow();
    work.failClaim(second[0] as OwnerWorkClaim, { errorCode: 'Error' });
    expect(inbox.get(row.inboxId)).toMatchObject({
      status: 'failed',
      retryCount: 2,
      payload: null,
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

  it('does not let a stale failure report touch a claim the owner already transitioned', async () => {
    const row = accept('five');
    const work = participant(() => 'committed');
    const [claim] = work.claimDue(Date.now(), 10);

    // A tombstone discarded the claimed row before the failure report landed.
    db.run(
      `UPDATE lag_connector_inbox
       SET status = 'discarded', payload = NULL, processed_at_ms = 2,
           next_retry_at_ms = NULL, last_error_code = 'DELETED_GENERATION',
           claim_token = NULL, claimed_at_ms = NULL, lease_until_ms = NULL
       WHERE inbox_id = ?`,
      row.inboxId,
    );

    expect(() =>
      work.failClaim(claim as OwnerWorkClaim, { errorCode: 'Error' }),
    ).not.toThrow();
    expect(inbox.get(row.inboxId)).toMatchObject({
      status: 'discarded',
      lastErrorCode: 'DELETED_GENERATION',
    });
  });
});
