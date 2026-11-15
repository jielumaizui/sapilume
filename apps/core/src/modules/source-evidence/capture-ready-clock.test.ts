import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { CODEX_AGENT_TYPE } from '../user-control/agent-catalog.js';
import { UserControl } from '../user-control/user-control.js';
import { SourceEvidence } from './source-evidence.js';
import { SourceEvidenceStateCorrupt } from './source-evidence-values.js';

// Candidate contract: accepted is ready independently of the wall-clock due
// value; retry_wait still waits for dueAtMs. Neither due storage nor ordering
// changes. This is a new regression suite, not a rewrite of old diagnostics.
const ACCEPTED_AT = Date.UTC(2026, 9, 24, 12);
const LEASE_MS = 30_000;

describe('Source connector accepted readiness across wall-clock rollback', () => {
  let sourceEvidence: SourceEvidence;
  let agentRegistrationId: string;
  let userId: string;
  const databases: SqliteDatabase[] = [];
  const directories: string[] = [];

  // Same real SQLite/migrations/Source owner fixture as the existing
  // source-connector-capture-work.test.ts. No mocked SQL or owner methods.
  beforeEach(() => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-capture-ready-clock-'));
    directories.push(directory);
    const database = openDatabase(join(directory, 'test.db'), 5_000);
    databases.push(database);
    runMigrations(database, defaultMigrationsDir);
    const userControl = new UserControl(new SqliteUserControlRepository(database));
    userId = userControl.getState().userId;
    agentRegistrationId = userControl.registerAgent(CODEX_AGENT_TYPE, 'enabled').agentRegistrationId;
    sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(database, new ReadModelStore(database)),
      new DataLifecycle(new SqliteDataLifecycleRepository(database, new ReadModelStore(database))),
    );
  });

  afterEach(() => {
    runAllCleanups('Source accepted-readiness fixture cleanup failed', [
      ...databases
        .splice(0)
        .reverse()
        .map((database) => () => database.close()),
      ...directories
        .splice(0)
        .reverse()
        .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
    ]);
  });

  function accept(
    label: string,
    options: {
      session?: string;
      turn?: string;
      eventKind?: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    } = {},
  ) {
    const payload = `synthetic-ready-clock-${label}`;
    const eventKind = options.eventKind ?? 'USER_PROMPT_SUBMITTED';
    const accepted = sourceEvidence.connectorCapture.accept(
      {
        userId: userId,
        agentRegistrationId,
        connectorInstallationId: 'installation-1',
        nativeSessionId: options.session ?? 'session-1',
        nativeTurnId: options.turn ?? `turn-${label}`,
        eventKind,
        origin: 'LIVE',
        bridgeRequestId: `bridge-${label}`,
        agentSessionGeneration: 1,
        permissionGeneration: 2,
        deletionGenerationObserved: 0,
        stopCycle: eventKind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
        stopHookActive: eventKind === 'ASSISTANT_STOP_OBSERVED' ? true : null,
        payloadSha256: `sha256:${createHash('sha256').update(payload).digest('hex')}`,
        payload,
        cwdHint: null,
        occurredAtMs: null,
        capturedAtMs: Date.now(),
      },
      { maxPendingEvents: 100, maxPendingPayloadBytes: 100_000 },
    );
    expect(accepted.outcome).toBe('ACCEPTED');
    if (accepted.inboxId === null) throw new Error('accepted Source fixture has no inbox id');
    return { inboxId: accepted.inboxId, payload };
  }

  function claimOne(inboxId: string) {
    const claims = sourceEvidence.connectorCapture.claimDue(Date.now(), 1, LEASE_MS);
    expect(claims.map((claim) => claim.record.inboxId)).toEqual([inboxId]);
    return claims[0]!;
  }

  it('claims an accepted row after a 270 ms rollback without rewriting its due value', () => {
    let now = ACCEPTED_AT;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const row = accept('rollback');
      expect(sourceEvidence.connectorCapture.inbox(row.inboxId)).toMatchObject({
        status: 'accepted',
        dueAtMs: ACCEPTED_AT,
        receivedAtMs: ACCEPTED_AT,
        retryCount: 0,
        claimToken: null,
      });
      const stop = accept('rollback-stop', { turn: 'turn-rollback', eventKind: 'ASSISTANT_STOP_OBSERVED' });

      now -= 270;
      const claim = claimOne(row.inboxId);
      expect(claim.claimedAtMs).toBe(now);
      expect(claim.leaseUntilMs).toBe(now + LEASE_MS);
      expect(claim.record).toMatchObject({
        status: 'running',
        dueAtMs: ACCEPTED_AT,
        receivedAtMs: ACCEPTED_AT,
        payload: row.payload,
        retryCount: 0,
        lastErrorCode: null,
        claimToken: claim.claimToken,
      });
      expect(sourceEvidence.connectorCapture.claimDue(now, 100, LEASE_MS)).toEqual([]);
      const capture = sourceEvidence.connectorCapture;
      capture.retry(row.inboxId, claim.claimToken, ACCEPTED_AT + 500, 'ROLLBACK_RETRY');
      expect(capture.claimDue(now, 100, LEASE_MS)).toEqual([]);
      expect(capture.inbox(stop.inboxId)).toMatchObject({ status: 'accepted', dueAtMs: ACCEPTED_AT, claimToken: null });
      now = ACCEPTED_AT + 500;
      const retried = claimOne(row.inboxId);
      capture.discard(row.inboxId, retried.claimToken, 'TEST_TERMINAL');
      now = ACCEPTED_AT - 270;
      expect(claimOne(stop.inboxId).record.eventKind).toBe('ASSISTANT_STOP_OBSERVED');
    } finally {
      clock.mockRestore();
    }
  });

  it('preserves limit and same-session USER-before-STOP protection through running and retry states', () => {
    let now = ACCEPTED_AT + 1;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const user = accept('ordered-user', { turn: 'ordered-turn' });
      // STOP has an earlier due value but a later acceptance sequence.
      now = ACCEPTED_AT;
      const stop = accept('ordered-stop', { turn: 'ordered-turn', eventKind: 'ASSISTANT_STOP_OBSERVED' });
      now = ACCEPTED_AT + 1;
      const capture = sourceEvidence.connectorCapture;

      expect(capture.hasEarlierEvent(stop.inboxId)).toBe(true);
      expect(capture.claimDue(now, 0, LEASE_MS)).toEqual([]);
      const first = claimOne(user.inboxId);
      expect(capture.inbox(stop.inboxId)).toMatchObject({ status: 'accepted', dueAtMs: ACCEPTED_AT, claimToken: null });
      expect(capture.claimDue(now, 100, LEASE_MS)).toEqual([]);

      const retryDue = ACCEPTED_AT + 500;
      capture.retry(user.inboxId, first.claimToken, retryDue, 'ORDERED_RETRY');
      expect(capture.claimDue(now, 100, LEASE_MS)).toEqual([]);
      now = retryDue - 1;
      expect(capture.claimDue(now, 100, LEASE_MS)).toEqual([]);
      now = retryDue;
      const retried = claimOne(user.inboxId);
      expect(capture.claimDue(now, 100, LEASE_MS)).toEqual([]);
      capture.discard(user.inboxId, retried.claimToken, 'TEST_TERMINAL');
      expect(capture.hasEarlierEvent(stop.inboxId)).toBe(false);
      const stopClaim = claimOne(stop.inboxId);
      expect(stopClaim.record.eventKind).toBe('ASSISTANT_STOP_OBSERVED');
      capture.discard(stop.inboxId, stopClaim.claimToken, 'TEST_TERMINAL');
      expect(capture.claimDue(now, 100, LEASE_MS)).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps a blocked stream out of the limited ready page while preserving direct claim protection', () => {
    let now = ACCEPTED_AT;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const capture = sourceEvidence.connectorCapture;
      const user = accept('blocked-user', { turn: 'blocked-turn' });
      now += 1;
      const stop = accept('blocked-stop', { turn: 'blocked-turn', eventKind: 'ASSISTANT_STOP_OBSERVED' });
      const running = capture.claim(user.inboxId, LEASE_MS)!;
      expect(running).not.toBeNull();
      expect(capture.hasEarlierEvent(stop.inboxId)).toBe(true);
      expect(capture.claim(stop.inboxId, LEASE_MS)).toBeNull();
      capture.retry(user.inboxId, running.claimToken, ACCEPTED_AT + 500, 'BLOCKED_RETRY');
      now += 1;
      const independent = accept('independent', { session: 'session-2' });
      expect(capture.claim(stop.inboxId, LEASE_MS)).toBeNull();
      const ready = claimOne(independent.inboxId);
      capture.discard(independent.inboxId, ready.claimToken, 'TEST_TERMINAL');
      expect(capture.claimDue(now, 1, LEASE_MS)).toEqual([]);
      now = ACCEPTED_AT + 500;
      const retried = claimOne(user.inboxId);
      capture.discard(user.inboxId, retried.claimToken, 'TEST_TERMINAL');
      expect(capture.hasEarlierEvent(stop.inboxId)).toBe(false);
      expect(claimOne(stop.inboxId).record.inboxId).toBe(stop.inboxId);
    } finally {
      clock.mockRestore();
    }
  });

  it('preserves earlier-event lookup for a terminal candidate when its peer is the sole pending row', () => {
    const earlier = accept('earlier');
    const terminal = accept('terminal');
    // A terminal receipt can still be queried; the public lookup does not
    // require the candidate itself to be pending. Keep that SQL contract.
    const database = databases.at(-1)!;
    database.run(
      `UPDATE se_connector_inbox SET status = 'discarded', payload = NULL,
         processed_at_ms = ?, last_error_code = 'TEST_TERMINAL' WHERE inbox_id = ?`,
      Date.now(),
      terminal.inboxId,
    );
    const capture = sourceEvidence.connectorCapture;
    expect(capture.hasEarlierEvent(terminal.inboxId)).toBe(true);
    expect(capture.hasEarlierEvent(earlier.inboxId)).toBe(false);
    expect(capture.hasEarlierEvent('absent-inbox')).toBe(false);
    expect(capture.claim(terminal.inboxId, LEASE_MS)).toBeNull();
    expect(capture.claimDue(Date.now(), 100, LEASE_MS).map((claim) => claim.record.inboxId)).toEqual([earlier.inboxId]);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it.each(['payload = NULL', "status = 'CORRUPT'"])('rejects a corrupt persisted acceptance receipt (%s) before freezing its cut', (mutation) => {
    const database = databases.at(-1)!;
    database.exec('PRAGMA ignore_check_constraints = ON');
    database.exec(`CREATE TEMP TRIGGER corrupt_acceptance AFTER INSERT ON se_connector_inbox BEGIN
      UPDATE se_connector_inbox SET ${mutation} WHERE inbox_id = NEW.inbox_id;
    END`);
    try {
      expect(() => accept('corrupt-receipt')).toThrow(SourceEvidenceStateCorrupt);
      expect(database.get('SELECT COUNT(*) AS count FROM se_connector_turns')).toEqual({ count: 0 });
      expect(database.get('SELECT COUNT(*) AS count FROM se_connector_inbox')).toEqual({ count: 0 });
      expect(database.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual({ count: 0 });
    } finally {
      database.exec('DROP TRIGGER corrupt_acceptance');
      database.exec('PRAGMA ignore_check_constraints = OFF');
    }
  });

  it('keeps retry_wait blocked at due minus one and claims it at exact due', () => {
    let now = ACCEPTED_AT;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const row = accept('retry-boundary');
      const first = claimOne(row.inboxId);
      const retryDue = ACCEPTED_AT + 1_000;
      const capture = sourceEvidence.connectorCapture;
      capture.retry(row.inboxId, first.claimToken, retryDue, 'TRANSIENT_RETRY');
      expect(capture.inbox(row.inboxId)).toMatchObject({
        status: 'retry_wait',
        dueAtMs: retryDue,
        retryCount: 1,
        lastErrorCode: 'TRANSIENT_RETRY',
        claimToken: null,
        claimedAtMs: null,
        leaseUntilMs: null,
        payload: row.payload,
      });
      now = retryDue - 1;
      expect(capture.claimDue(now, 100, LEASE_MS)).toEqual([]);
      now = retryDue;
      const second = claimOne(row.inboxId);
      expect(second.claimToken).not.toBe(first.claimToken);
      expect(second.record).toMatchObject({ status: 'running', dueAtMs: retryDue, retryCount: 1, payload: row.payload });
      expect(second.claimedAtMs).toBe(retryDue);
      expect(second.leaseUntilMs).toBe(retryDue + LEASE_MS);
    } finally {
      clock.mockRestore();
    }
  });

  it('does not bypass a negative predecessor while rejecting its invalid pending receipt', () => {
    const earlier = accept('unknown-order');
    const later = accept('after-unknown');
    const database = databases.at(-1)!;
    // Preserve the legal migrated ordering representation, including its
    // negative sequence; no check or foreign-key constraint is disabled.
    database.run(
      `UPDATE se_connector_turns SET acceptance_order_known = 0, acceptance_seq = -1, hook_target_cut_json = NULL,
         live_order_unknown_before_seq = (SELECT MAX(acceptance_seq) FROM se_connector_turns)
       WHERE connector_turn_id = (SELECT connector_turn_id FROM se_connector_inbox WHERE inbox_id = ?)`,
      earlier.inboxId,
    );
    const capture = sourceEvidence.connectorCapture;
    expect(capture.hasEarlierEvent(later.inboxId)).toBe(true);
    expect(capture.claim(later.inboxId, LEASE_MS)).toBeNull();
    expect(() => capture.claimDue(Date.now(), 100, LEASE_MS)).toThrow(SourceEvidenceStateCorrupt);
    expect(database.get('SELECT status, claim_token FROM se_connector_inbox WHERE inbox_id = ?', earlier.inboxId)).toEqual({
      status: 'accepted',
      claim_token: null,
    });
    database.run("UPDATE se_connector_inbox SET status = 'retry_wait', due_at_ms = ? WHERE inbox_id = ?", Date.now() + 60_000, earlier.inboxId);
    expect(capture.hasEarlierEvent(later.inboxId)).toBe(true);
    expect(capture.claim(later.inboxId, LEASE_MS)).toBeNull();
    expect(capture.claimDue(Date.now(), 100, LEASE_MS)).toEqual([]);
    // A migrated unknown-order historical turn without an active inbox is
    // retained, but does not block a new legal accepted event.
    database.run('DELETE FROM se_connector_inbox WHERE inbox_id = ?', earlier.inboxId);
    expect(capture.hasEarlierEvent(later.inboxId)).toBe(false);
    expect(claimOne(later.inboxId).record.inboxId).toBe(later.inboxId);
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it.each(['direct', 'due'] as const)('rolls back the entire %s claim when persisted readback is corrupt', (mode) => {
    const first = accept(`atomic-${mode}-first`, { session: 'atomic-first' });
    const second = accept(`atomic-${mode}-second`, { session: 'atomic-second' });
    const database = databases[0]!;
    const persistedClaims = () =>
      database.all(`SELECT inbox.inbox_id, inbox.status, inbox.claim_token,
      inbox.claimed_at_ms, inbox.lease_until_ms, turn.acceptance_seq, turn.acceptance_order_known
      FROM se_connector_inbox AS inbox JOIN se_connector_turns AS turn USING (connector_turn_id)
      ORDER BY inbox.inbox_id`);
    const beforeClaim = persistedClaims();
    database.exec(`CREATE TEMP TRIGGER corrupt_claim AFTER UPDATE OF status ON se_connector_inbox
      WHEN NEW.status = 'running' BEGIN
        UPDATE se_connector_turns SET acceptance_order_known = 0, acceptance_seq = -acceptance_seq,
          hook_target_cut_json = NULL,
          live_order_unknown_before_seq = (SELECT MAX(acceptance_seq) FROM se_connector_turns)
        WHERE connector_turn_id = NEW.connector_turn_id;
      END`);
    try {
      expect(() =>
        mode === 'direct' ? sourceEvidence.connectorCapture.claim(first.inboxId, LEASE_MS) : sourceEvidence.connectorCapture.claimDue(Date.now(), 2, LEASE_MS),
      ).toThrow(SourceEvidenceStateCorrupt);
      expect(persistedClaims()).toEqual(beforeClaim);
      for (const row of [first, second]) {
        expect(sourceEvidence.connectorCapture.inbox(row.inboxId)).toMatchObject({
          status: 'accepted',
          claimToken: null,
          claimedAtMs: null,
          leaseUntilMs: null,
          payload: row.payload,
        });
      }
    } finally {
      database.exec('DROP TRIGGER corrupt_claim');
    }
    const claims = sourceEvidence.connectorCapture.claimDue(Date.now(), 2, LEASE_MS);
    expect(new Set(claims.map((claim) => claim.record.inboxId))).toEqual(new Set([first.inboxId, second.inboxId]));
    expect(new Set(claims.map((claim) => claim.claimToken)).size).toBe(2);
  });

  it('claims a full independent batch with distinct durable tokens and no repeated ownership', () => {
    const rows = Array.from({ length: 20 }, (_, index) => accept(`batch-${index}`, { session: `batch-session-${index}` }));
    const capture = sourceEvidence.connectorCapture;
    const claims = capture.claimDue(Date.now(), rows.length, LEASE_MS);
    expect(new Set(claims.map((claim) => claim.record.inboxId))).toEqual(new Set(rows.map((row) => row.inboxId)));
    expect(new Set(claims.map((claim) => claim.claimToken)).size).toBe(rows.length);
    for (const claim of claims) {
      expect(capture.inbox(claim.record.inboxId)).toMatchObject({ status: 'running', claimToken: claim.claimToken });
      expect(capture.claim(claim.record.inboxId, LEASE_MS)).toBeNull();
    }
    expect(capture.claimDue(Date.now(), rows.length, LEASE_MS)).toEqual([]);
  });

  it('fences the old token after release and a rollback that leaves the row already due', () => {
    let now = ACCEPTED_AT;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const row = accept('stale-token');
      const capture = sourceEvidence.connectorCapture;
      now += 300;
      const first = claimOne(row.inboxId);
      capture.release(row.inboxId, first.claimToken, 'accepted');
      now -= 270;
      const second = claimOne(row.inboxId);
      expect(second.claimToken).not.toBe(first.claimToken);
      const held = capture.inbox(row.inboxId);

      expect(capture.renew(row.inboxId, first.claimToken, now + 2 * LEASE_MS)).toBe(false);
      expect(() => capture.retry(row.inboxId, first.claimToken, ACCEPTED_AT + 1_000, 'STALE_RETRY')).toThrow(SourceEvidenceStateCorrupt);
      expect(() => capture.release(row.inboxId, first.claimToken, 'retry_wait')).toThrow(SourceEvidenceStateCorrupt);
      expect(() => capture.discard(row.inboxId, first.claimToken, 'STALE_DISCARD')).toThrow(SourceEvidenceStateCorrupt);
      expect(capture.inbox(row.inboxId)).toEqual(held);
      expect(capture.renew(row.inboxId, second.claimToken, now + 2 * LEASE_MS)).toBe(true);
      expect(capture.inbox(row.inboxId)).toMatchObject({
        status: 'running',
        claimToken: second.claimToken,
        dueAtMs: ACCEPTED_AT,
        retryCount: 0,
        leaseUntilMs: now + 2 * LEASE_MS,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('preserves due and retry count when release restores accepted or retry_wait', () => {
    let now = ACCEPTED_AT;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const row = accept('release');
      const capture = sourceEvidence.connectorCapture;
      now += 300;
      const first = claimOne(row.inboxId);
      capture.release(row.inboxId, first.claimToken, 'accepted');
      expect(capture.inbox(row.inboxId)).toMatchObject({
        status: 'accepted',
        dueAtMs: ACCEPTED_AT,
        retryCount: 0,
        claimToken: null,
        claimedAtMs: null,
        leaseUntilMs: null,
      });
      now -= 270;
      const second = claimOne(row.inboxId);
      const retryDue = ACCEPTED_AT + 1_000;
      capture.retry(row.inboxId, second.claimToken, retryDue, 'RELEASE_RETRY');
      now = retryDue;
      const third = claimOne(row.inboxId);
      capture.release(row.inboxId, third.claimToken, 'retry_wait');
      expect(capture.inbox(row.inboxId)).toMatchObject({
        status: 'retry_wait',
        dueAtMs: retryDue,
        retryCount: 1,
        lastErrorCode: 'RELEASE_RETRY',
        claimToken: null,
        claimedAtMs: null,
        leaseUntilMs: null,
      });
      now -= 270;
      expect(capture.claimDue(now, 100, LEASE_MS)).toEqual([]);
      now = retryDue;
      expect(claimOne(row.inboxId).claimToken).not.toBe(third.claimToken);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps recovery strict at lease expiry and retains due gating for the recovered retry', () => {
    let now = ACCEPTED_AT;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const row = accept('recovery');
      const capture = sourceEvidence.connectorCapture;
      const first = claimOne(row.inboxId);
      now -= 270;
      expect(capture.recoverExpired(now)).toBe(0);
      expect(capture.claimDue(now, 100, LEASE_MS)).toEqual([]);
      now = first.leaseUntilMs;
      expect(capture.recoverExpired(now)).toBe(0);
      expect(capture.inbox(row.inboxId)).toMatchObject({ status: 'running', claimToken: first.claimToken });
      now += 1;
      const recoveredAt = now;
      expect(capture.recoverExpired(now)).toBe(1);
      expect(capture.inbox(row.inboxId)).toMatchObject({
        status: 'retry_wait',
        dueAtMs: recoveredAt,
        retryCount: 1,
        lastErrorCode: 'CLAIM_EXPIRED',
        claimToken: null,
        claimedAtMs: null,
        leaseUntilMs: null,
        payload: row.payload,
      });
      now -= 270;
      expect(capture.claimDue(now, 100, LEASE_MS)).toEqual([]);
      now = recoveredAt;
      const second = claimOne(row.inboxId);
      expect(second.claimToken).not.toBe(first.claimToken);
      expect(second.record).toMatchObject({ status: 'running', dueAtMs: recoveredAt, retryCount: 1 });
      expect(capture.renew(row.inboxId, first.claimToken, now + LEASE_MS)).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('retains due ordering and the requested limit across independent sessions and mixed ready states', () => {
    let now = ACCEPTED_AT - 100;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const capture = sourceEvidence.connectorCapture;
      const retry = accept('sort-retry', { session: 'retry-session' });
      const retryClaim = claimOne(retry.inboxId);
      capture.retry(retry.inboxId, retryClaim.claimToken, ACCEPTED_AT + 250, 'SORT_RETRY');

      // Deliberately insert in a different order from due_at_ms; all accepted
      // timestamps come from the real accept owner rather than direct SQL.
      now = ACCEPTED_AT + 400;
      const last = accept('sort-last', { session: 'last-session' });
      now = ACCEPTED_AT + 200;
      const first = accept('sort-first', { session: 'first-session' });
      now = ACCEPTED_AT + 300;
      const middle = accept('sort-middle', { session: 'middle-session' });
      now = ACCEPTED_AT + 270;

      // First + retry are in the due range; middle + last are future accepted
      // rows. The merged result must retain one global ordering and limit.
      const firstBatch = capture.claimDue(now, 3, LEASE_MS);
      expect(firstBatch.map((claim) => claim.record.inboxId)).toEqual([first.inboxId, retry.inboxId, middle.inboxId]);
      expect(firstBatch.map((claim) => claim.record.dueAtMs)).toEqual([ACCEPTED_AT + 200, ACCEPTED_AT + 250, ACCEPTED_AT + 300]);
      expect(claimOne(last.inboxId).record.dueAtMs).toBe(ACCEPTED_AT + 400);
      expect(capture.claimDue(now, 100, LEASE_MS)).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['lookup', 'direct', 'due'] as const)('bounds %s ordering checks by active inbox work instead of completed turn history', (entry) => {
    const capture = sourceEvidence.connectorCapture;
    for (let index = 0; index < 64; index += 1) {
      const row = accept(`historical-${index}`);
      const claim = capture.claim(row.inboxId, LEASE_MS);
      expect(claim).not.toBeNull();
      capture.discard(row.inboxId, claim!.claimToken, 'TEST_TERMINAL');
    }
    const target = accept('active-after-history');
    const db = databases.at(-1)!;
    const get = vi.spyOn(db, 'get');
    const all = vi.spyOn(db, 'all');
    let queries: typeof all.mock.calls = [];
    try {
      if (entry === 'lookup') expect(capture.hasEarlierEvent(target.inboxId)).toBe(false);
      else if (entry === 'direct') expect(capture.claim(target.inboxId, LEASE_MS)?.record.inboxId).toBe(target.inboxId);
      else expect(capture.claimDue(Date.now(), 1, LEASE_MS).map((claim) => claim.record.inboxId)).toEqual([target.inboxId]);
      queries = [...get.mock.calls, ...all.mock.calls].filter(([sql]) => sql.includes('earlier_inbox'));
    } finally {
      get.mockRestore();
      all.mockRestore();
    }
    expect(queries.length).toBeGreaterThan(0);
    for (const [sql, ...parameters] of queries) {
      const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...parameters).map((row) => row.detail);
      expect(plan.join('\n')).toContain('SEARCH earlier_inbox USING INDEX se_connector_inbox_due (status=?)');
      expect(plan.join('\n')).toMatch(/SEARCH earlier_turn USING INDEX sqlite_autoindex_se_connector_turns_1 \(connector_turn_id=\? AND rowid<\?\)/u);
      expect(plan.join('\n')).not.toMatch(/SEARCH earlier_turn USING INDEX se_connector_turns_/u);
    }
  });
});
