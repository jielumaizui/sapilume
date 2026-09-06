import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sealWindowsOwnerOnlyPath } from '@sapilume/agent-connector-bridge/safe-files';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { backupDatabaseFileOnWindows } from '../adapters/sqlite/database-backup-process.js';
import { WindowsDatabaseChildUnreapedError } from '../adapters/sqlite/database-child-process-supervisor.js';
import { WindowsSqliteDatabase } from '../adapters/sqlite/windows-sqlite-database.js';
import type { PortableArchiveOperationStore, PortableArchiveOperationView } from '../modules/data-lifecycle/portable-archive-operation-contract.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { PortableArchiveDeferredSnapshotCleanupOwner } from './portable-archive-deferred-snapshot-cleanup.js';
import { PortableArchiveOperationActivity } from './portable-archive-operation-activity.js';
import type { PortableArchiveRecovery } from './portable-archive-recovery.js';

const roots: string[] = [];
const pendingSettlements: Array<{ readonly resolve: () => void; readonly settlement: Promise<void> }> = [];
afterEach(async () => {
  for (const pending of pendingSettlements.splice(0).reverse()) {
    pending.resolve();
    await flushSettlement(pending.settlement);
  }
  runAllCleanups(
    'portable deferred snapshot fixture cleanup failed',
    roots
      .splice(0)
      .reverse()
      .map((root) => () => rmSync(root, { recursive: true, force: true })),
  );
});

function operation(operationId: string): PortableArchiveOperationView {
  return {
    operationId,
    userId: 'user-1',
    state: 'PREPARING_CUT',
    scratchLeafToken: operationId,
    snapshotIdentityScj1: null,
    cutDescriptorScj1: null,
    cutDescriptorSha256: null,
    targetBinding: null,
    stagingIdentityScj1: null,
    publishIntent: null,
    publishedFile: null,
    completedItems: 0,
    totalItems: 0,
    completedBytes: 0,
    totalBytes: 0,
    cleanupState: 'PENDING',
    failureReason: null,
    createdAtMs: 1,
    expiresAtMs: 100,
    updatedAtMs: 1,
    completedAtMs: null,
  };
}

function operationStore(operationId: string): {
  readonly store: Pick<PortableArchiveOperationStore, 'fail' | 'find' | 'markCleanupPending'>;
  readonly fail: ReturnType<typeof vi.fn>;
  readonly markCleanupPending: ReturnType<typeof vi.fn>;
} {
  let current = operation(operationId);
  const fail = vi.fn(() => {
    current = { ...current, state: 'FAILED', failureReason: 'PORTABLE_CUT_FAILED' };
    return true;
  });
  const markCleanupPending = vi.fn(() => {
    current = { ...current, cleanupState: 'CLEANUP_PENDING' };
    return true;
  });
  return {
    store: {
      find: () => current,
      fail,
      markCleanupPending,
    },
    fail,
    markCleanupPending,
  };
}

function deferred(): {
  readonly cleanup: { readonly error: Error; readonly settlement: Promise<void> };
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
} {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const settlement = new Promise<void>((settled, failed) => {
    resolve = settled;
    reject = failed;
  });
  pendingSettlements.push({ resolve, settlement });
  return { cleanup: { error: new Error('SQLITE_BACKUP_PROCESS_UNREAPED'), settlement }, resolve, reject };
}

async function flushSettlement(settlement: Promise<void>): Promise<void> {
  await settlement.catch(() => undefined);
  await Promise.resolve();
  await Promise.resolve();
}

