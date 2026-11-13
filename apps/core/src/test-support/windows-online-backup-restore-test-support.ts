import { type Mock, vi } from 'vitest';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { CoreStack } from '../composition/core-stack.js';
import type { WindowsDatabaseRetirementReceipt } from '../composition/windows-core-stack-lifecycle.js';
import { createWindowsOnlineBackupRestore, type WindowsOnlineRestoreSwitchPort } from '../composition/windows-online-backup-restore.js';

export const runRestoreExclusive = <T>(operation: (admission: { ownerId: string; scope: 'ALL' }) => Promise<T>): Promise<T> =>
  operation({ ownerId: 'restore', scope: 'ALL' });

export interface DatabaseFixture {
  readonly database: SqliteDatabase;
  readonly close: ReturnType<typeof vi.fn>;
  readonly transaction: ReturnType<typeof vi.fn>;
}

export interface StackFixture {
  readonly stack: CoreStack;
  readonly stop: ReturnType<typeof vi.fn>;
  readonly start: ReturnType<typeof vi.fn>;
  readonly prepare: ReturnType<typeof vi.fn>;
  readonly beginEpoch: ReturnType<typeof vi.fn>;
  readonly syncCatalog: ReturnType<typeof vi.fn>;
  readonly runDue: ReturnType<typeof vi.fn>;
  readonly record: ReturnType<typeof vi.fn>;
  readonly resolve: ReturnType<typeof vi.fn>;
  readonly openAttention: ReturnType<typeof vi.fn>;
}

type RestoreSwitchMocks = { [Key in keyof WindowsOnlineRestoreSwitchPort]: Mock<WindowsOnlineRestoreSwitchPort[Key]> };

interface WindowsRestoreHarness {
  readonly statusAdmission: { openBackupStatusWindow: ReturnType<typeof vi.fn>; closeBackupStatusWindow: ReturnType<typeof vi.fn<() => Promise<void>>> };
  readonly routes: ReturnType<typeof createWindowsOnlineBackupRestore>;
  readonly restoreSwitch: RestoreSwitchMocks;
  readonly old: StackFixture;
  readonly candidate: StackFixture;
  readonly fallback: StackFixture;
  readonly oldDatabase: DatabaseFixture;
  readonly candidateDatabase: DatabaseFixture;
  readonly fallbackDatabase: DatabaseFixture;
  readonly stagedDatabase: DatabaseFixture;
  readonly staged: never;
  readonly cleanupStaged: Mock;
  readonly buildStack: Mock<(database: SqliteDatabase) => CoreStack>;
  readonly prepareLiveStackPublication: Mock<(stack: CoreStack) => () => void>;
  readonly publishLiveStack: Mock;
  readonly invalidateTickets: Mock;
  readonly retainRetirementTarget: Mock;
  readonly retainUnattachedDatabase: Mock;
  readonly retainDatabaseChild: Mock;
  readonly retainRetiredDatabaseArtifact: Mock;
  readonly scheduleFailClosedShutdown: Mock;
}

function closedWriteAheadLog(checkpointOutcome: 'DRAINED' | 'QUIESCED') {
  return {
    kind: 'WINDOWS_SQLITE_CLOSED_WAL' as const,
    checkpointOutcome,
    databasePath: 'live.db',
    writeGeneration: 1n,
    checkpointedWriteGeneration: checkpointOutcome === 'DRAINED' ? 1n : 0n,
    physicalFiles: [{ path: 'live.db', device: 1n, inode: 1n, bytes: 1n }],
  };
}

function databaseFixture(): DatabaseFixture {
  const transaction = vi.fn(<T>(operation: () => T): T => operation());
  const database = {
    isOpen: true,
    close: vi.fn(function (this: { isOpen: boolean }) {
      this.isOpen = false;
    }),
    transaction,
  } as unknown as SqliteDatabase;
  return { database, close: database.close as ReturnType<typeof vi.fn>, transaction };
}

function stackFixture(database: SqliteDatabase): StackFixture {
  const stop = vi.fn(async () => undefined);
  const start = vi.fn();
  const prepare = vi.fn(async () => undefined);
  const beginEpoch = vi.fn();
  const syncCatalog = vi.fn(async () => undefined);
  const runDue = vi.fn(async () => undefined);
  const record = vi.fn();
  const resolve = vi.fn();
  const openAttention = vi.fn();
  return {
    stack: {
      db: database,
      stopBackgroundWork: stop,
      startBackgroundWork: start,
      portableArchive: { prepareForDatabaseReplacement: prepare },
      agentGateway: { beginCoreEpoch: beginEpoch, syncCatalog },
      durableWorkRunner: { runDueNow: runDue },
      activityLog: { record },
      needsAttention: { resolveFor: resolve, open: openAttention },
    } as unknown as CoreStack,
    stop,
    start,
    prepare,
    beginEpoch,
    syncCatalog,
    runDue,
    record,
    resolve,
    openAttention,
  };
}

export function completeRetirement(database: SqliteDatabase): WindowsDatabaseRetirementReceipt {
  if (database.isOpen) database.close();
  return {
    phase: 'COMPLETE',
    writersSettled: true,
    childProcessesSettled: true,
    ownerArtifactsClean: true,
    checkpointDrained: true,
    databaseCloseSafe: true,
    ownerGraphClosed: true,
    databaseClosed: true,
    closedWriteAheadLog: closedWriteAheadLog('DRAINED'),
    serializationSafe: true,
    failures: [],
  };
}

