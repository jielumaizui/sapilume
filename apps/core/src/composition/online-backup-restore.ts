import type { BackupRestoreRoutes } from '../adapters/loopback-http/server.js';
import { restorableDatabaseLogicalIssue } from '../adapters/sqlite/backup-restore-support.js';
import { openDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { recordActivityWithAttention } from '../support/activity-log-support.js';
import type { ApplicationExclusiveAdmission } from '../support/request-quiescence.js';
import { BackupProgressTracker } from './backup-progress.js';
import {
  adoptStagedDatabase,
  assertCurrentRestoreFence,
  type BackupCreateDeps,
  BackupOperationInProgress,
  type BackupRestorePreview,
  cleanupStagedRestore,
  createBackup,
  RestoreSwitchFailed,
  reconcileStagedRestore,
  sealStagedDatabase,
  stageRestoredDatabase,
} from './backup-restore.js';
import { type CoreStack, CoreStackStartupFailure } from './core-stack-contract.js';
import type { WebSessionBootstrap } from './web-session-bootstrap.js';

interface LiveCoreStack {
  stack: CoreStack;
}

/**
 * Owns only the online backup/restore composition lifecycle. Canonical data,
 * reconciliation and stack construction remain with their existing owners.
 */
export function createOnlineBackupRestore(input: {
  readonly backupDeps: BackupCreateDeps;
  readonly live: LiveCoreStack;
  readonly buildStack: (database: CoreStack['db']) => CoreStack;
  readonly rewireServerStack: (stack: CoreStack) => void;
  readonly sessionBootstrap: WebSessionBootstrap;
  readonly migrationsDir: string;
  readonly installationId: string;
  readonly activeControlCenterPort: () => number;
  readonly durableWorkPollIntervalMs: number;
  readonly scheduleFailClosedShutdown: () => void;
  readonly retainRetirementTarget: (database: CoreStack['db'], stack: CoreStack | null) => void;
}): BackupRestoreRoutes {
  let operationInFlight = false;
  const progress = new BackupProgressTracker();

  const resumeUnchangedStack = (error: unknown): never => {
    try {
      input.live.stack.startBackgroundWork(input.durableWorkPollIntervalMs);
    } catch (resumeError) {
      input.scheduleFailClosedShutdown();
      throw new AggregateError([error, resumeError], 'restore failed and owner work could not resume');
    }
    throw error;
  };

  const closeCandidateAndRethrow = async (error: unknown, database: CoreStack['db'], builtStack: CoreStack | null): Promise<never> => {
    const stack = error instanceof CoreStackStartupFailure ? error.coreStack : builtStack;
    try {
      await stack?.closeForDatabaseReplacement();
      if (database.isOpen) database.close();
    } catch (cleanupError) {
      input.retainRetirementTarget(database, stack);
      throw new AggregateError([error, cleanupError], 'restore candidate validation and retirement both failed');
    }
    throw error;
  };

  const restorePrepared = async (
    restoreInput: { path: string; signal?: AbortSignal | undefined },
    runExclusive: <T>(operation: (admission: ApplicationExclusiveAdmission) => Promise<T>) => Promise<T>,
  ): Promise<{ restored: true; backup: BackupRestorePreview }> =>
    runExclusive(async (admission) => {
      let staged: Awaited<ReturnType<typeof stageRestoredDatabase>>;
      try {
        await input.live.stack.stopBackgroundWork();
        staged = await stageRestoredDatabase(input.backupDeps, restoreInput.path, (next) => progress.update(next), restoreInput.signal);
      } catch (error) {
        return resumeUnchangedStack(error);
      }

      const previousDb = input.live.stack.db;
      let outcome: 'merged' | 'default-deny';
      let retirementStarted = false;
      let liveStackRetired = false;
      const adopted: { stack: CoreStack | null; database: CoreStack['db'] | null } = { stack: null, database: null };
      try {
        const reconciliation = reconcileStagedRestore({
          staged,
          currentDb: previousDb,
          installationId: input.installationId,
          controlCenterPort: input.activeControlCenterPort(),
          credentials: input.backupDeps.credentials,
        });
        outcome = reconciliation.outcome;
        const stagedIssue = restorableDatabaseLogicalIssue(staged.stagingDb, input.installationId);
        if (stagedIssue !== null) throw new Error(`RESTORED_DATABASE_STATE_CORRUPT: ${stagedIssue}`);
        if (reconciliation.snapshot !== null) {
          assertCurrentRestoreFence(previousDb, reconciliation.snapshot);
        }
        await sealStagedDatabase(staged, restoreInput.signal);
        await input.live.stack.portableArchive.prepareForDatabaseReplacement(Date.now());
        retirementStarted = true;
        await input.live.stack.closeForDatabaseReplacement();
        liveStackRetired = true;
        previousDb.checkpointWriteAheadLog();
        previousDb.close();
        progress.update({ phase: 'PUBLISH', processedBytes: 0, totalBytes: null });
        await adoptStagedDatabase(
          input.backupDeps.dbPath,
          staged.stagingPath,
          async (adoptedPath) => {
            const opened = openDatabase(adoptedPath, input.backupDeps.sqliteBusyTimeoutMs);
            adopted.database = opened;
            let candidate: CoreStack | null = null;
            try {
              runMigrations(opened, input.migrationsDir);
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
              const issue = restorableDatabaseLogicalIssue(opened, input.installationId);
              if (issue !== null) throw new Error(`RESTORED_DATABASE_STATE_CORRUPT: ${issue}`);
              nextStack.activityLog.record(
                'BACKUP_RESTORED',
                'backup',
                restoreInput.path,
                outcome === 'merged'
                  ? `restored backup from ${new Date(staged.preview.createdAtMs).toISOString()}`
                  : `restored backup from ${new Date(staged.preview.createdAtMs).toISOString()} with default-deny permissions (current database unreadable)`,
              );
              adopted.stack = nextStack;
            } catch (error) {
              await closeCandidateAndRethrow(error, opened, candidate);
            }
          },
          () => adopted.database === null || !adopted.database.isOpen,
        );
        if (adopted.stack === null) throw new Error('adopt callback did not produce a validated stack');
      } catch (error) {
        const cleanupFailures: unknown[] = [];
        if (staged.stagingDb.isOpen) {
          try {
            staged.stagingDb.close();
          } catch (closeError) {
            cleanupFailures.push(closeError);
          }
        }
        try {
          cleanupStagedRestore(staged.stagingPath);
        } catch (cleanupError) {
          cleanupFailures.push(cleanupError);
        }
        const restoreError =
          cleanupFailures.length === 0 ? error : new AggregateError([error, ...cleanupFailures], 'restore failed and staging cleanup was incomplete');
        if (adopted.database !== null && adopted.database.isOpen) {
          if (adopted.stack !== null) input.retainRetirementTarget(adopted.database, adopted.stack);
          input.scheduleFailClosedShutdown();
          throw new RestoreSwitchFailed(restoreError);
        }
        if (!retirementStarted) return resumeUnchangedStack(restoreError);
        if (!liveStackRetired) {
          input.scheduleFailClosedShutdown();
          throw new RestoreSwitchFailed(restoreError);
        }
        if (previousDb.isOpen) {
          try {
            previousDb.close();
          } catch (closeError) {
            input.scheduleFailClosedShutdown();
            throw new RestoreSwitchFailed(new AggregateError([restoreError, closeError], 'restore failed and the live database could not close'));
          }
        }
        let supportReportingFailure: AggregateError | null = null;
        try {
          const fallback = openDatabase(input.backupDeps.dbPath, input.backupDeps.sqliteBusyTimeoutMs);
          let fallbackStack: CoreStack | null = null;
          try {
            runMigrations(fallback, input.migrationsDir);
            const recoveredStack = input.buildStack(fallback);
            fallbackStack = recoveredStack;
            recoveredStack.agentGateway.beginCoreEpoch();
            await recoveredStack.agentGateway.syncCatalog({ initialDeploymentSync: false });
            await recoveredStack.durableWorkRunner.runDueNow({ inheritedExclusive: admission });
            supportReportingFailure = recordActivityWithAttention(
              {
                transaction: <T>(operation: () => T): T => recoveredStack.db.transaction(operation),
                activityLog: recoveredStack.activityLog,
                needsAttention: recoveredStack.needsAttention,
              },
              'BACKUP_RESTORE_FAILED',
              'backup',
              restoreInput.path,
              `restore switch failed; the previous database is serving again (${restoreError instanceof Error ? restoreError.message : String(restoreError)})`,
            ).reportingFailure;
            input.live.stack = recoveredStack;
            input.rewireServerStack(recoveredStack);
            recoveredStack.startBackgroundWork(input.durableWorkPollIntervalMs);
          } catch (rollbackBootError) {
            await closeCandidateAndRethrow(rollbackBootError, fallback, fallbackStack);
          }
        } catch (rollbackError) {
          input.scheduleFailClosedShutdown();
          throw new RestoreSwitchFailed(new AggregateError([restoreError, rollbackError], 'restore switch failed and the rollback could not boot either'));
        }
        throw new RestoreSwitchFailed(
          supportReportingFailure === null
            ? restoreError
            : new AggregateError([restoreError, supportReportingFailure], 'restore switch and support diagnostics both failed'),
        );
      }

      const next = adopted.stack;
      progress.update({ phase: 'PUBLISH', processedBytes: 1, totalBytes: 1 });
      input.live.stack = next;
      input.rewireServerStack(next);
      input.sessionBootstrap.invalidateTickets();
      next.startBackgroundWork(input.durableWorkPollIntervalMs);
      return { restored: true as const, backup: staged.preview };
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