describe('portable deferred snapshot cleanup owner', () => {
  it('registers the child fence in memory before either durable CAS', async () => {
    const operationId = '80e8b765-0697-4f84-a2c0-a22470120077';
    const activity = new PortableArchiveOperationActivity(() => new Error('conflict'));
    activity.activate(operationId, null);
    const state = operationStore(operationId);
    const events: string[] = [];
    let owner!: PortableArchiveDeferredSnapshotCleanupOwner;
    state.fail.mockImplementation(() => {
      events.push('fail');
      expect(() => owner.assertSettled()).toThrow('PORTABLE_ARCHIVE_BACKUP_CHILD_UNREAPED');
      return true;
    });
    state.markCleanupPending.mockImplementation(() => {
      events.push('receipt');
      return true;
    });
    const recovery = {
      releaseResources: vi.fn(() => {
        events.push('release');
        return true;
      }),
    } satisfies Pick<PortableArchiveRecovery, 'releaseResources'>;
    owner = new PortableArchiveDeferredSnapshotCleanupOwner({ operationStore: state.store, recovery, activity, nowMs: () => 11 });
    const pending = deferred();

    expect(owner.retain(operationId, pending.cleanup, 10)).toBeNull();
    expect(events).toEqual(['fail', 'receipt']);
    expect(activity.has(operationId)).toBe(true);
    await expect(activity.waitForActiveIdle()).resolves.toBeUndefined();

    pending.resolve();
    await flushSettlement(pending.cleanup.settlement);

    expect(events).toEqual(['fail', 'receipt', 'release']);
    expect(recovery.releaseResources).toHaveBeenCalledTimes(1);
    expect(activity.has(operationId)).toBe(false);
    expect(() => owner.assertSettled()).not.toThrow();
  });

  it('reports false and throwing durable CAS results without dropping the active owner', async () => {
    const operationId = 'f129b0bc-b7a3-4b66-9559-00ebda42efe0';
    const activity = new PortableArchiveOperationActivity(() => new Error('conflict'));
    activity.activate(operationId, null);
    const current = operation(operationId);
    const store = {
      find: vi.fn(() => current),
      fail: vi.fn(() => false),
      markCleanupPending: vi.fn(() => {
        throw new Error('DURABLE_RECEIPT_WRITE_FAILED');
      }),
    } satisfies Pick<PortableArchiveOperationStore, 'fail' | 'find' | 'markCleanupPending'>;
    const recovery = { releaseResources: vi.fn(() => false) } satisfies Pick<PortableArchiveRecovery, 'releaseResources'>;
    const owner = new PortableArchiveDeferredSnapshotCleanupOwner({ operationStore: store, recovery, activity, nowMs: () => 11 });
    const pending = deferred();

    const registrationFailure = owner.retain(operationId, pending.cleanup, 10);
    expect(registrationFailure).toBeInstanceOf(AggregateError);
    expect((registrationFailure as AggregateError).errors.map((error) => (error as Error).message)).toEqual([
      'PORTABLE_ARCHIVE_DEFERRED_FAIL_CAS_REJECTED',
      'PORTABLE_ARCHIVE_DEFERRED_RECEIPT_CAS_THREW',
    ]);
    expect(() => owner.assertSettled()).toThrow('PORTABLE_ARCHIVE_DEFERRED_CLEANUP_FAILED');

    pending.resolve();
    await flushSettlement(pending.cleanup.settlement);

    expect(recovery.releaseResources).toHaveBeenCalledTimes(1);
    expect(store.markCleanupPending).toHaveBeenCalledTimes(2);
    expect(activity.has(operationId)).toBe(true);
    expect(() => owner.assertSettled()).toThrow('PORTABLE_ARCHIVE_DEFERRED_CLEANUP_FAILED');
  });

  it('reports a throwing failure CAS and a rejected receipt CAS in deterministic order', async () => {
    const operationId = '96daa125-ab1f-4bbf-8cb0-b9b2b4b36791';
    const activity = new PortableArchiveOperationActivity(() => new Error('conflict'));
    activity.activate(operationId, null);
    const store = {
      find: vi.fn(() => operation(operationId)),
      fail: vi.fn(() => {
        throw new Error('FAILURE_STATE_WRITE_FAILED');
      }),
      markCleanupPending: vi.fn(() => false),
    } satisfies Pick<PortableArchiveOperationStore, 'fail' | 'find' | 'markCleanupPending'>;
    const owner = new PortableArchiveDeferredSnapshotCleanupOwner({
      operationStore: store,
      recovery: { releaseResources: vi.fn(() => false) },
      activity,
      nowMs: () => 11,
    });

    const pending = deferred();
    try {
      const registrationFailure = owner.retain(operationId, pending.cleanup, 10);

      expect(registrationFailure).toBeInstanceOf(AggregateError);
      expect((registrationFailure as AggregateError).errors.map((error) => (error as Error).message)).toEqual([
        'PORTABLE_ARCHIVE_DEFERRED_FAIL_CAS_THREW',
        'PORTABLE_ARCHIVE_DEFERRED_RECEIPT_CAS_REJECTED',
      ]);
      expect(() => owner.assertSettled()).toThrow('PORTABLE_ARCHIVE_DEFERRED_CLEANUP_FAILED');
    } finally {
      pending.resolve();
      await flushSettlement(pending.cleanup.settlement);
    }
  });

  it('consumes a rejected settlement and exposes one bounded failure instead of an unhandled rejection', async () => {
    const operationId = 'e35c1467-ae74-4499-b401-370164c84468';
    const activity = new PortableArchiveOperationActivity(() => new Error('conflict'));
    activity.activate(operationId, null);
    const state = operationStore(operationId);
    const recovery = { releaseResources: vi.fn(() => true) } satisfies Pick<PortableArchiveRecovery, 'releaseResources'>;
    const owner = new PortableArchiveDeferredSnapshotCleanupOwner({ operationStore: state.store, recovery, activity, nowMs: () => 11 });
    const pending = deferred();
    expect(owner.retain(operationId, pending.cleanup, 10)).toBeNull();

    pending.reject(new Error('CHILD_SETTLEMENT_CHANNEL_FAILED'));
    await flushSettlement(pending.cleanup.settlement);

    expect(recovery.releaseResources).not.toHaveBeenCalled();
    expect(activity.has(operationId)).toBe(true);
    expect(() => owner.assertSettled()).toThrow('PORTABLE_ARCHIVE_DEFERRED_CLEANUP_FAILED');
  });

  it('hands a failed physical release to the already durable cleanup receipt exactly once', async () => {
    const operationId = '53412dc4-c7d9-422c-9f61-eeb1476d4b82';
    const activity = new PortableArchiveOperationActivity(() => new Error('conflict'));
    activity.activate(operationId, null);
    const state = operationStore(operationId);
    const recovery = { releaseResources: vi.fn(() => false) } satisfies Pick<PortableArchiveRecovery, 'releaseResources'>;
    const owner = new PortableArchiveDeferredSnapshotCleanupOwner({ operationStore: state.store, recovery, activity, nowMs: () => 11 });
    const pending = deferred();
    expect(owner.retain(operationId, pending.cleanup, 10)).toBeNull();

    pending.resolve();
    await flushSettlement(pending.cleanup.settlement);

    expect(recovery.releaseResources).toHaveBeenCalledTimes(1);
    expect(state.markCleanupPending).toHaveBeenCalledTimes(1);
    expect(activity.has(operationId)).toBe(false);
    expect(() => owner.assertSettled()).not.toThrow();
  });

  it('releases the in-memory child fence after settlement when the durable retry receipt survives a lookup failure', async () => {
    const operationId = 'c9d9fcdb-d15d-413c-9f83-6944fbcae324';
    const activity = new PortableArchiveOperationActivity(() => new Error('conflict'));
    activity.activate(operationId, null);
    const store = {
      find: vi.fn(() => {
        throw new Error('DATABASE_LOOKUP_FAILED');
      }),
      fail: vi.fn(() => true),
      markCleanupPending: vi.fn(() => true),
    } satisfies Pick<PortableArchiveOperationStore, 'fail' | 'find' | 'markCleanupPending'>;
    const recovery = { releaseResources: vi.fn(() => false) } satisfies Pick<PortableArchiveRecovery, 'releaseResources'>;
    const owner = new PortableArchiveDeferredSnapshotCleanupOwner({ operationStore: store, recovery, activity, nowMs: () => 11 });
    const pending = deferred();
    expect(owner.retain(operationId, pending.cleanup, 10)).toBeNull();

    pending.resolve();
    await flushSettlement(pending.cleanup.settlement);

    expect(recovery.releaseResources).not.toHaveBeenCalled();
    expect(activity.has(operationId)).toBe(false);
    expect(() => owner.assertSettled()).not.toThrow();
  });

  it.runIf(process.platform === 'win32')('waits for the real Windows database cleanup fence before portable release and close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-portable-deferred-windows-db-'));
    roots.push(root);
    sealWindowsOwnerOnlyPath(root, true);
    const destinationPath = join(root, 'snapshot.db');
    let resolveSettlement!: () => void;
    const settlement = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });
    const backupFile: typeof backupDatabaseFileOnWindows = vi.fn(async (input) => {
      for (const suffix of ['', '-wal', '-shm', '-journal']) writeFileSync(`${input.destinationPath}${suffix}`, suffix || 'database');
      throw new WindowsDatabaseChildUnreapedError('BACKUP', settlement, new Error('SQLITE_BACKUP_PROCESS_TIMEOUT'));
    });
    let driver: Database.Database | undefined;
    let database: WindowsSqliteDatabase | undefined;
    let primaryFailure: unknown;
    let primaryFailed = false;
    try {
      driver = new Database(join(root, 'source.db'));
      driver.pragma('busy_timeout = 1000');
      driver.exec(`CREATE TABLE payload (bytes BLOB NOT NULL); INSERT INTO payload VALUES (zeroblob(${17 * 1024 * 1024}))`);
      database = new WindowsSqliteDatabase(driver, { backupFile });
      let unreaped!: WindowsDatabaseChildUnreapedError;
      try {
        await database.backup(destinationPath);
      } catch (error) {
        unreaped = error as WindowsDatabaseChildUnreapedError;
      }
      expect(unreaped).toBeInstanceOf(WindowsDatabaseChildUnreapedError);
      expect(() => database!.close()).toThrow('SQLITE_BACKUP_CHILD_UNREAPED');
      expect(driver.open).toBe(true);

      const operationId = '471536a7-bcc9-4237-be95-9cfa5a3d5e26';
      const activity = new PortableArchiveOperationActivity(() => new Error('conflict'));
      activity.activate(operationId, null);
      const state = operationStore(operationId);
      const recovery = {
        releaseResources: vi.fn(() => {
          for (const suffix of ['', '-wal', '-shm', '-journal']) expect(existsSync(`${destinationPath}${suffix}`)).toBe(false);
          expect(() => database!.close()).not.toThrow();
          return true;
        }),
      } satisfies Pick<PortableArchiveRecovery, 'releaseResources'>;
      const owner = new PortableArchiveDeferredSnapshotCleanupOwner({ operationStore: state.store, recovery, activity, nowMs: () => 11 });
      expect(owner.retain(operationId, { error: unreaped, settlement: unreaped.settlement }, 10)).toBeNull();

      resolveSettlement();
      await flushSettlement(settlement);

      expect(backupFile).toHaveBeenCalledTimes(1);
      expect(recovery.releaseResources).toHaveBeenCalledTimes(1);
      expect(driver.open).toBe(false);
      expect(activity.has(operationId)).toBe(false);
      expect(() => owner.assertSettled()).not.toThrow();
    } catch (error) {
      primaryFailed = true;
      primaryFailure = error;
    }
    const cleanupFailures: unknown[] = [];
    resolveSettlement();
    try {
      await flushSettlement(settlement);
    } catch (error) {
      cleanupFailures.push(error);
    }
    try {
      if (driver?.open) database?.close();
    } catch (error) {
      cleanupFailures.push(error);
    }
    if (primaryFailed) {
      if (cleanupFailures.length > 0) throw new AggregateError([primaryFailure, ...cleanupFailures], 'deferred snapshot body and cleanup failed');
      throw primaryFailure;
    }
    if (cleanupFailures.length > 0) throw new AggregateError(cleanupFailures, 'deferred snapshot cleanup failed');
  });
});