export function unsafeRetirement(failure: unknown): WindowsDatabaseRetirementReceipt {
  return {
    phase: 'CHILDREN_UNSETTLED',
    writersSettled: true,
    childProcessesSettled: false,
    ownerArtifactsClean: false,
    checkpointDrained: false,
    databaseCloseSafe: false,
    ownerGraphClosed: false,
    databaseClosed: false,
    closedWriteAheadLog: null,
    serializationSafe: false,
    failures: [failure],
  };
}

export function failedRetirement(phase: 'OWNER_CLEANUP_PENDING' | 'CHECKPOINT_DRAIN_FAILED', failure: unknown): WindowsDatabaseRetirementReceipt {
  return {
    phase,
    writersSettled: true,
    childProcessesSettled: true,
    ownerArtifactsClean: phase !== 'OWNER_CLEANUP_PENDING',
    checkpointDrained: phase !== 'CHECKPOINT_DRAIN_FAILED',
    databaseCloseSafe: phase === 'CHECKPOINT_DRAIN_FAILED',
    ownerGraphClosed: phase !== 'OWNER_CLEANUP_PENDING',
    databaseClosed: phase === 'CHECKPOINT_DRAIN_FAILED',
    closedWriteAheadLog: phase === 'CHECKPOINT_DRAIN_FAILED' ? closedWriteAheadLog('QUIESCED') : null,
    serializationSafe: phase === 'CHECKPOINT_DRAIN_FAILED',
    failures: [failure],
  };
}

export function createWindowsRestoreHarness(): WindowsRestoreHarness {
  const oldDatabase = databaseFixture();
  const candidateDatabase = databaseFixture();
  const fallbackDatabase = databaseFixture();
  const stagedDatabase = databaseFixture();
  const old = stackFixture(oldDatabase.database);
  const candidate = stackFixture(candidateDatabase.database);
  const fallback = stackFixture(fallbackDatabase.database);
  const staged = {
    stagingPath: 'staged.db',
    stagingDb: stagedDatabase.database,
    preview: { createdAtMs: 1_750_000_000_000 },
  } as never;
  const stage = vi.fn(async () => staged);
  const reconcile = vi.fn(() => ({ outcome: 'merged' as const, snapshot: null }));
  const logicalIssueImplementation: WindowsOnlineRestoreSwitchPort['logicalIssue'] = () => null;
  const logicalIssue = vi.fn(logicalIssueImplementation);
  const assertCurrentFence = vi.fn();
  const seal = vi.fn(async () => {
    if (stagedDatabase.database.isOpen) stagedDatabase.database.close();
  });
  const retireImplementation: WindowsOnlineRestoreSwitchPort['retireStackDatabase'] = async (_stack, database) => completeRetirement(database);
  const retireStackDatabase = vi.fn(retireImplementation);
  const adoptImplementation: WindowsOnlineRestoreSwitchPort['adopt'] = async (_dbPath, _stagingPath, validate) => {
    await validate('live.db');
    return { committed: true, cleanupPending: null };
  };
  const adopt = vi.fn(adoptImplementation);
  const open = vi.fn().mockReturnValueOnce(candidateDatabase.database).mockReturnValue(fallbackDatabase.database);
  const migrate = vi.fn();
  const cleanupStaged = vi.fn();
  const restoreSwitch = {
    stage,
    reconcile,
    logicalIssue,
    assertCurrentFence,
    seal,
    retireStackDatabase,
    adopt,
    open,
    migrate,
  } satisfies WindowsOnlineRestoreSwitchPort;
  const buildStack = vi.fn((database: SqliteDatabase) => (database === candidateDatabase.database ? candidate.stack : fallback.stack));
  const publishLiveStack = vi.fn();
  const invalidateTickets = vi.fn();
  const prepareLiveStackPublication = vi.fn((stack: CoreStack) => () => {
    publishLiveStack(stack);
    invalidateTickets();
  });
  const retainRetirementTarget = vi.fn();
  const retainUnattachedDatabase = vi.fn();
  const retainDatabaseChild = vi.fn();
  const retainRetiredDatabaseArtifact = vi.fn();
  const scheduleFailClosedShutdown = vi.fn();
  const statusAdmission = { openBackupStatusWindow: vi.fn(), closeBackupStatusWindow: vi.fn(async () => {}) };
  const routes = createWindowsOnlineBackupRestore({
    statusAdmission,
    backupDeps: {
      dbPath: 'live.db',
      sqliteBusyTimeoutMs: 5,
      physicalFiles: {
        fileSetPaths: (basePath: string) => [basePath, `${basePath}-wal`, `${basePath}-shm`, `${basePath}-journal`],
        cleanupDatabaseFileSet: cleanupStaged,
        sweepBackupScratchFiles: vi.fn(),
      },
    } as never,
    live: { stack: old.stack },
    buildStack,
    prepareLiveStackPublication,
    migrationsDir: 'migrations',
    installationId: 'installation',
    activeControlCenterPort: () => 8765,
    durableWorkPollIntervalMs: 321,
    restoreSwitch,
    retainRetirementTarget,
    retainUnattachedDatabase,
    retainDatabaseChild,
    retainRetiredDatabaseArtifact,
    scheduleFailClosedShutdown,
  });
  return {
    retainUnattachedDatabase,
    statusAdmission,
    retainDatabaseChild,
    routes,
    restoreSwitch,
    old,
    candidate,
    fallback,
    oldDatabase,
    candidateDatabase,
    fallbackDatabase,
    stagedDatabase,
    staged,
    cleanupStaged,
    buildStack,
    prepareLiveStackPublication,
    publishLiveStack,
    invalidateTickets,
    retainRetirementTarget,
    retainRetiredDatabaseArtifact,
    scheduleFailClosedShutdown,
  };
}
