import type { BackupRestoreRoutes } from '../adapters/loopback-http/server.js';
import { restorableDatabaseLogicalIssue } from '../adapters/sqlite/backup-restore-support.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { type DatabaseChildRetirement, pendingDatabaseChildren } from '../adapters/sqlite/database-integrity.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { openWindowsDatabase, requireWindowsSqliteCheckpointPort } from '../adapters/sqlite/windows-sqlite-database.js';
import { recordActivityWithAttention } from '../support/activity-log-support.js';
import { supportErrorCode } from '../support/error-code.js';
import type { ApplicationAdmissionGate, ApplicationExclusiveAdmission } from '../support/request-quiescence.js';
import { BackupProgressTracker } from './backup-progress.js';
import {
  assertCurrentRestoreFence,
  type BackupCreateDeps,
  BackupOperationInProgress,
  type BackupRestorePreview,
  createBackup,
  RestoreSwitchFailed,
  reconcileStagedRestore,
  sealStagedDatabase,
  stageRestoredDatabase,
} from './backup-restore.js';
import { type CoreStack, CoreStackStartupFailure } from './core-stack-contract.js';
import type { CoreStackLifecycle } from './core-stack-lifecycle.js';
import {
  type AdoptedDatabaseCommit,
  BackupFileRetirementFailed,
  databaseFileRollbackBlocked,
  RestoreCommittedCompletionFailed,
} from './database-switch-contract.js';
import {
  retireUnattachedWindowsDatabase,
  retireWindowsCoreStackDatabase,
  type WindowsDatabaseReplacementDisposition,
  type WindowsDatabaseRetirementReceipt,
  windowsDatabaseReplacementDisposition,
} from './windows-core-stack-lifecycle.js';
import { adoptStagedDatabaseOnWindows } from './windows-database-switch.js';

interface LiveCoreStack {
  stack: CoreStack;
}

/** Exact Windows restore-switch operations; composition injects one owner, tests inject failures at the same seam. */
export interface WindowsOnlineRestoreSwitchPort {
  readonly stage: typeof stageRestoredDatabase;
  readonly reconcile: typeof reconcileStagedRestore;
  readonly logicalIssue: typeof restorableDatabaseLogicalIssue;
  readonly assertCurrentFence: typeof assertCurrentRestoreFence;
  readonly seal: typeof sealStagedDatabase;
  readonly retireStackDatabase: (
    stack: CoreStackLifecycle,
    database: SqliteDatabase,
    previous?: WindowsDatabaseRetirementReceipt,
  ) => Promise<WindowsDatabaseRetirementReceipt>;
  readonly adopt: typeof adoptStagedDatabaseOnWindows;
  readonly open: (filePath: string, busyTimeoutMs: number) => SqliteDatabase;
  readonly migrate: typeof runMigrations;
}

export const windowsOnlineRestoreSwitchPort: WindowsOnlineRestoreSwitchPort = {
  stage: stageRestoredDatabase,
  reconcile: reconcileStagedRestore,
  logicalIssue: restorableDatabaseLogicalIssue,
  assertCurrentFence: assertCurrentRestoreFence,
  seal: sealStagedDatabase,
  retireStackDatabase: (stack, database, previous) => retireWindowsCoreStackDatabase(stack, requireWindowsSqliteCheckpointPort(database), previous),
  adopt: adoptStagedDatabaseOnWindows,
  open: openWindowsDatabase,
  migrate: runMigrations,
};

class DatabaseCandidateRetirementUnsafe extends AggregateError {
  readonly code = 'RESTORE_CANDIDATE_RETIREMENT_UNSAFE';

  constructor(
    readonly candidate: CoreStack | null,
    readonly database: SqliteDatabase,
    failures: readonly unknown[],
    readonly databaseFileRollbackSafe = false,
    readonly retirement: WindowsDatabaseRetirementReceipt | undefined = undefined,
  ) {
    super(failures, 'restored candidate did not reach a file-rollback-safe state');
    this.name = 'DatabaseCandidateRetirementUnsafe';
  }
}

function unsafeCandidateRetirement(error: unknown): DatabaseCandidateRetirementUnsafe | null {
  const pending = [error];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const candidate = pending.pop();
    if (candidate === null || typeof candidate !== 'object' || visited.has(candidate)) continue;
    visited.add(candidate);
    if (candidate instanceof DatabaseCandidateRetirementUnsafe) return candidate;
    const nested = (candidate as { readonly errors?: unknown }).errors;
    if (Array.isArray(nested)) pending.push(...nested);
  }
  return null;
}

