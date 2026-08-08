import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import {
  SqliteConnectorInboxRepository,
  type ConnectorInboxRecord,
} from './connector-inbox-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';

const CLAIM_LEASE_MS = 30_000;

describe('SqliteConnectorInboxRepository claim/lease CAS', () => {
  let dir: string;
  let db: SqliteDatabase;
  let inbox: SqliteConnectorInboxRepository;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-inbox-'));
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
    inbox = new SqliteConnectorInboxRepository(db);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function seedTurn(turnId: string, nativeTurnId: string, open = true): void {
    db.run(
      `INSERT INTO lag_connector_turns
         (turn_id, agent_registration_id, connector_installation_id,
          native_session_id, native_turn_id, agent_session_generation,
          project_id, project_resolution, capture_permission_generation,
          deletion_generation_observed, state, opened_at_ms, ended_at_ms)
       VALUES (?, 'registration-1', 'installation-1', 'session-1', ?, 1,
               'project-1', 'EXACT', 2, 0, ?, 1, ?)`,
      turnId,
      nativeTurnId,
      open ? 'OPEN' : 'ENDED',
      open ? null : 2,
    );
  }

  function accept(
    label: string,
    turnId = 'turn-1',
    nativeTurnId = 'native-turn-1',
    stopCycle: number | null = null,
  ): ConnectorInboxRecord {
    const eventKind =
      stopCycle === null ? 'USER_PROMPT_SUBMITTED' : 'ASSISTANT_STOP_OBSERVED';
    if (stopCycle !== null) {
      db.run(
        `UPDATE lag_connector_turns
         SET last_stop_cycle = MAX(last_stop_cycle, ?)
         WHERE turn_id = ?`,
        stopCycle,
        turnId,
      );
    }
    const identityKey = [
      'codex', 'installation-1', 'session-1', nativeTurnId, eventKind,
      ...(stopCycle === null ? [] : [`bridge-${label}`]),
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
      stopHookActive: stopCycle === null ? null : false,
      bridgeRequestId: `bridge-${label}`,
      payloadSha256: `sha256:${label}`,
      payload: `payload-${label}`,
      permissionGeneration: 2,
      deletionGenerationObserved: 0,
      occurredAtMs: null,
      capturedAtMs: 1,
    });
  }

  it('claims due rows atomically and never hands the same row out twice', () => {
    seedTurn('turn-1', 'native-turn-1');
    seedTurn('turn-2', 'native-turn-2', false);
    const first = accept('a', 'turn-1', 'native-turn-1');
    const second = accept('b', 'turn-2', 'native-turn-2');
    const now = Date.now();

    const claims = inbox.claimDue(now, 10, CLAIM_LEASE_MS);

    expect(claims.map((claim) => claim.record.inboxId)).toEqual([
      first.inboxId,
      second.inboxId,
    ]);
    expect(new Set(claims.map((claim) => claim.claimToken)).size).toBe(2);
    for (const claim of claims) {
      expect(claim.leaseUntilMs).toBeGreaterThanOrEqual(now + CLAIM_LEASE_MS);
      expect(inbox.get(claim.record.inboxId)).toMatchObject({
        status: 'running',
        claimToken: claim.claimToken,
        leaseUntilMs: claim.leaseUntilMs,
      });
    }
    // A claimed row is never handed out twice, even after its lease expires
    // in-process: only restart recovery recycles expired leases.
    expect(inbox.claimDue(now + CLAIM_LEASE_MS + 1, 10, CLAIM_LEASE_MS)).toEqual([]);
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'app_durable_jobs'",
      )?.n,
    ).toBe(0);
  });

  it('keeps one due head per canonical turn across accepted and retry_wait rows', () => {
    seedTurn('turn-1', 'native-turn-1');
    const head = accept('head');
    const tail = accept('tail', 'turn-1', 'native-turn-1', 1);
    const now = Date.now();

    let claims = inbox.claimDue(now, 10, CLAIM_LEASE_MS);
    expect(claims.map((claim) => claim.record.inboxId)).toEqual([head.inboxId]);

    // The head goes back to retry_wait; the tail still cannot overtake it.
    inbox.failClaimRetry(head.inboxId, claims[0]!.claimToken, now - 1, 'SIMULATED_FAILURE');
    expect(inbox.get(head.inboxId)).toMatchObject({
      status: 'retry_wait',
      retryCount: 1,
      lastErrorCode: 'SIMULATED_FAILURE',
      claimToken: null,
    });
    claims = inbox.claimDue(now, 10, CLAIM_LEASE_MS);
    expect(claims.map((claim) => claim.record.inboxId)).toEqual([head.inboxId]);

    // Only once the head is terminal may the tail be claimed.
    db.run("UPDATE lag_connector_turns SET state = 'DELETED' WHERE turn_id = 'turn-1'");
    inbox.completeClaimDiscarded(head.inboxId, claims[0]!.claimToken, 'DELETED_GENERATION');
    claims = inbox.claimDue(now, 10, CLAIM_LEASE_MS);
    expect(claims.map((claim) => claim.record.inboxId)).toEqual([tail.inboxId]);
  });

  it('completes, renews and fails claims only with the matching token', () => {
    seedTurn('turn-1', 'native-turn-1');
    seedTurn('turn-2', 'native-turn-2', false);
    const committed = accept('commit-me', 'turn-1', 'native-turn-1');
    const retried = accept('retry-me', 'turn-2', 'native-turn-2');
    const now = Date.now();
    const [firstClaim, secondClaim] = inbox.claimDue(now, 10, CLAIM_LEASE_MS);
    expect(firstClaim?.record.inboxId).toBe(committed.inboxId);
    expect(secondClaim?.record.inboxId).toBe(retried.inboxId);

    // Completion with a foreign or expired token is rejected and the claim
    // stays exactly as it was.
    expect(() =>
      inbox.completeClaimDiscarded(committed.inboxId, secondClaim!.claimToken, 'WRONG_TOKEN'),
    ).toThrowError(expect.objectContaining({ code: 'CONNECTOR_INBOX_STATE_CORRUPT' }));
    expect(inbox.get(committed.inboxId)?.status).toBe('running');

    db.run("UPDATE lag_connector_turns SET state = 'DELETED' WHERE turn_id = 'turn-1'");
    inbox.completeClaimCommitted(committed.inboxId, firstClaim!.claimToken, null, null);
    expect(inbox.get(committed.inboxId)).toMatchObject({
      status: 'committed',
      payload: null,
      claimToken: null,
      claimedAtMs: null,
      leaseUntilMs: null,
    });

    // Lease renewal is token-bound too.
    expect(inbox.renewClaim(retried.inboxId, firstClaim!.claimToken, now + 60_000)).toBe(false);
    expect(inbox.renewClaim(retried.inboxId, secondClaim!.claimToken, now + 60_000)).toBe(true);
    expect(inbox.get(retried.inboxId)?.leaseUntilMs).toBeGreaterThanOrEqual(now + 60_000);

    // Failure transitions follow the same CAS discipline.
    expect(() =>
      inbox.failClaimRetry(retried.inboxId, firstClaim!.claimToken, now, 'WRONG_TOKEN'),
    ).toThrowError(expect.objectContaining({ code: 'CONNECTOR_INBOX_STATE_CORRUPT' }));
    inbox.failClaimRetry(retried.inboxId, secondClaim!.claimToken, now + 5, 'TRANSIENT');
    expect(inbox.get(retried.inboxId)).toMatchObject({
      status: 'retry_wait',
      retryCount: 1,
      lastErrorCode: 'TRANSIENT',
      nextRetryAtMs: now + 5,
      claimToken: null,
      payload: `payload-retry-me`,
    });

    const reclaimed = inbox.claimDue(now + 5, 10, CLAIM_LEASE_MS);
    expect(reclaimed.map((claim) => claim.record.inboxId)).toEqual([retried.inboxId]);
    inbox.failClaimTerminal(retried.inboxId, reclaimed[0]!.claimToken, 'TERMINAL');
    expect(inbox.get(retried.inboxId)).toMatchObject({
      status: 'failed',
      retryCount: 2,
      payload: null,
      lastErrorCode: 'TERMINAL',
      claimToken: null,
    });
  });

  it('recovers only expired leases and leaves every other row untouched', () => {
    seedTurn('turn-1', 'native-turn-1');
    seedTurn('turn-2', 'native-turn-2', false);
    const claimed = accept('claimed', 'turn-1', 'native-turn-1');
    const waiting = accept('waiting', 'turn-2', 'native-turn-2');
    const now = Date.now();
    const [claim] = inbox.claimDue(now, 1, 1);
    expect(claim?.record.inboxId).toBe(claimed.inboxId);

    expect(inbox.recoverExpiredClaims(now)).toBe(0);
    expect(inbox.get(claimed.inboxId)?.status).toBe('running');

    expect(inbox.recoverExpiredClaims(now + 1_000)).toBe(1);
    expect(inbox.get(claimed.inboxId)).toMatchObject({
      status: 'retry_wait',
      retryCount: 0,
      lastErrorCode: 'CONNECTOR_INBOX_LEASE_EXPIRED',
      claimToken: null,
      claimedAtMs: null,
      leaseUntilMs: null,
    });
    expect(inbox.get(waiting.inboxId)).toMatchObject({
      status: 'accepted',
      retryCount: 0,
      lastErrorCode: null,
    });

    // The recovered row is claimable again under a fresh token; the stale
    // token cannot complete, renew or fail anything anymore.
    const reclaimed = inbox.claimDue(now + 1_000, 10, CLAIM_LEASE_MS);
    expect(reclaimed.map((entry) => entry.record.inboxId)).toEqual([
      claimed.inboxId,
      waiting.inboxId,
    ]);
    expect(() =>
      inbox.failClaimRetry(claimed.inboxId, claim!.claimToken, now + 3, 'STALE'),
    ).toThrowError(expect.objectContaining({ code: 'CONNECTOR_INBOX_STATE_CORRUPT' }));
  });
});
