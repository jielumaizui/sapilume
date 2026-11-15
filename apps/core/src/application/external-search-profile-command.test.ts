import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../composition/database-platform-policy.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteModelProfileRepository } from '../adapters/sqlite/model-profile-repository.js';
import { SqliteSourceExternalSearchRepository } from '../adapters/sqlite/source-external-search-repository.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { ExternalSearchProfileOwner } from '../modules/user-control/external-search-profile.js';
import type { SaveExternalSearchProfile } from '../modules/user-control/external-search-profile-contract.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { InMemorySecureCredentialStore, SecureCredentialAlreadyExists } from '../platform/platform-adapter.js';
import { createExternalSearchOperation } from '../test-support/external-search-operation-fixture.js';
import { ModelCredentialCleanup } from './model-credential-cleanup.js';
import {
  ExternalSearchProfileCommand,
  ExternalSearchProfileSaveCleanupFailed,
  TAVILY_CREDENTIAL_SERVICE as service,
} from './external-search-profile-command.js';

const fixtures: { dir: string; db: SqliteDatabase }[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) {
    if (fixture.db.isOpen) fixture.db.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

function input(count: number, expectedGeneration = 0): SaveExternalSearchProfile {
  return {
    expectedGeneration,
    enabled: true,
    fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
    resultHostAllowlist: [],
    credentialSlots: Array.from({ length: count }, (_, index) => ({
      ordinal: index + 1,
      quotaPoolRef: 'default',
      credential: { action: 'set', secret: `synthetic-ap01-secret-${index}` },
    })),
  };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-ap01-'));
  const path = join(dir, 'synthetic.db');
  const db = openDatabase(path, 5000);
  fixtures.push({ dir, db });
  runMigrations(db, defaultMigrationsDir);
  db.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  const credentials = new InMemorySecureCredentialStore();
  const repository = new SqliteModelProfileRepository(db);
  const owner = new ExternalSearchProfileOwner(new SqliteConfigurationRepository(db));
  const userControl = new UserControl(new SqliteUserControlRepository(db), repository);
  const operations = new SqliteSourceExternalSearchRepository(db);
  const command = new ExternalSearchProfileCommand({
    owner,
    credentials,
    userControl,
    operations,
    usage: {
      remainingPlanCredits: async () => {
        throw new Error('REMOTE_USAGE_FORBIDDEN');
      },
    },
    transact: (work) => db.transaction(work),
    restoreEpoch: () => db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id=1')!.restore_epoch,
  });
  return { path, db, command, owner, credentials, userControl, repository, operations };
}

function rejectProfile(db: SqliteDatabase) {
  db.exec(
    `CREATE TRIGGER ap01_reject_profile BEFORE INSERT ON app_configuration_values
       WHEN NEW.key='p5.external_search_profile' BEGIN SELECT RAISE(ABORT,'AP01_PROFILE_FAILURE'); END`,
  );
}

function queueRows(db: SqliteDatabase) {
  return db.all<{ account: string; status: string }>('SELECT account,status FROM uc_credential_cleanup_operations ORDER BY rowid');
}

function worker(repository: SqliteModelProfileRepository, credentials: InMemorySecureCredentialStore, onTerminalFailure = vi.fn()) {
  return new ModelCredentialCleanup({ repository, credentials, claimLeaseMs: 10, retryPolicy: { maxAttempts: 2, delayMs: () => 1 }, onTerminalFailure });
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected command failure');
}

const positions = [1, 2, 3].flatMap((count) => Array.from({ length: count }, (_, index) => ({ count, position: index + 1 })));

describe('external search profile save rollback through SQLite and the existing credential cleanup owner', () => {
  it.each([1, 2, 3])('rejects invalid pure profiles before creating any of %i credentials', async (count) => {
    const f = fixture();
    const create = vi.spyOn(f.credentials, 'create');
    await expect(f.command.save({ ...input(count), fetchEgressClass: 'HOST_ALLOWLIST', resultHostAllowlist: [] })).rejects.toThrow();
    await expect(f.command.save({ ...input(count), resultHostAllowlist: ['example.com'] })).rejects.toThrow();
    const gaps = input(count);
    gaps.credentialSlots[0]!.ordinal = 2;
    await expect(f.command.save(gaps)).rejects.toThrow('EXTERNAL_SEARCH_SLOTS_INVALID');
    const missingKeep = input(count);
    missingKeep.credentialSlots[count - 1]!.credential = { action: 'keep' };
    await expect(f.command.save(missingKeep)).rejects.toThrow('EXTERNAL_SEARCH_CREDENTIAL_REBIND_REQUIRED');
    expect(create).not.toHaveBeenCalled();
    expect(f.owner.read()).toBeNull();
    expect(queueRows(f.db)).toEqual([]);
  });

  it('accepts the legal host allowlist and validates every keep before creating earlier set slots', async () => {
    const f = fixture();
    const first = await f.command.save({ ...input(1), fetchEgressClass: 'HOST_ALLOWLIST', resultHostAllowlist: ['example.com'] });
    expect(first).toMatchObject({ fetchEgressClass: 'HOST_ALLOWLIST', resultHostAllowlist: ['example.com'] });
    const create = vi.spyOn(f.credentials, 'create');
    const missing = input(2, 1);
    missing.credentialSlots[1]!.credential = { action: 'keep' };
    await expect(f.command.save(missing)).rejects.toThrow('EXTERNAL_SEARCH_CREDENTIAL_UNKNOWN');
    expect(create).not.toHaveBeenCalled();
    expect(f.owner.read()).toEqual(first);
  });

  it.each(positions.flatMap((row) => ['before-write', 'after-write', 'duplicate'].map((mode) => ({ ...row, mode }))))(
    'settles $count slots when create $position fails $mode, preserving explicit duplicates',
    async ({ count, position, mode }) => {
      const f = fixture();
      const create = f.credentials.create.bind(f.credentials);
      const primary = mode === 'duplicate' ? new SecureCredentialAlreadyExists() : new Error('synthetic creation failure');
      const refs: string[] = [];
      vi.spyOn(f.credentials, 'create').mockImplementation(async (serviceName, account, secret) => {
        refs.push(account);
        if (refs.length !== position || mode !== 'before-write') await create(serviceName, account, secret);
        if (refs.length === position) throw primary;
      });
      const remove = vi.spyOn(f.credentials, 'delete');
      expect(await failure(f.command.save(input(count)))).toBe(primary);
      expect(refs).toHaveLength(position);
      expect(remove.mock.calls.map((call) => call[1])).toEqual(mode === 'duplicate' ? refs.slice(0, -1) : refs);
      for (const [index, ref] of refs.entries()) expect(f.credentials.isPresent(service, ref)).toBe(mode === 'duplicate' && index === position - 1);
      expect(f.owner.read()).toBeNull();
      expect(queueRows(f.db)).toEqual([]);
    },
  );

  it.each(positions)('continues all $count deletions when delete $position fails', async ({ count, position }) => {
    const f = fixture();
    rejectProfile(f.db);
    const remove = f.credentials.delete.bind(f.credentials);
    const refs: string[] = [];
    const deletionError = new Error('synthetic deletion failure');
    vi.spyOn(f.credentials, 'delete').mockImplementation(async (serviceName, account) => {
      refs.push(account);
      if (refs.length === position) throw deletionError;
      await remove(serviceName, account);
    });
    const error = await failure(f.command.save(input(count)));
    expect(error).toBeInstanceOf(ExternalSearchProfileSaveCleanupFailed);
    if (!(error instanceof ExternalSearchProfileSaveCleanupFailed)) throw error;
    expect(error.cause).toMatchObject({ message: 'AP01_PROFILE_FAILURE' });
    expect(error.errors).toEqual([error.cause, deletionError]);
    expect(refs).toHaveLength(count);
    expect(error.cleanup).toEqual([{ credentialRef: refs[position - 1], cleanupRecord: 'RECORDED' }]);
    expect(queueRows(f.db)).toEqual([{ account: refs[position - 1], status: 'PENDING' }]);
    expect(f.owner.read()).toBeNull();
    for (const [index, ref] of refs.entries()) expect(f.credentials.isPresent(service, ref)).toBe(index === position - 1);
  });

  it.each([1, 2, 3].flatMap((count) => Array.from({ length: 1 << count }, (_, rejectedMask) => ({ count, rejectedMask }))))(
    'settles every deletion and actual SQLite enqueue failure subset $rejectedMask of $count',
    async ({ count, rejectedMask }) => {
      const f = fixture();
      rejectProfile(f.db);
      f.db.exec(
        `CREATE TABLE ap01_rejected_accounts(account TEXT PRIMARY KEY);
         CREATE TRIGGER ap01_reject_queue BEFORE INSERT ON uc_credential_cleanup_operations
           WHEN EXISTS(SELECT 1 FROM ap01_rejected_accounts WHERE account=NEW.account)
           BEGIN SELECT RAISE(ABORT,'AP01_ENQUEUE_FAILURE'); END`,
      );
      const create = f.credentials.create.bind(f.credentials);
      const refs: string[] = [];
      vi.spyOn(f.credentials, 'create').mockImplementation(async (serviceName, account, secret) => {
        if (rejectedMask & (1 << refs.length)) f.db.run('INSERT INTO ap01_rejected_accounts VALUES (?)', account);
        refs.push(account);
        await create(serviceName, account, secret);
      });
      const deletionError = new Error('synthetic deletion failure');
      const remove = vi.spyOn(f.credentials, 'delete').mockRejectedValue(deletionError);
      const error = await failure(f.command.save(input(count)));
      if (!(error instanceof ExternalSearchProfileSaveCleanupFailed)) throw error;
      expect(error.cause).toMatchObject({ message: 'AP01_PROFILE_FAILURE' });
      const unrecorded = refs.filter((_, index) => rejectedMask & (1 << index));
      expect(error.errors[0]).toBe(error.cause);
      expect(error.errors).toHaveLength(1 + count + unrecorded.length);
      expect(remove.mock.calls.map((call) => call[1])).toEqual(refs);
      expect(error.cleanup).toEqual(
        refs.map((credentialRef, index) => ({ credentialRef, cleanupRecord: rejectedMask & (1 << index) ? 'NOT_RECORDED' : 'RECORDED' })),
      );
      expect(queueRows(f.db)).toEqual(refs.filter((ref) => !unrecorded.includes(ref)).map((account) => ({ account, status: 'PENDING' })));
      expect(f.owner.read()).toBeNull();
      expect(f.db.all('SELECT * FROM app_configuration_revisions WHERE key=?', 'p5.external_search_profile')).toEqual([]);
    },
  );

  it.each([1, 2, 3])('rolls back all %i refs after a deferred SQLite commit failure', async (count) => {
    const f = fixture();
    f.db.exec(
      `CREATE TABLE ap01_parent(id INTEGER PRIMARY KEY);
       CREATE TABLE ap01_child(id INTEGER REFERENCES ap01_parent(id) DEFERRABLE INITIALLY DEFERRED);
       CREATE TRIGGER ap01_fail_commit AFTER INSERT ON app_configuration_values
         WHEN NEW.key='p5.external_search_profile' BEGIN INSERT INTO ap01_child VALUES(1); END`,
    );
    const remove = vi.spyOn(f.credentials, 'delete');
    await expect(f.command.save(input(count))).rejects.toThrow(/FOREIGN KEY/iu);
    expect(remove).toHaveBeenCalledTimes(count);
    expect(f.owner.read()).toBeNull();
    expect(f.db.all('SELECT * FROM ap01_child')).toEqual([]);
    expect(queueRows(f.db)).toEqual([]);
  });

  it.each(['success', 'cancel', 'old-cleanup-enqueue'].flatMap((stage) => ['SEND_INTENT_DURABLE', 'SENT'].map((sentState) => ({ stage, sentState }))))(
    'atomically saves profile, unsent cancellation and budgets at $stage with $sentState protected',
    async ({ stage, sentState }) => {
      const f = fixture();
      const nowMs = Date.UTC(2026, 8, 23, 3);
      vi.spyOn(Date, 'now').mockReturnValue(nowMs);
      const previous = await f.command.save(input(1));
      const searchProfile = {
        ...previous,
        confirmedCreditAllowance: {
          observedAtMs: nowMs,
          contractDigest: 'a'.repeat(64),
          pools: [{ quotaPoolRef: 'default', remainingCredits: 1000, resetAtMs: null }],
        },
      };
      const reserve = (index: number) => {
        const operation = createExternalSearchOperation(f.operations, searchProfile, index);
        const claimed = f.operations.claimDue(nowMs, 1, 10000)[0]!;
        expect(claimed.workId).toBe(operation.operationId);
        const claim = { operationId: claimed.workId, claimToken: claimed.claimToken, leaseUntilMs: claimed.leaseUntilMs };
        const attempt = f.operations.reserveAttempt({
          claim,
          kind: 'SEARCH',
          roundOrdinal: 1,
          resultId: null,
          requestDigest: 'f'.repeat(64),
          destination: { provider: 'TAVILY_SEARCH_V1' },
          reservedBytes: 0,
          nowMs,
        });
        return { operation, claim, attempt };
      };
      const unsent = reserve(1);
      const sent = reserve(2);
      f.operations.markSendIntentDurable({
        claim: sent.claim,
        attemptId: sent.attempt.attemptId,
        inputSnapshot: { planId: sent.operation.currentPlanId, roundOrdinal: 1, queryDigest: sent.attempt.requestDigest, maxResults: 5 },
        nowMs,
      });
      if (sentState === 'SENT')
        f.operations.markSent({
          attemptId: sent.attempt.attemptId,
          acceptedInputCut: { planId: sent.operation.currentPlanId, roundOrdinal: 1, queryDigest: sent.attempt.requestDigest },
          sentAtMs: nowMs,
        });
      const queued = createExternalSearchOperation(f.operations, searchProfile, 3);
      const snapshot = () => ({
        operations: f.db.all('SELECT * FROM se_external_search_operations ORDER BY operation_id'),
        attempts: f.db.all('SELECT * FROM se_external_search_attempts ORDER BY attempt_id'),
        budgets: f.db.all('SELECT * FROM se_external_search_budget_buckets ORDER BY user_id'),
        pools: f.db.all('SELECT * FROM se_external_search_pool_usage ORDER BY user_id,quota_pool_ref'),
      });
      const before = snapshot();
      const sentOperation = f.operations.read(sent.operation.operationId);
      const sentAttempts = f.operations.listAttempts(sent.operation.operationId);
      const primary = new Error('synthetic failure after actual cancellation');
      if (stage === 'cancel') {
        const cancel = f.operations.cancelQueuedAndReserved.bind(f.operations);
        vi.spyOn(f.operations, 'cancelQueuedAndReserved').mockImplementation((reason, atMs) => {
          expect(cancel(reason, atMs)).toBe(2);
          throw primary;
        });
      } else if (stage === 'old-cleanup-enqueue') {
        f.db.exec(`CREATE TRIGGER ap01_reject_old_cleanup BEFORE INSERT ON uc_credential_cleanup_operations
          BEGIN SELECT RAISE(ABORT,'AP01_OLD_CLEANUP_FAILURE'); END`);
      }
      if (stage === 'success') {
        const saved = await f.command.save(input(1, 1));
        expect(saved.generation).toBe(2);
        for (const id of [unsent.operation.operationId, queued.operationId]) {
          expect(f.operations.read(id)).toMatchObject({ status: 'CANCELLED', terminalReason: 'PROFILE_CHANGED' });
          expect(
            f.db.get(
              `SELECT claim_token,claimed_at_ms,lease_until_ms,reserved_search_requests,reserved_search_credits
            FROM se_external_search_operations WHERE operation_id=?`,
              id,
            ),
          ).toEqual({
            claim_token: null,
            claimed_at_ms: null,
            lease_until_ms: null,
            reserved_search_requests: 0,
            reserved_search_credits: 0,
          });
        }
        expect(
          f.db.get(
            `SELECT state,intent_at_ms,sent_at_ms,accepted_input_cut_json FROM se_external_search_attempts WHERE attempt_id=?`,
            unsent.attempt.attemptId,
          ),
        ).toEqual({ state: 'CANCELLED_BEFORE_SEND', intent_at_ms: null, sent_at_ms: null, accepted_input_cut_json: null });
        expect(
          f.db.get('SELECT total_day_reserved,total_month_reserved,total_day_consumed,total_month_consumed FROM se_external_search_budget_buckets'),
        ).toEqual({ total_day_reserved: 2, total_month_reserved: 2, total_day_consumed: 0, total_month_consumed: 0 });
        expect(f.db.get('SELECT reserved_credits,consumed_credits FROM se_external_search_pool_usage')).toEqual({ reserved_credits: 2, consumed_credits: 0 });
      } else {
        const error = await failure(f.command.save(input(1, 1)));
        if (stage === 'cancel') expect(error).toBe(primary);
        else expect(error).toMatchObject({ message: 'AP01_OLD_CLEANUP_FAILURE' });
        expect(snapshot()).toEqual(before);
        expect(f.owner.read()).toEqual(previous);
        expect(queueRows(f.db)).toEqual([]);
        expect(f.credentials.isPresent(service, previous.credentialSlots[0]!.credentialRef)).toBe(true);
      }
      expect(f.operations.read(sent.operation.operationId)).toEqual(sentOperation);
      expect(f.operations.listAttempts(sent.operation.operationId)).toEqual(sentAttempts);
    },
  );

  it.each(positions)('preserves creation cause while settling deletion and queue failures at create $position of $count', async ({ count, position }) => {
    const f = fixture();
    f.db.exec("CREATE TRIGGER ap01_reject_all_cleanup BEFORE INSERT ON uc_credential_cleanup_operations BEGIN SELECT RAISE(ABORT,'AP01_QUEUE_FAILURE'); END");
    const create = f.credentials.create.bind(f.credentials);
    const primary = new Error('synthetic create rejection after write');
    const refs: string[] = [];
    vi.spyOn(f.credentials, 'create').mockImplementation(async (serviceName, account, secret) => {
      await create(serviceName, account, secret);
      refs.push(account);
      if (refs.length === position) throw primary;
    });
    const remove = vi.spyOn(f.credentials, 'delete').mockRejectedValue(new Error('synthetic delete failure'));
    const error = await failure(f.command.save(input(count)));
    if (!(error instanceof ExternalSearchProfileSaveCleanupFailed)) throw error;
    expect(error.cause).toBe(primary);
    expect(error.errors).toHaveLength(1 + position * 2);
    expect(remove.mock.calls.map((call) => call[1])).toEqual(refs);
    expect(error.cleanup).toEqual(refs.map((credentialRef) => ({ credentialRef, cleanupRecord: 'NOT_RECORDED' })));
    expect(queueRows(f.db)).toEqual([]);
    expect(f.owner.read()).toBeNull();
  });

  it('preserves kept refs, supports shrinking and restore rebind, and never cleans a committed new ref', async () => {
    const f = fixture();
    const initial = await f.command.save(input(3));
    const remove = vi.spyOn(f.credentials, 'delete').mockRejectedValue(new Error('synthetic old-ref failure'));
    const mixed = input(2, 1);
    mixed.credentialSlots[0]!.credential = { action: 'keep' };
    const saved = await f.command.save(mixed);
    expect(saved.credentialSlots[0]!.credentialRef).toBe(initial.credentialSlots[0]!.credentialRef);
    expect(remove.mock.calls.map((call) => call[1])).toEqual(initial.credentialSlots.slice(1).map((slot) => slot.credentialRef));
    expect(queueRows(f.db)).toHaveLength(2);
    for (const slot of saved.credentialSlots) expect(f.credentials.isPresent(service, slot.credentialRef)).toBe(true);
    const create = vi.spyOn(f.credentials, 'create');
    f.db.run('UPDATE sl_schema_metadata SET restore_epoch=restore_epoch+1 WHERE metadata_id=1');
    const stale = input(2, 2);
    stale.credentialSlots[1]!.credential = { action: 'keep' };
    await expect(f.command.save(stale)).rejects.toThrow('EXTERNAL_SEARCH_CREDENTIAL_REBIND_REQUIRED');
    expect(create).not.toHaveBeenCalled();
    expect(f.command.read()).toMatchObject({ enabled: false });
    remove.mockRestore();
    const rebound = await f.command.save(input(1, 2));
    expect(rebound).toMatchObject({ generation: 3, restoreEpoch: 1 });
    expect(rebound.credentialSlots).toHaveLength(1);
    expect(f.credentials.isPresent(service, rebound.credentialSlots[0]!.credentialRef)).toBe(true);
  });

  it('timestamps profile and cancellation after credential creation, including work queued while it waited', async () => {
    const f = fixture();
    let clock = Date.UTC(2026, 8, 23, 3);
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const previous = await f.command.save(input(1));
    const create = f.credentials.create.bind(f.credentials);
    let operationId = '';
    vi.spyOn(f.credentials, 'create').mockImplementationOnce(async (serviceName, account, secret) => {
      await create(serviceName, account, secret);
      clock += 1000;
      operationId = createExternalSearchOperation(
        f.operations,
        {
          ...previous,
          confirmedCreditAllowance: {
            observedAtMs: clock,
            contractDigest: 'a'.repeat(64),
            pools: [{ quotaPoolRef: 'default', remainingCredits: 1000, resetAtMs: null }],
          },
        },
        41,
        { atMs: clock },
      ).operationId;
      await Promise.resolve();
      clock += 1000;
    });
    const saved = await f.command.save(input(1, 1));
    expect(saved.updatedAtMs).toBe(clock);
    expect(f.operations.read(operationId)).toMatchObject({ status: 'CANCELLED', updatedAtMs: clock });
    expect(f.db.get('SELECT created_at_ms FROM uc_credential_cleanup_operations')).toEqual({ created_at_ms: clock });
  });

  it.each(['set', 'keep', 'epoch'] as const)('settles an awaited create against concurrent %s without deleting the winning refs', async (mode) => {
    const f = fixture();
    await f.command.save(input(1));
    let markStarted!: () => void;
    let unblock!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const released = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const create = f.credentials.create.bind(f.credentials);
    let blockedRef = '';
    vi.spyOn(f.credentials, 'create').mockImplementationOnce(async (serviceName, account, secret) => {
      blockedRef = account;
      await create(serviceName, account, secret);
      markStarted();
      await released;
    });
    const losing = f.command.save(input(1, 1));
    void losing.catch(() => undefined);
    try {
      await started;
      if (mode === 'epoch') f.db.run('UPDATE sl_schema_metadata SET restore_epoch=restore_epoch+1 WHERE metadata_id=1');
      else {
        const winning = input(1, 1);
        if (mode === 'keep') winning.credentialSlots[0]!.credential = { action: 'keep' };
        await f.command.save(winning);
      }
    } finally {
      unblock();
    }
    await expect(losing).rejects.toThrow('EXTERNAL_SEARCH_PROFILE_STALE');
    expect(f.credentials.isPresent(service, blockedRef)).toBe(false);
    for (const slot of f.owner.read()!.credentialSlots) expect(f.credentials.isPresent(service, slot.credentialRef)).toBe(true);
    const staleKeep = input(1, 1);
    staleKeep.credentialSlots[0]!.credential = { action: 'keep' };
    if (mode !== 'epoch') await expect(f.command.save(staleKeep)).rejects.toThrow('EXTERNAL_SEARCH_PROFILE_STALE');
  });

  it('persists rollback responsibility across restart, deduplicates, recovers a lease and bounds worker retries', async () => {
    const f = fixture();
    rejectProfile(f.db);
    const remove = vi.spyOn(f.credentials, 'delete').mockRejectedValue(new Error('synthetic deletion failure'));
    const error = await failure(f.command.save(input(3)));
    if (!(error instanceof ExternalSearchProfileSaveCleanupFailed)) throw error;
    for (const item of error.cleanup)
      f.userControl.enqueueCredentialCleanup({ cleanupId: randomUUID(), service, account: item.credentialRef, ownerId: randomUUID(), createdAtMs: Date.now() });
    expect(queueRows(f.db)).toHaveLength(3);
    f.db.close();
    const reopened = openDatabase(f.path, 5000);
    try {
      const terminal = vi.fn();
      const cleanup = worker(new SqliteModelProfileRepository(reopened), f.credentials, terminal);
      const abandoned = cleanup.claimDue(Date.now(), 1)[0]!;
      expect(cleanup.recoverExpiredClaims(abandoned.leaseUntilMs + 1)).toBe(1);
      const claims = cleanup.claimDue(abandoned.leaseUntilMs + 1, 3);
      expect(claims).toHaveLength(3);
      const abort = new AbortController();
      const aborted = new Error('synthetic abort');
      abort.abort(aborted);
      const callsBefore = remove.mock.calls.length;
      await expect(cleanup.executeClaim(claims[0]!, abort.signal)).rejects.toBe(aborted);
      expect(remove).toHaveBeenCalledTimes(callsBefore);
      for (const claim of claims) {
        await expect(cleanup.executeClaim(claim, new AbortController().signal)).rejects.toThrow('synthetic deletion failure');
        cleanup.failClaim(claim, { errorCode: 'SYNTHETIC_DELETE_FAILED' });
      }
      const retry = cleanup.claimDue(Date.now() + 100, 3);
      expect(retry).toHaveLength(3);
      cleanup.failClaim(retry[0]!, { errorCode: 'SYNTHETIC_DELETE_FAILED' });
      remove.mockRestore();
      for (const claim of retry.slice(1)) await cleanup.executeClaim(claim, new AbortController().signal);
      expect(
        queueRows(reopened)
          .map((row) => row.status)
          .sort(),
      ).toEqual(['COMPLETED', 'COMPLETED', 'FAILED']);
      expect(terminal).toHaveBeenCalledTimes(1);
      expect(cleanup.claimDue(Date.now() + 1000, 3)).toEqual([]);
      for (const row of queueRows(reopened)) expect(f.credentials.isPresent(service, row.account)).toBe(row.status === 'FAILED');
    } finally {
      reopened.close();
    }
  });

  it('lets an in-flight worker finish after cancellation and an immediate old-ref delete race', async () => {
    const f = fixture();
    const initial = await f.command.save(input(1));
    const remove = f.credentials.delete.bind(f.credentials);
    const cleanup = worker(f.repository, f.credentials);
    const controller = new AbortController();
    let workerRunning = false;
    vi.spyOn(f.credentials, 'delete').mockImplementation(async (serviceName, account) => {
      if (workerRunning) {
        controller.abort();
        await remove(serviceName, account);
        return;
      }
      workerRunning = true;
      const claim = cleanup.claimDue(Date.now() + 1, 1)[0]!;
      await cleanup.executeClaim(claim, controller.signal);
      await remove(serviceName, account);
    });
    const saved = await f.command.save(input(1, 1));
    expect(saved.generation).toBe(2);
    expect(f.credentials.isPresent(service, initial.credentialSlots[0]!.credentialRef)).toBe(false);
    expect(f.credentials.isPresent(service, saved.credentialSlots[0]!.credentialRef)).toBe(true);
    expect(queueRows(f.db).map((row) => row.status)).toEqual(['COMPLETED']);
  });
});