async function retireDatabaseCandidate(
  restoreSwitch: WindowsOnlineRestoreSwitchPort,
  stack: CoreStack | null,
  database: SqliteDatabase,
): Promise<readonly unknown[]> {
  if (stack !== null) {
    const retirement = await restoreSwitch.retireStackDatabase(stack, database);
    if (!retirement.serializationSafe) {
      throw new DatabaseCandidateRetirementUnsafe(
        stack,
        database,
        retirement.failures,
        retirement.databaseClosed && retirement.ownerGraphClosed && retirement.closedWriteAheadLog !== null,
        retirement,
      );
    }
    return retirement.failures;
  }

  const checkpoint = requireWindowsSqliteCheckpointPort(database);
  let retirement: WindowsDatabaseRetirementReceipt | undefined;
  for (let attempt = 0; attempt < 2 && retirement?.serializationSafe !== true; attempt += 1) {
    retirement = await retireUnattachedWindowsDatabase(checkpoint, retirement);
  }
  if (retirement?.serializationSafe !== true) {
    throw new DatabaseCandidateRetirementUnsafe(
      stack,
      database,
      retirement?.failures ?? [new Error('RESTORE_CANDIDATE_RETIREMENT_INCOMPLETE')],
      retirement?.databaseClosed === true && retirement.closedWriteAheadLog !== null,
      retirement,
    );
  }
  return retirement.failures;
}

async function closeCandidateAndRethrow(
  restoreSwitch: WindowsOnlineRestoreSwitchPort,
  primary: unknown,
  stack: CoreStack | null,
  database: SqliteDatabase,
  message: string,
): Promise<never> {
  let cleanupFailures: readonly unknown[];
  try {
    cleanupFailures = await retireDatabaseCandidate(restoreSwitch, primary instanceof CoreStackStartupFailure ? primary.coreStack : stack, database);
  } catch (error) {
    throw new AggregateError([primary, error], message);
  }
  if (cleanupFailures.length === 0) throw primary;
  throw new AggregateError([primary, ...cleanupFailures], message);
}

/**
 * Owns only the online backup/restore composition lifecycle. Canonical data,
 * reconciliation and stack construction remain with their existing owners.
 */
