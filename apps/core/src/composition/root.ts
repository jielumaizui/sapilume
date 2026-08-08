import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  agentBindingCredentialAccount,
  bootstrapCredentialAccount,
} from '@sapilume/contracts/credential-account';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import {
  checkpointTruncate,
  restorableDatabaseIssue,
} from '../adapters/sqlite/backup-restore-support.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import {
  buildControlCenterServer,
  type BackupRestoreRoutes,
  type ControlCenterServerOptions,
} from '../adapters/loopback-http/server.js';
import { config } from '../config.js';
import type {
  CodexInstallationProbe,
  CodexPluginProbe,
} from '../gateway/local-agent-gateway/local-agent-gateway.js';
import { MacosProcessStartMarkerProbe } from '../platform/macos-process-identity.js';
import { MacosPlatformAdapter } from '../platform/macos-platform.js';
import type { PlatformAdapter } from '../platform/platform-adapter.js';
import { projectGapMarkers } from '../support/gap-projection.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { rotateCoreLogs } from './installer.js';
import {
  RestoreSwitchFailed,
  BackupOperationInProgress,
  adoptStagedDatabaseAsync,
  applyCurrentSafetyStateOrDefaultDeny,
  cleanupStagedRestore,
  createBackup,
  recoverInterruptedSwitch,
  sealStagedDatabase,
  stageRestoredDatabase,
  sweepBackupScratchFiles,
  type BackupCreateDeps,
  type BackupRestorePreview,
} from './backup-restore.js';
import {
  defaultControlCenterUiDir,
  defaultMigrationsDir,
} from './paths.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import {
  buildCoreStack,
  recordActivityWithAttention,
  type CoreStack,
} from './core-stack.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import { RequestQuiescenceGate } from '../support/request-quiescence.js';
import { SessionEndWatcher } from '../support/session-end-watcher.js';
import {
  CONTROL_CENTER_BOOTSTRAP_SERVICE,
  CONNECTOR_BOOTSTRAP_SERVICE,
} from './control-center-credential.js';
import {
  ControlCenterBrowserOpenFailed,
  openControlCenter,
} from './control-center-launcher.js';
import { WebSessionBootstrap } from './web-session-bootstrap.js';
import { RegisteredSecureCredentialStore } from './registered-credentials.js';
import {
  ensureOwnedBootstrapCredential,
  migrateBindingCredentialOwnership,
} from './credential-ownership.js';

const AUTO_OPEN_SETTING_KEY = 'control_center.auto_opened_at_ms';
const AGENT_CATALOG_SYNC_SETTING_KEY = 'agent_catalog.initial_sync_completed_at_ms';

export class ControlCenterPortConflict extends Error {
  readonly code = 'CONTROL_CENTER_PORT_CONFLICT';
  constructor(readonly ports: number[]) {
    super(`Control Center port unavailable: ${ports.join(', ')}`);
    this.name = 'ControlCenterPortConflict';
  }
}

export class ControlCenterPortInvalid extends Error {
  readonly code = 'CONTROL_CENTER_PORT_INVALID';
  constructor(port: number) {
    super(`Control Center port must be an integer in 1-65535, got: ${port}`);
    this.name = 'ControlCenterPortInvalid';
  }
}

export interface StartCoreOptions {
  dataDir?: string | undefined;
  port?: number | undefined;
  platform?: PlatformAdapter | undefined;
  autoOpen?: boolean | undefined;
  uiDir?: string | undefined;
  migrationsDir?: string | undefined;
  codexProbe?: CodexInstallationProbe | undefined;
  codexPluginProbe?: CodexPluginProbe | undefined;
}

export interface RunningCore {
  url: string;
  port: number;
  dataDir: string;
  close(): Promise<void>;
}

function supportErrorCode(error: unknown): string {
  const candidate = error instanceof Error ? error.name : 'UnknownError';
  return /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(candidate) ? candidate : 'UnknownError';
}