export function createWindowsOnlineBackupRestore(input: {
  readonly backupDeps: BackupCreateDeps;
  readonly statusAdmission: Pick<ApplicationAdmissionGate, 'openBackupStatusWindow' | 'closeBackupStatusWindow'>;
  readonly live: LiveCoreStack;
  readonly buildStack: (database: CoreStack['db']) => CoreStack;
  readonly prepareLiveStackPublication: (stack: CoreStack) => () => void;
  readonly migrationsDir: string;
  readonly installationId: string;
  readonly activeControlCenterPort: () => number;
  readonly durableWorkPollIntervalMs: number;
  readonly restoreSwitch: WindowsOnlineRestoreSwitchPort;
  readonly retainRetirementTarget: (stack: CoreStack, receipt?: WindowsDatabaseRetirementReceipt) => void;
  readonly retainUnattachedDatabase: (database: SqliteDatabase, receipt?: WindowsDatabaseRetirementReceipt) => void;
  readonly retainDatabaseChild: (reader: DatabaseChildRetirement) => void;
  readonly retainRetiredDatabaseArtifact: (path: string) => void;
  readonly scheduleFailClosedShutdown: () => void;
}): BackupRestoreRoutes {
  let operationInFlight = false;
  const progress = new BackupProgressTracker();
  const failClosed = (stack: CoreStack): void => {
    input.retainRetirementTarget(stack);
    input.scheduleFailClosedShutdown();
  };
  const resumeOrFailClosed = (stack: CoreStack, primary: unknown): never => {
    try {
      stack.startBackgroundWork(input.durableWorkPollIntervalMs);
    } catch (resumeError) {
      failClosed(stack);
      throw new AggregateError([primary, resumeError], 'restore failed and owner work could not resume');
    }
    throw primary;
  };

  const restorePrepared = async (
    restoreInput: { path: string; signal?: AbortSignal | undefined },
    runExclusive: <T>(operation: (admission: ApplicationExclusiveAdmission) => Promise<T>) => Promise<T>,
  ): Promise<{ restored: true; backup: BackupRestorePreview; cleanupPending: boolean }> =>
    runExclusive(async (admission) => {
      input.statusAdmission.openBackupStatusWindow(admission);
      const stoppedStack = input.live.stack;
      try {
        await stoppedStack.stopBackgroundWork();
      } catch (error) {
        return resumeOrFailClosed(stoppedStack, error);
      }
      let staged: Awaited<ReturnType<typeof stageRestoredDatabase>>;
      try {
        staged = await input.restoreSwitch.stage(input.backupDeps, restoreInput.path, (next) => progress.update(next), restoreInput.signal);
      } catch (error) {
        const readers = pendingDatabaseChildren(error);
        for (const reader of readers) input.retainDatabaseChild(reader);
        if (error instanceof BackupFileRetirementFailed) {
          input.retainUnattachedDatabase(error.database);
          input.scheduleFailClosedShutdown();
          throw new RestoreSwitchFailed(error);
        }
        if (readers.length > 0) {
          input.scheduleFailClosedShutdown();
          throw new RestoreSwitchFailed(error);
        }
        return resumeOrFailClosed(stoppedStack, error);
      }

      const previousDb = stoppedStack.db;
      let outcome: 'merged' | 'default-deny';
      let oldStackRetirementReceipt: WindowsDatabaseRetirementReceipt | null = null;
      let oldDatabaseDisposition: WindowsDatabaseReplacementDisposition | null = null;
      const adopted: { stack: CoreStack | null; publish: (() => void) | null } = { stack: null, publish: null };
      let adoption: AdoptedDatabaseCommit | null = null;
      const scheduleRestoreShutdown = (): void => {
        // A closed old database needs its real closed-WAL receipt when it is
        // still the published stack. Never reconstruct that proof from isOpen.
        if (oldStackRetirementReceipt !== null) input.retainRetirementTarget(stoppedStack, oldStackRetirementReceipt);
        input.scheduleFailClosedShutdown();
      };
      try {
        const reconciliation = input.restoreSwitch.reconcile({
          staged,
          currentDb: previousDb,
          installationId: input.installationId,
          controlCenterPort: input.activeControlCenterPort(),
        });
        outcome = reconciliation.outcome;
        const stagedIssue = input.restoreSwitch.logicalIssue(staged.stagingDb, input.installationId);
        if (stagedIssue !== null) throw new Error(`RESTORED_DATABASE_STATE_CORRUPT: ${stagedIssue}`);
        if (reconciliation.snapshot !== null) {
          input.restoreSwitch.assertCurrentFence(previousDb, reconciliation.snapshot);
        }
        await input.restoreSwitch.seal(staged, restoreInput.signal);
        await stoppedStack.portableArchive.prepareForDatabaseReplacement(Date.now());
        await input.statusAdmission.closeBackupStatusWindow(admission);
        oldStackRetirementReceipt = await input.restoreSwitch.retireStackDatabase(stoppedStack, previousDb);
        oldDatabaseDisposition = windowsDatabaseReplacementDisposition(oldStackRetirementReceipt);
        if (oldDatabaseDisposition === 'FAIL_CLOSED') {
          scheduleRestoreShutdown();
          throw new AggregateError(oldStackRetirementReceipt.failures, `restore live stack retirement stopped at ${oldStackRetirementReceipt.phase}`);
        }
        if (oldDatabaseDisposition === 'REOPEN_UNCHANGED_DATABASE') {
          throw new AggregateError(oldStackRetirementReceipt.failures, 'restore final WAL checkpoint blocked the switch');
        }
        progress.update({ phase: 'PUBLISH', processedBytes: 0, totalBytes: null });
        adoption = await input.restoreSwitch.adopt(input.backupDeps.dbPath, staged.stagingPath, async (adoptedPath) => {
          const opened = input.restoreSwitch.open(adoptedPath, input.backupDeps.sqliteBusyTimeoutMs);
          let candidate: CoreStack | null = null;
          try {
            input.restoreSwitch.migrate(opened, input.migrationsDir);
            const nextStack = input.buildStack(opened);
            candidate = nextStack;
            nextStack.agentGateway.beginCoreEpoch();
            await nextStack.agentGateway.syncCatalog({
              initialDeploymentSync: false,
              onCommit: (agentTypes) => {
                for (const agentType of agentTypes) {
                  nextStack.needsAttention.resolveFor('AGENT_REPROBE_FAILED', agentType);
                }
              },
            });
            await nextStack.durableWorkRunner.runDueNow({ inheritedExclusive: admission });
            const issue = input.restoreSwitch.logicalIssue(opened, input.installationId);
            if (issue !== null) throw new Error(`RESTORED_DATABASE_STATE_CORRUPT: ${issue}`);
            nextStack.activityLog.record(
              'BACKUP_RESTORED',
              'backup',
              restoreInput.path,
              outcome === 'merged'
                ? `restored backup from ${new Date(staged.preview.createdAtMs).toISOString()}`
                : `restored backup from ${new Date(staged.preview.createdAtMs).toISOString()} with default-deny permissions (current database unreadable)`,
            );
            const publish = input.prepareLiveStackPublication(nextStack);
            adopted.stack = nextStack;
            adopted.publish = publish;
            return { rollback: () => retireDatabaseCandidate(input.restoreSwitch, nextStack, opened) };
          } catch (error) {
            await closeCandidateAndRethrow(input.restoreSwitch, error, candidate, opened, 'restored candidate validation and cleanup both failed');
          }
        });
        if (adopted.stack === null || adopted.publish === null) throw new Error('adopt callback did not produce a prepared stack publication');
      } catch (error) {
        for (const reader of pendingDatabaseChildren(error)) input.retainDatabaseChild(reader);
        if (adoption !== null) {
          if (adopted.stack !== null) input.retainRetirementTarget(adopted.stack);
          scheduleRestoreShutdown();
          throw new RestoreCommittedCompletionFailed(error);
        }
        const cleanupFailures: unknown[] = [];
        if (staged.stagingDb.isOpen) {
          try {
            staged.stagingDb.close();
          } catch (closeError) {
            cleanupFailures.push(closeError);
          }
        }
        if (!staged.stagingDb.isOpen && !databaseFileRollbackBlocked(error)) {
          try {
            input.backupDeps.physicalFiles.cleanupDatabaseFileSet(staged.stagingPath);
          } catch (cleanupError) {
            cleanupFailures.push(cleanupError);
          }
        }
        const restoreError =
          cleanupFailures.length === 0 ? error : new AggregateError([error, ...cleanupFailures], 'restore failed and staging cleanup was incomplete');
        if (staged.stagingDb.isOpen) {
          input.retainUnattachedDatabase(staged.stagingDb);
          scheduleRestoreShutdown();
          throw new RestoreSwitchFailed(restoreError);
        }
        const unsafeCandidate = unsafeCandidateRetirement(error);
        if (unsafeCandidate !== null) {
          if (unsafeCandidate.candidate !== null) input.retainRetirementTarget(unsafeCandidate.candidate, unsafeCandidate.retirement);
          else input.retainUnattachedDatabase(unsafeCandidate.database, unsafeCandidate.retirement);
          scheduleRestoreShutdown();
          throw new RestoreSwitchFailed(restoreError);
        }
        if (databaseFileRollbackBlocked(error)) {
          scheduleRestoreShutdown();
          throw new RestoreSwitchFailed(restoreError);
        }
        if (oldStackRetirementReceipt === null) return resumeOrFailClosed(stoppedStack, restoreError);
        if (oldDatabaseDisposition !== 'PUBLISH_CANDIDATE' && oldDatabaseDisposition !== 'REOPEN_UNCHANGED_DATABASE') {
          throw new RestoreSwitchFailed(restoreError);
        }
        if (previousDb.isOpen) {
          scheduleRestoreShutdown();
          throw new RestoreSwitchFailed(
            new AggregateError([restoreError, new Error('RESTORE_RETIRED_DATABASE_STILL_OPEN')], 'restore failed and the live database remained open'),
          );
        }
        let supportReportingFailure: AggregateError | null = null;
        let recoveredStack: CoreStack | null = null;
        let publishRecoveredStack: (() => void) | null = null;
        try {
          const fallback = input.restoreSwitch.open(input.backupDeps.dbPath, input.backupDeps.sqliteBusyTimeoutMs);
          let fallbackStack: CoreStack | null = null;
          try {
            input.restoreSwitch.migrate(fallback, input.migrationsDir);
            const recovered = input.buildStack(fallback);
            recoveredStack = recovered;
            fallbackStack = recovered;
            recovered.agentGateway.beginCoreEpoch();
            await recovered.agentGateway.syncCatalog({ initialDeploymentSync: false });
            await recovered.durableWorkRunner.runDueNow({ inheritedExclusive: admission });
            supportReportingFailure = recordActivityWithAttention(
              {
                transaction: <T>(operation: () => T): T => recovered.db.transaction(operation),
                activityLog: recovered.activityLog,
                needsAttention: recovered.needsAttention,
              },
              'BACKUP_RESTORE_FAILED',
              'backup',
              restoreInput.path,
              `restore switch failed; the previous database is serving again (${restoreError instanceof Error ? restoreError.message : String(restoreError)})`,
            ).reportingFailure;
            publishRecoveredStack = input.prepareLiveStackPublication(recovered);
          } catch (rollbackBootError) {
            await closeCandidateAndRethrow(input.restoreSwitch, rollbackBootError, fallbackStack, fallback, 'rollback database boot and cleanup both failed');
          }
        } catch (rollbackError) {
          const unsafeFallback = unsafeCandidateRetirement(rollbackError);
          if (unsafeFallback?.candidate !== null && unsafeFallback?.candidate !== undefined) {
            input.retainRetirementTarget(unsafeFallback.candidate, unsafeFallback.retirement);
          } else if (unsafeFallback !== null) {
            input.retainUnattachedDatabase(unsafeFallback.database, unsafeFallback.retirement);
          }
          scheduleRestoreShutdown();
          throw new RestoreSwitchFailed(new AggregateError([restoreError, rollbackError], 'restore switch failed and the rollback could not boot either'));
        }
        if (recoveredStack === null || publishRecoveredStack === null)
          throw new RestoreSwitchFailed(new Error('restore rollback publication was not prepared'));
        publishRecoveredStack();
        try {
          recoveredStack.startBackgroundWork(input.durableWorkPollIntervalMs);
        } catch (resumeError) {
          input.retainRetirementTarget(recoveredStack);
          scheduleRestoreShutdown();
          throw new RestoreSwitchFailed(new AggregateError([restoreError, resumeError], 'restore rollback published but owner work could not start'));
        }
        throw new RestoreSwitchFailed(
          supportReportingFailure === null
            ? restoreError
            : new AggregateError([restoreError, supportReportingFailure], 'restore switch and support diagnostics both failed'),
        );
      }

      const next = adopted.stack;
      const publish = adopted.publish;
      const committedCleanup = adoption.cleanupPending;
      try {
        if (committedCleanup !== null) input.retainRetiredDatabaseArtifact(committedCleanup.path);
        progress.update({ phase: 'PUBLISH', processedBytes: 1, totalBytes: 1 });
        publish();
        next.startBackgroundWork(input.durableWorkPollIntervalMs);
      } catch (error) {
        input.retainRetirementTarget(next);
        scheduleRestoreShutdown();
        throw new RestoreCommittedCompletionFailed(error);
      }
      if (committedCleanup !== null) {
        try {
          next.db.transaction(() => {
            next.activityLog.record(
              'BACKUP_RESTORE_CLEANUP_PENDING',
              'backup',
              committedCleanup!.path,
              `previous database cleanup is pending (${supportErrorCode(committedCleanup!.error)})`,
            );
            next.needsAttention.open(
              'BACKGROUND_WORK_FAILED',
              'backup-restore-retired-cleanup',
              `committed restore retained recoverable cleanup (${supportErrorCode(committedCleanup!.error)})`,
            );
          });
        } catch (error) {
          process.stderr.write(`[sapilume] committed restore cleanup diagnostic failed (${supportErrorCode(error)})\n`);
        }
      }
      return { restored: true as const, backup: staged.preview, cleanupPending: committedCleanup !== null };
    });

  return {
    status: () => progress.status(),
    create: async (createInput) => {
      if (operationInFlight) throw new BackupOperationInProgress();
      operationInFlight = true;
      progress.begin('CREATE');
      try {
        const result = await createBackup(
          input.backupDeps,
          input.live.stack.db,
          createInput.destinationPath,
          (next) => progress.update(next),
          undefined,
          createInput.signal,
        );
        const activity = recordActivityWithAttention(
          {
            transaction: <T>(operation: () => T): T => input.live.stack.db.transaction(operation),
            activityLog: input.live.stack.activityLog,
            needsAttention: input.live.stack.needsAttention,
          },
          'BACKUP_CREATED',
          'backup',
          result.path,
          `${result.sizeBytes} bytes`,
        );
        return { ...result, supportWarning: activity.warning };
      } catch (error) {
        const readers = pendingDatabaseChildren(error);
        for (const reader of readers) input.retainDatabaseChild(reader);
        if (error instanceof BackupFileRetirementFailed) input.retainUnattachedDatabase(error.database);
        if (readers.length > 0 || error instanceof BackupFileRetirementFailed) input.scheduleFailClosedShutdown();
        throw error;
      } finally {
        operationInFlight = false;
        progress.end();
      }
    },
    restore: async (restoreInput, runExclusive) => {
      if (operationInFlight) throw new BackupOperationInProgress();
      operationInFlight = true;
      progress.begin('RESTORE');
      try {
        return await restorePrepared(restoreInput, runExclusive);
      } finally {
        operationInFlight = false;
        progress.end();
      }
    },
  };
}