/**
 * Composition root: opens the only SQLite connection, runs migrations, wires
 * UserControl and the loopback HTTP adapter. Port resolution is stable:
 * an explicit port wins; otherwise the persisted installation port is used
 * and a conflict is an error, never a silent port switch.
 */
export async function startCore(options: StartCoreOptions = {}): Promise<RunningCore> {
  const platform = options.platform ?? new MacosPlatformAdapter();
  const requestedDataDir =
    options.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? platform.defaultDataDir();
  const instanceLock = acquireCoreInstanceLock(requestedDataDir);
  const dataDir = instanceLock.dataDir;
  const dbPath = join(dataDir, 'sapilume.db');
  const db = (() => {
    try {
      // Bound launchd-captured logs even under a KeepAlive crash loop. Only
      // the process that owns the data directory may rotate them.
      rotateCoreLogs(dataDir);
      // A crash inside a restore switch leaves only the pre-restore copy; put
      // it back instead of booting into a fresh empty database. Then sweep
      // crash-orphaned backup/restore scratch files.
      recoverInterruptedSwitch(dbPath);
      sweepBackupScratchFiles(dataDir);
      return openDatabase(dbPath, config.sqliteBusyTimeoutMs.value);
    } catch (error) {
      // Every operation after lock acquisition belongs to the same startup
      // transaction. Pre-open filesystem failures must not leak the lock.
      cleanupAndRethrow(error, 'core startup failed and its instance lock could not release', [
        () => instanceLock.release(),
      ]);
    }
  })();
  const runtimeFiles = new ControlCenterRuntimeFiles(dataDir);
  const registeredCredentials = new RegisteredSecureCredentialStore(
    platform.credentials,
    runtimeFiles,
  );
  let publishedRuntimeId: string | null = null;
  const createdCredentialAccounts: Array<{ service: string; account: string }> = [];
  let installationPersisted = false;
  let startedJobRunner: { stop(): Promise<void> } | null = null;

  try {
    const migrationsDir = options.migrationsDir ?? defaultMigrationsDir;
    runMigrations(db, migrationsDir);
    // Establish the installation identity before any background owner starts.
    // Durable work can report a failure while the asynchronous catalog probe
    // is still pending; its diagnostics must never close over an
    // uninitialized installationId.
    const existing = new SqliteInstallationRepository(db).get();
    installationPersisted = existing !== null;
    const retainedInstallationId = runtimeFiles.readInstallationIdentity();
    const installationId = existing?.installationId ?? retainedInstallationId ?? randomUUID();
    // Credential ownership is derived from the stable requested path, not a
    // transient realpath alias (for example /var versus /private/var). The
    // same account must remain computable after the directory is deleted.
    const scopedBootstrapAccount = bootstrapCredentialAccount(requestedDataDir);
    runtimeFiles.ensureInstallationIdentity(installationId);
    // Every database-bound object is rebuilt as one stack: backup restore
    // swaps the SQLite file underneath a running server and then rebinds the
    // live HTTP handlers to a fresh stack (see restoreBackup below). The one
    // rebuild function lives in core-stack.ts and is shared with staging
    // reconciliation; activation stays here.
    const buildStack = (database: SqliteDatabase): CoreStack =>
      buildCoreStack({
        database,
        installationId,
        requestedDataDir,
        credentials: registeredCredentials,
        codexProbe: options.codexProbe,
        codexPluginProbe: options.codexPluginProbe,
      });

    const live: { stack: CoreStack } = { stack: buildStack(db) };
    // beginCoreEpoch closes every open AgentSession generation left by a
    // previous core instance; the next handshake opens a fresh generation.
    live.stack.agentGateway.beginCoreEpoch();
    try {
      live.stack.synchronizeFailureProjection();
    } catch (error) {
      process.stderr.write(
        `[sapilume] durable failure projection failed (${supportErrorCode(error)})\n`,
      );
    }
    // Capture may contain a just-accepted bridge event whose outcome needs to
    // be observable before catalog probing. Support rebuilding is deliberately
    // excluded: a large historical MAINTENANCE backlog must not delay binding
    // the healthy Control Center surface.
    await live.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
    // Keep capture recovery observable while a catalog probe is awaiting I/O;
    // the other two lanes begin only after the HTTP surface is bound below.
    live.stack.durableWorkRunner.start(config.durableWorkPollIntervalMs.value, ['CAPTURE']);
    startedJobRunner = live.stack.durableWorkRunner;
    // Project any bridge GapMarkers recorded while the core was down.
    projectGapMarkers(
      dataDir,
      live.stack.db,
      live.stack.needsAttention,
      live.stack.activityLog,
    );
    // The initial-sync marker distinguishes the first deployment (detected +
    // compatible => default enabled) from every later sync (never auto-enable).
    const initialCatalogSync = live.stack.settings.get(AGENT_CATALOG_SYNC_SETTING_KEY) === null;
    await live.stack.agentGateway.syncCatalog({
      initialDeploymentSync: initialCatalogSync,
      // A successful boot sync also retires any stale post-restore reprobe issue.
      onCommit: () => live.stack.needsAttention.resolveFor('AGENT_REPROBE_FAILED', 'codex'),
    });
    if (initialCatalogSync) {
      live.stack.settings.set(AGENT_CATALOG_SYNC_SETTING_KEY, String(Date.now()));
    }
    await migrateBindingCredentialOwnership({
      credentials: registeredCredentials,
      registry: runtimeFiles,
      owner: live.stack.userControl,
      accountForAgent: (agentType) =>
        agentBindingCredentialAccount(requestedDataDir, agentType),
    });
    const ensuredCredential = await ensureOwnedBootstrapCredential({
      credentials: registeredCredentials,
      registry: runtimeFiles,
      service: CONTROL_CENTER_BOOTSTRAP_SERVICE,
      scopedAccount: scopedBootstrapAccount,
      legacyInstallationAccount: installationId,
    });
    if (ensuredCredential.created) {
      createdCredentialAccounts.push({
        service: CONTROL_CENTER_BOOTSTRAP_SERVICE,
        account: scopedBootstrapAccount,
      });
    }
    runtimeFiles.clearLegacyBootstrapCredential();
    const bootstrapCredential = ensuredCredential.secret;
    const ensuredConnectorCredential = await ensureOwnedBootstrapCredential({
      credentials: registeredCredentials,
      registry: runtimeFiles,
      service: CONNECTOR_BOOTSTRAP_SERVICE,
      scopedAccount: scopedBootstrapAccount,
      legacyInstallationAccount: installationId,
    });
    if (ensuredConnectorCredential.created) {
      createdCredentialAccounts.push({
        service: CONNECTOR_BOOTSTRAP_SERVICE,
        account: scopedBootstrapAccount,
      });
    }
    const sessionBootstrap = new WebSessionBootstrap(
      bootstrapCredential,
      config.webSessionOpenTicketTtlMs.value,
    );

    const envPort = process.env['SAPILUME_PORT'];
    const explicitPort = options.port ?? (envPort ? Number(envPort) : undefined);
    if (
      explicitPort !== undefined &&
      (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535)
    ) {
      throw new ControlCenterPortInvalid(explicitPort);
    }

    let candidatePorts: number[];
    if (explicitPort !== undefined) {
      candidatePorts = [explicitPort];
    } else if (existing) {
      candidatePorts = [existing.controlCenterPort];
    } else {
      const first = config.controlCenterDefaultPort.value;
      candidatePorts = Array.from(
        { length: config.controlCenterPortProbeLimit.value },
        (_unused, index) => first + index,
      );
    }

    const backupDeps: BackupCreateDeps = {
      dataDir,
      dbPath,
      credentials: platform.credentials,
      installationId,
      migrationsDir,
      sqliteBusyTimeoutMs: config.sqliteBusyTimeoutMs.value,
    };

    // Handlers read module instances through this object per request, so a
    // restore rebinds it to the post-switch stack in place.
    const liveServerOptions: { current: ControlCenterServerOptions | null } = { current: null };
    const rewireServerStack = (stack: CoreStack): void => {
      const target = liveServerOptions.current;
      if (target === null) {
        return;
      }
      target.sessions = stack.sessions;
      target.userControl = stack.userControl;
      target.dataLifecycle = stack.dataLifecycle;
      target.agentRuntime = stack.agentRuntime;
      target.agentGateway = stack.agentGateway;
      target.needsAttention = stack.needsAttention;
      target.activityLog = stack.activityLog;
      target.diagnosticsReadModel = stack.diagnosticsReadModel;
      target.sourceIngestion = stack.sourceIngestion;
      target.sourceDeletionCommands = stack.sourceDeletionCommands;
      target.sourceEvidence = stack.sourceEvidence;
      target.cognition = stack.cognition;
      target.context = stack.context;
      target.sourceLibraryReadModel = stack.sourceLibraryReadModel;
      target.cognitionWorkshopReadModel = stack.cognitionWorkshopReadModel;
      target.cognitionHiveReadModel = stack.cognitionHiveReadModel;
      target.readModelStore = stack.readModelStore;
      target.readModelMaintenance = stack.readModelMaintenance;
      target.configurationCatalog = stack.configurationCatalog;
      target.modelProfiles = stack.modelProfiles;
      target.commandRouter = stack.commandRouter;
    };

    // Backup create/restore serialize on a process-local flag: a restore
    // swaps the database file, so a concurrent create would snapshot a
    // closing handle (and vice versa).
    let backupOperationInFlight = false;
    const backupRestore: BackupRestoreRoutes = {
      create: async (input) => {
        if (backupOperationInFlight) {
          throw new BackupOperationInProgress();
        }
        backupOperationInFlight = true;
        try {
          const result = await createBackup(backupDeps, live.stack.db, input.destinationPath);
          const activity = recordActivityWithAttention(
            {
              transact: <T>(operation: () => T): T => live.stack.db.transaction(operation),
              activityLog: live.stack.activityLog,
              needsAttention: live.stack.needsAttention,
            },
            'BACKUP_CREATED',
            'backup',
            result.path,
            `${result.sizeBytes} bytes`,
          );
          return { ...result, supportWarning: activity.warning };
        } finally {
          backupOperationInFlight = false;
        }
      },
      restore: async (input, runExclusive) => {
        if (backupOperationInFlight) {
          throw new BackupOperationInProgress();
        }
        backupOperationInFlight = true;
        try {
          return await restorePrepared(input, runExclusive);
        } finally {
          backupOperationInFlight = false;
        }
      },
    };
    const restorePrepared = async (
      input: {
        path: string;
        confirmReintroduceOldData?: boolean | undefined;
      },
      runExclusive: <T>(operation: () => Promise<T>) => Promise<T>,
    ): Promise<{ restored: true; backup: BackupRestorePreview }> => {
      return runExclusive(async () => {
        // Restore is one quiesced transaction from staging through adoption.
        // Accepting new connector work while staging an older snapshot would
        // acknowledge data and then silently discard it at the file switch.
        // Existing leases drain before this callback; new leases wait.
        await live.stack.durableWorkRunner.stop();
        let staged: Awaited<ReturnType<typeof stageRestoredDatabase>>;
        try {
          staged = await stageRestoredDatabase(backupDeps, input.path);
        } catch (error) {
          live.stack.durableWorkRunner.start(config.durableWorkPollIntervalMs.value);
          throw error;
        }

        // With requests and the durable consumer paused, merge current safety
        // state, seal the staging copy, swap files and reopen.
        const previousDb = live.stack.db;
        let outcome: 'merged' | 'default-deny';
        let switchAttempted = false;
        const adopted: { stack: CoreStack | null } = { stack: null };
        try {
          outcome = applyCurrentSafetyStateOrDefaultDeny(
            staged.stagingDb,
            { db: previousDb, exists: true },
            { confirmReintroduceOldData: input.confirmReintroduceOldData, preview: staged.preview },
            {
              requestedDataDir,
              installationId,
              credentials: registeredCredentials,
              codexProbe: options.codexProbe,
              codexPluginProbe: options.codexPluginProbe,
            },
          );
          const stagedIssue = restorableDatabaseIssue(staged.stagingDb, installationId);
          if (stagedIssue !== null) {
            throw new Error(`RESTORED_DATABASE_STATE_CORRUPT: ${stagedIssue}`);
          }
          sealStagedDatabase(staged);
          // With every request quiesced and durable work stopped, failure to
          // checkpoint or close is a real switch failure. Do not rename an
          // open database and do not discard a WAL to make restore look green.
          checkpointTruncate(previousDb);
          previousDb.close();
          switchAttempted = true;
          await adoptStagedDatabaseAsync(
            backupDeps.dbPath,
            staged.stagingPath,
            async (adoptedPath) => {
            const opened = openDatabase(adoptedPath, config.sqliteBusyTimeoutMs.value);
            try {
              runMigrations(opened, migrationsDir);
              const candidate = buildStack(opened);
              candidate.agentGateway.beginCoreEpoch();
              await candidate.agentGateway.syncCatalog({
                initialDeploymentSync: false,
                onCommit: () => candidate.needsAttention.resolveFor('AGENT_REPROBE_FAILED', 'codex'),
              });
              await candidate.durableWorkRunner.runDueNow();
              const issue = restorableDatabaseIssue(opened, installationId);
              if (issue !== null) {
                throw new Error(`RESTORED_DATABASE_STATE_CORRUPT: ${issue}`);
              }
              candidate.activityLog.record(
                'BACKUP_RESTORED',
                'backup',
                input.path,
                outcome === 'merged'
                  ? `restored backup from ${new Date(staged.preview.createdAtMs).toISOString()}`
                  : `restored backup from ${new Date(staged.preview.createdAtMs).toISOString()} with default-deny permissions (current database unreadable)`,
              );
              adopted.stack = candidate;
            } catch (error) {
              if (opened.isOpen) {
                try {
                  opened.close();
                } catch (closeError) {
                  throw new AggregateError(
                    [error, closeError],
                    'restored candidate validation and database close both failed',
                  );
                }
              }
              throw error;
            }
            },
          );
          if (adopted.stack === null) {
            throw new Error('adopt callback did not produce a validated stack');
          }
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
            cleanupFailures.length === 0
              ? error
              : new AggregateError(
                  [error, ...cleanupFailures],
                  'restore failed and staging cleanup was incomplete',
                );
          if (!switchAttempted) {
            // The current stack is fully intact; resume and report.
            live.stack.durableWorkRunner.start(config.durableWorkPollIntervalMs.value);
            throw restoreError;
          }
          // The async adopter already put the previous file back; boot and
          // synchronize it before publishing the fallback stack.
          let supportReportingFailure: AggregateError | null = null;
          try {
            const fallback = openDatabase(backupDeps.dbPath, config.sqliteBusyTimeoutMs.value);
            try {
              runMigrations(fallback, migrationsDir);
              const fallbackStack = buildStack(fallback);
              fallbackStack.agentGateway.beginCoreEpoch();
              await fallbackStack.agentGateway.syncCatalog({ initialDeploymentSync: false });
              await fallbackStack.durableWorkRunner.runDueNow();
              supportReportingFailure = recordActivityWithAttention(
                {
                  transact: <T>(operation: () => T): T => fallbackStack.db.transaction(operation),
                  activityLog: fallbackStack.activityLog,
                  needsAttention: fallbackStack.needsAttention,
                },
                'BACKUP_RESTORE_FAILED',
                'backup',
                input.path,
                `restore switch failed; the previous database is serving again (${restoreError instanceof Error ? restoreError.message : String(restoreError)})`,
              ).reportingFailure;
              live.stack = fallbackStack;
              rewireServerStack(fallbackStack);
              fallbackStack.durableWorkRunner.start(config.durableWorkPollIntervalMs.value);
            } catch (rollbackBootError) {
              if (fallback.isOpen) {
                try {
                  fallback.close();
                } catch (closeError) {
                  throw new AggregateError(
                    [rollbackBootError, closeError],
                    'rollback database boot and close both failed',
                  );
                }
              }
              throw rollbackBootError;
            }
          } catch (rollbackError) {
            // Catastrophic: even the previous file refused to boot again. The
            // `.pre-restore` database remains on disk for the offline path.
            throw new RestoreSwitchFailed(
              new AggregateError(
                [restoreError, rollbackError],
                'restore switch failed and the rollback could not boot either',
              ),
            );
          }
          throw new RestoreSwitchFailed(
            supportReportingFailure === null
              ? restoreError
              : new AggregateError(
                  [restoreError, supportReportingFailure],
                  'restore switch and support diagnostics both failed',
                ),
          );
        }
        const next = adopted.stack;
        live.stack = next;
        rewireServerStack(next);
        next.durableWorkRunner.start(config.durableWorkPollIntervalMs.value);
        return { restored: true as const, backup: staged.preview };
      });
    };

    for (const port of candidatePorts) {
      const runtimeId = randomUUID();
      const canonicalHostname = `sapilume-${installationId}-${port}.localhost`;
      const requestGate = new RequestQuiescenceGate();
      const reportedWatcherErrors = new Set<string>();
      const sessionEndWatcher = new SessionEndWatcher(
        new MacosProcessStartMarkerProbe(config.codexHostProcessProbeTimeoutMs.value),
        config.codexHostProcessPollIntervalMs.value,
        config.codexHostProcessMaxWatches.value,
        async (request) => {
          const leaseId = `session-end-watch:${randomUUID()}`;
          await requestGate.enter(leaseId);
          try {
            live.stack.agentGateway.handleSessionEnded(request);
          } finally {
            requestGate.leave(leaseId);
          }
        },
        async (error) => {
          const errorCode = supportErrorCode(error);
          if (reportedWatcherErrors.has(errorCode)) return;
          const leaseId = `session-end-watch-error:${randomUUID()}`;
          await requestGate.enter(leaseId);
          try {
            const detail = `Codex host-exit observation failed (${errorCode})`;
            live.stack.db.transaction(() => {
              live.stack.activityLog.record(
                'SESSION_END_WATCH_FAILED',
                'agent',
                'codex',
                detail,
              );
              live.stack.needsAttention.open('CONNECTOR_GAP', 'session-end-watcher', detail);
            });
            // Deduplicate only after the durable projection succeeds. A failed
            // projection must be retried on the next poll, not silenced.
            reportedWatcherErrors.add(errorCode);
          } catch (reportingError) {
            process.stderr.write(
              `[sapilume] session-end watcher failure could not be persisted (${supportErrorCode(reportingError)})\n`,
            );
          } finally {
            requestGate.leave(leaseId);
          }
        },
        async () => {
          if (reportedWatcherErrors.size === 0) return;
          const leaseId = `session-end-watch-recovery:${randomUUID()}`;
          await requestGate.enter(leaseId);
          try {
            live.stack.db.transaction(() => {
              live.stack.needsAttention.resolveFor('CONNECTOR_GAP', 'session-end-watcher');
              live.stack.activityLog.record(
                'SESSION_END_WATCH_RECOVERED',
                'agent',
                'codex',
                'Codex host-exit observation recovered',
              );
            });
            reportedWatcherErrors.clear();
          } finally {
            requestGate.leave(leaseId);
          }
        },
      );
      const serverOptions: ControlCenterServerOptions = {
        host: '127.0.0.1',
        port,
        runtimeId,
        canonicalHostname,
        sessions: live.stack.sessions,
        userControl: live.stack.userControl,
        dataLifecycle: live.stack.dataLifecycle,
        agentRuntime: live.stack.agentRuntime,
        agentGateway: live.stack.agentGateway,
        connectorBootstrapCredential: ensuredConnectorCredential.secret,
        needsAttention: live.stack.needsAttention,
        activityLog: live.stack.activityLog,
        diagnosticsReadModel: live.stack.diagnosticsReadModel,
        uiDir: options.uiDir ?? process.env['SAPILUME_UI_DIR'] ?? defaultControlCenterUiDir,
        sessionBootstrap,
        backupRestore,
        sourceIngestion: live.stack.sourceIngestion,
        sourceDeletionCommands: live.stack.sourceDeletionCommands,
        sourceEvidence: live.stack.sourceEvidence,
        cognition: live.stack.cognition,
        context: live.stack.context,
        sourceLibraryReadModel: live.stack.sourceLibraryReadModel,
        cognitionWorkshopReadModel: live.stack.cognitionWorkshopReadModel,
        cognitionHiveReadModel: live.stack.cognitionHiveReadModel,
        readModelStore: live.stack.readModelStore,
        readModelMaintenance: live.stack.readModelMaintenance,
        configurationCatalog: live.stack.configurationCatalog,
        modelProfiles: live.stack.modelProfiles,
        commandRouter: live.stack.commandRouter,
        sessionEndWatcher,
        transaction: <T>(operation: () => T): T => live.stack.db.transaction(operation),
        requestGate,
      };
      liveServerOptions.current = serverOptions;
      const app = buildControlCenterServer(serverOptions);
      try {
        await app.listen({ host: '127.0.0.1', port });
      } catch (error) {
        const cleanupErrors: unknown[] = [];
        try {
          await app.close();
        } catch (closeError) {
          cleanupErrors.push(closeError);
        }
        try {
          await sessionEndWatcher.close();
        } catch (closeError) {
          cleanupErrors.push(closeError);
        }
        if (cleanupErrors.length > 0) {
          throw new AggregateError(
            [error, ...cleanupErrors],
            'CONTROL_CENTER_LISTEN_AND_CLEANUP_FAILED',
          );
        }
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
          continue;
        }
        throw error;
      }

      try {
        if (!existing) {
          live.stack.installations.create(port, installationId);
          installationPersisted = true;
        } else if (existing.controlCenterPort !== port) {
          live.stack.installations.updateControlCenterPort(port);
        }

        const url = `http://${canonicalHostname}:${port}/`;
        const runtime = runtimeFiles.publish({
          runtimeId,
          installationId,
          bootstrapCredentialAccount: scopedBootstrapAccount,
          pid: process.pid,
          port,
          canonicalUrl: url,
          startedAtMs: Date.now(),
        });
        publishedRuntimeId = runtime.runtimeId;

        const autoOpen = options.autoOpen ?? process.env['SAPILUME_NO_AUTO_OPEN'] !== '1';
        if (autoOpen && live.stack.settings.get(AUTO_OPEN_SETTING_KEY) === null) {
          let browserOpened = false;
          try {
            await openControlCenter({ dataDir }, platform);
            browserOpened = true;
          } catch (error) {
            if (!(error instanceof ControlCenterBrowserOpenFailed)) {
              throw error;
            }
            // OS browser opening is the only best-effort operation. The core
            // remains available and retries on a later start.
          }
          if (browserOpened) {
            live.stack.settings.set(AUTO_OPEN_SETTING_KEY, String(Date.now()));
          }
        }

        // The HTTP surface and its runtime record are now live. Starting
        // independent owner lanes earlier would let a large synchronous
        // MAINTENANCE catch-up monopolize this process before it has bound a
        // healthy Control Center, making the core appear offline. Work still
        // begins on the first normal poll; no owner state is skipped.
        live.stack.durableWorkRunner.start(config.durableWorkPollIntervalMs.value);

        let fullyClosed = false;
        let closePromise: Promise<void> | null = null;
        let durableWorkStopped = false;
        let runtimeCleared = false;
        let serverClosed = false;
        let sessionEndWatcherClosed = false;
        let databaseClosed = false;
        let instanceLockReleased = false;
        const closeResources = async (): Promise<void> => {
          const cleanupFailures: unknown[] = [];
          if (!runtimeCleared) {
            try {
              runtimeFiles.clear(runtime.runtimeId);
              runtimeCleared = true;
            } catch (error) {
              cleanupFailures.push(error);
            }
          }
          // Fastify first stops accepting and drains in-flight restore
          // requests. Only then is it safe to freeze whichever stack is
          // current and close that stack's database.
          if (!serverClosed) {
            try {
              await app.close();
              serverClosed = true;
            } catch (error) {
              cleanupFailures.push(error);
            }
          }
          if (!sessionEndWatcherClosed) {
            try {
              await sessionEndWatcher.close();
              sessionEndWatcherClosed = true;
            } catch (error) {
              cleanupFailures.push(error);
            }
          }
          if (!durableWorkStopped) {
            try {
              await live.stack.durableWorkRunner.stop();
              durableWorkStopped = true;
            } catch (error) {
              cleanupFailures.push(error);
            }
          }
          if (!databaseClosed) {
            if (!live.stack.db.isOpen) {
              databaseClosed = true;
            } else {
              try {
                live.stack.db.close();
                databaseClosed = true;
              } catch (error) {
                cleanupFailures.push(error);
              }
            }
          }
          if (!instanceLockReleased) {
            try {
              instanceLock.release();
              instanceLockReleased = true;
            } catch (error) {
              cleanupFailures.push(error);
            }
          }
          if (cleanupFailures.length > 0) {
            throw new AggregateError(
              cleanupFailures,
              'CORE_SHUTDOWN_CLEANUP_FAILED',
            );
          }
        };
        return {
          url,
          port,
          dataDir,
          close: () => {
            if (fullyClosed) {
              return Promise.resolve();
            }
            if (closePromise !== null) {
              return closePromise;
            }
            closePromise = closeResources().then(
              () => {
                fullyClosed = true;
              },
              (error: unknown) => {
                // Successful resource steps stay committed; only failed
                // steps are retried on the next close call.
                closePromise = null;
                throw error;
              },
            );
            return closePromise;
          },
        };
      } catch (error) {
        const cleanupErrors: unknown[] = [];
        try {
          await app.close();
        } catch (closeError) {
          cleanupErrors.push(closeError);
        }
        try {
          await sessionEndWatcher.close();
        } catch (closeError) {
          cleanupErrors.push(closeError);
        }
        if (cleanupErrors.length > 0) {
          throw new AggregateError(
            [error, ...cleanupErrors],
            'CONTROL_CENTER_START_AND_CLEANUP_FAILED',
          );
        }
        throw error;
      }
    }

    throw new ControlCenterPortConflict(candidatePorts);
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    try {
      await startedJobRunner?.stop();
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    if (publishedRuntimeId) {
      try {
        runtimeFiles.clear(publishedRuntimeId);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (db.isOpen) {
      try {
        db.close();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    try {
      instanceLock.release();
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    if (!installationPersisted) {
      for (const created of createdCredentialAccounts) {
        try {
          await registeredCredentials.delete(created.service, created.account);
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        'CORE_START_AND_RESOURCE_CLEANUP_FAILED',
      );
    }
    throw error;
  }
}
