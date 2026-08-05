import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { checkpointTruncate } from '../adapters/sqlite/backup-restore-support.js';
import { SqliteAgentRuntimeRepository } from '../adapters/sqlite/agent-runtime-repository.js';
import { SqliteAgentSessionRepository } from '../adapters/sqlite/agent-session-repository.js';
import { SqliteConnectorInboxRepository } from '../adapters/sqlite/connector-inbox-repository.js';
import { SqliteDurableJobRepository } from '../adapters/sqlite/durable-job-repository.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import {
  SqliteInstallationRepository,
  SqliteSettingsRepository,
} from '../adapters/sqlite/installation-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteUserControlRepository } from '../adapters/sqlite/user-control-repository.js';
import { SqliteWebSessionRepository } from '../adapters/sqlite/web-session-repository.js';
import {
  buildControlCenterServer,
  type BackupRestoreRoutes,
  type ControlCenterServerOptions,
} from '../adapters/loopback-http/server.js';
import { config } from '../config.js';
import {
  LocalAgentGateway,
  type CodexInstallationProbe,
  type CodexPluginProbe,
} from '../gateway/local-agent-gateway/local-agent-gateway.js';
import { MacosCodexPluginProbe } from '../platform/macos-codex-plugin-probe.js';
import { MacosCodexProbe } from '../platform/macos-codex-probe.js';
import { MacosPlatformAdapter } from '../platform/macos-platform.js';
import type { PlatformAdapter } from '../platform/platform-adapter.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import { EmptyContextPort } from '../modules/agent-runtime/agent-runtime-contract.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { ActivityLog } from '../support/activity-log.js';
import { DiagnosticsReadModel } from '../support/diagnostics-read-model.js';
import { DurableJobRunner } from '../support/durable-jobs/durable-jobs.js';
import { NeedsAttention } from '../support/needs-attention.js';
import { projectGapMarkers } from '../support/gap-projection.js';
import { rotateCoreLogs } from './installer.js';
import {
  RestoreSwitchFailed,
  BackupOperationInProgress,
  adoptStagedDatabase,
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
import { defaultControlCenterUiDir, defaultMigrationsDir } from './paths.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import {
  CONTROL_CENTER_BOOTSTRAP_SERVICE,
  CONNECTOR_BOOTSTRAP_SERVICE,
  ensureBootstrapCredential,
} from './control-center-credential.js';
import {
  ControlCenterBrowserOpenFailed,
  openControlCenter,
} from './control-center-launcher.js';
import { WebSessionBootstrap } from './web-session-bootstrap.js';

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

/** Every database-bound object, rebuilt atomically when a restore swaps the file. */
interface CoreStack {
  db: SqliteDatabase;
  installations: SqliteInstallationRepository;
  settings: SqliteSettingsRepository;
  sessions: SqliteWebSessionRepository;
  userControl: UserControl;
  dataLifecycle: DataLifecycle;
  sourceEvidence: SourceEvidence;
  agentGateway: LocalAgentGateway;
  durableJobRunner: DurableJobRunner;
  activityLog: ActivityLog;
  needsAttention: NeedsAttention;
  diagnosticsReadModel: DiagnosticsReadModel;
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
  // Bound launchd-captured logs even under a KeepAlive crash loop. Only the
  // process that actually owns the data directory rotates: a second `serve`
  // must never rename the live core's log out from under it.
  rotateCoreLogs(dataDir);
  const dbPath = join(dataDir, 'sapilume.db');
  // A crash inside a restore switch leaves only the pre-restore copy; put it
  // back instead of booting into a fresh empty database. Then sweep any
  // crash-orphaned backup/restore scratch files.
  recoverInterruptedSwitch(dbPath);
  sweepBackupScratchFiles(dataDir);
  const db = (() => {
    try {
      return openDatabase(dbPath, config.sqliteBusyTimeoutMs.value);
    } catch (error) {
      instanceLock.release();
      throw error;
    }
  })();
  const runtimeFiles = new ControlCenterRuntimeFiles(dataDir);
  let publishedRuntimeId: string | null = null;
  const createdCredentialAccounts: Array<{ service: string; account: string }> = [];
  let installationPersisted = false;
  let startedJobRunner: { stop(): void } | null = null;

  try {
    const migrationsDir = options.migrationsDir ?? defaultMigrationsDir;
    runMigrations(db, migrationsDir);

    // Every database-bound object is rebuilt as one stack: backup restore
    // swaps the SQLite file underneath a running server and then rebinds the
    // live HTTP handlers to a fresh stack (see restoreBackup below).
    const buildStack = (database: SqliteDatabase): CoreStack => {
      const installations = new SqliteInstallationRepository(database);
      const settings = new SqliteSettingsRepository(database);
      const sessions = new SqliteWebSessionRepository(database, config.webSessionTtlMs.value);
      const userControl = new UserControl(new SqliteUserControlRepository(database));
      const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(database));
      const sourceEvidence = new SourceEvidence(
        new SqliteSourceEvidenceRepository(database),
        dataLifecycle,
      );
      const connectorInbox = new SqliteConnectorInboxRepository(database);
      const durableJobs = new SqliteDurableJobRepository(database);

      // SupportedAgentCatalog sync runs before serving: registrations and
      // default preferences must exist when the first session payload is built.
      // beginCoreEpoch closes every open AgentSession generation left by a
      // previous core instance; the next handshake opens a fresh generation.
      const agentRuntime = new AgentRuntime(
        new SqliteAgentRuntimeRepository(database),
        new EmptyContextPort(),
        config.contextBuildTimeoutMs.value,
      );
      const agentGateway = new LocalAgentGateway({
        userControl,
        probes: {
          codex: {
            installation: options.codexProbe ?? new MacosCodexProbe(config.codexProbeTimeoutMs.value),
            plugin: options.codexPluginProbe ?? new MacosCodexPluginProbe(),
          },
        },
        sessions: new SqliteAgentSessionRepository(database),
        credentials: platform.credentials,
        dataUsesProvider: () => dataLifecycle.getPermissions(),
        inbox: connectorInbox,
        jobs: durableJobs,
        sourceEvidence,
        dataLifecycle,
        limits: {
          inboxMaxPendingEvents: config.inboxMaxPendingEvents.value,
          inboxMaxPendingPayloadBytes: config.inboxMaxPendingPayloadBytes.value,
        },
        agentRuntime,
        database,
      });
      agentGateway.beginCoreEpoch();
      // Inbox first: clears payload/references before SourceEvidence deletes content.
      dataLifecycle.attachLifecycle([agentGateway, agentRuntime, sourceEvidence], sourceEvidence);

      const durableJobRunner = new DurableJobRunner({
        jobs: durableJobs,
        handler: (kind, referenceId) => {
          if (kind === 'connector-inbox-drain') {
            agentGateway.drainInboxEvent(referenceId);
          }
        },
        onTerminalFailure: (_kind, referenceId) => {
          connectorInbox.markFailedTerminal(referenceId);
        },
        maxAttempts: config.durableJobMaxAttempts.value,
        baseDelayMs: config.durableJobBaseDelayMs.value,
      });

      const activityLog = new ActivityLog(database);
      const needsAttention = new NeedsAttention(database);
      const diagnosticsReadModel = new DiagnosticsReadModel(database, activityLog);
      return {
        db: database,
        installations,
        settings,
        sessions,
        userControl,
        dataLifecycle,
        sourceEvidence,
        agentGateway,
        durableJobRunner,
        activityLog,
        needsAttention,
        diagnosticsReadModel,
      };
    };

    const live: { stack: CoreStack } = { stack: buildStack(db) };
    live.stack.durableJobRunner.start(config.durableJobPollIntervalMs.value);
    startedJobRunner = live.stack.durableJobRunner;
    // Project any bridge GapMarkers recorded while the core was down.
    projectGapMarkers(dataDir, live.stack.needsAttention, live.stack.activityLog);
    // The initial-sync marker distinguishes the first deployment (detected +
    // compatible => default enabled) from every later sync (never auto-enable).
    const initialCatalogSync = live.stack.settings.get(AGENT_CATALOG_SYNC_SETTING_KEY) === null;
    await live.stack.agentGateway.syncCatalog({ initialDeploymentSync: initialCatalogSync });
    // A successful boot sync also retires any stale post-restore reprobe issue.
    live.stack.needsAttention.resolveFor('AGENT_REPROBE_FAILED', 'codex');
    if (initialCatalogSync) {
      live.stack.settings.set(AGENT_CATALOG_SYNC_SETTING_KEY, String(Date.now()));
    }
    const existing = live.stack.installations.get();
    installationPersisted = existing !== null;
    const installationId = existing?.installationId ?? randomUUID();
    const ensuredCredential = await ensureBootstrapCredential(
      platform.credentials,
      CONTROL_CENTER_BOOTSTRAP_SERVICE,
      installationId,
    );
    if (ensuredCredential.created) {
      createdCredentialAccounts.push({
        service: CONTROL_CENTER_BOOTSTRAP_SERVICE,
        account: installationId,
      });
    }
    runtimeFiles.clearLegacyBootstrapCredential();
    const bootstrapCredential = ensuredCredential.secret;
    const ensuredConnectorCredential = await ensureBootstrapCredential(
      platform.credentials,
      CONNECTOR_BOOTSTRAP_SERVICE,
      installationId,
    );
    if (ensuredConnectorCredential.created) {
      createdCredentialAccounts.push({
        service: CONNECTOR_BOOTSTRAP_SERVICE,
        account: installationId,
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
      target.agentGateway = stack.agentGateway;
      target.needsAttention = stack.needsAttention;
      target.activityLog = stack.activityLog;
      target.diagnosticsReadModel = stack.diagnosticsReadModel;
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
          live.stack.activityLog.record(
            'BACKUP_CREATED',
            'backup',
            result.path,
            `${result.sizeBytes} bytes`,
          );
          return result;
        } finally {
          backupOperationInFlight = false;
        }
      },
      restore: async (input) => {
        if (backupOperationInFlight) {
          throw new BackupOperationInProgress();
        }
        backupOperationInFlight = true;
        try {
          return await restoreExclusive(input);
        } finally {
          backupOperationInFlight = false;
        }
      },
    };
    const restoreExclusive = async (input: {
      path: string;
      confirmReintroduceOldData?: boolean | undefined;
    }): Promise<{ restored: true; backup: BackupRestorePreview }> => {
        // Phase 1 (async, current stack still serving): decrypt, validate and
        // migrate the staging database. Nothing about the current database is
        // touched yet, so any failure here leaves the core untouched.
        const staged = await stageRestoredDatabase(backupDeps, input.path);
        // Phase 2 (synchronous critical section — the consumer is paused and
        // no request can interleave): merge the current safety state, seal the
        // staging copy, then swap files and reopen.
        live.stack.durableJobRunner.stop();
        const previousDb = live.stack.db;
        let database: SqliteDatabase;
        let outcome: 'merged' | 'default-deny';
        let switchAttempted = false;
        try {
          outcome = applyCurrentSafetyStateOrDefaultDeny(
            staged.stagingDb,
            { db: previousDb, exists: true },
            { confirmReintroduceOldData: input.confirmReintroduceOldData, preview: staged.preview },
          );
          sealStagedDatabase(staged);
          try {
            checkpointTruncate(previousDb);
          } catch {
            // A corrupt current database keeps whatever durability it has.
          }
          try {
            previousDb.close();
          } catch {
            // A corrupt handle releases for good at process exit.
          }
          switchAttempted = true;
          let adopted: SqliteDatabase | undefined;
          adoptStagedDatabase(backupDeps.dbPath, staged.stagingPath, (adoptedPath) => {
            const opened = openDatabase(adoptedPath, config.sqliteBusyTimeoutMs.value);
            try {
              runMigrations(opened, migrationsDir);
            } catch (error) {
              opened.close();
              throw error;
            }
            adopted = opened;
          });
          if (adopted === undefined) {
            throw new Error('adopt callback did not run');
          }
          database = adopted;
        } catch (error) {
          if (staged.stagingDb.isOpen) {
            staged.stagingDb.close();
          }
          cleanupStagedRestore(staged.stagingPath);
          if (!switchAttempted) {
            // The current stack is fully intact; resume and report.
            live.stack.durableJobRunner.start(config.durableJobPollIntervalMs.value);
            throw error;
          }
          // adoptStagedDatabase already put the previous file back; boot it.
          try {
            const fallback = openDatabase(backupDeps.dbPath, config.sqliteBusyTimeoutMs.value);
            try {
              runMigrations(fallback, migrationsDir);
            } catch (migrationError) {
              fallback.close();
              throw migrationError;
            }
            const fallbackStack = buildStack(fallback);
            live.stack = fallbackStack;
            rewireServerStack(fallbackStack);
            fallbackStack.durableJobRunner.start(config.durableJobPollIntervalMs.value);
            // The rolled-back stack must still know the agent catalog, or
            // every UI payload 500s with LocalAgentGatewayNotSynced.
            try {
              await fallbackStack.agentGateway.syncCatalog({ initialDeploymentSync: false });
            } catch {
              // The UI shows the reprobe action; the next boot re-syncs anyway.
            }
            try {
              fallbackStack.activityLog.record(
                'BACKUP_RESTORE_FAILED',
                'backup',
                input.path,
                `restore switch failed; the previous database is serving again (${error instanceof Error ? error.message : String(error)})`,
              );
            } catch {
              // The failure log is best-effort; the rollback itself already succeeded.
            }
          } catch (rollbackError) {
            // Catastrophic: even the previous file refused to boot again. The
            // `.pre-restore` database remains on disk for the offline path.
            throw new RestoreSwitchFailed(
              new AggregateError(
                [error, rollbackError],
                'restore switch failed and the rollback could not boot either',
              ),
            );
          }
          throw new RestoreSwitchFailed(error);
        }
        const next = buildStack(database);
        live.stack = next;
        rewireServerStack(next);
        next.durableJobRunner.start(config.durableJobPollIntervalMs.value);
        // Re-probe the machine against the restored registrations/bindings;
        // the next handshake re-checks or auto-repairs each binding secret.
        // The restore is already committed at this point, so a probe failure
        // surfaces as an attention item instead of a fake restore failure.
        try {
          await next.agentGateway.syncCatalog({ initialDeploymentSync: false });
          // A successful re-probe retires any earlier post-restore failure.
          next.needsAttention.resolveFor('AGENT_REPROBE_FAILED', 'codex');
        } catch (error) {
          next.needsAttention.open(
            'AGENT_REPROBE_FAILED',
            'codex',
            error instanceof Error ? error.message : String(error),
          );
        }
        next.activityLog.record(
          'BACKUP_RESTORED',
          'backup',
          input.path,
          outcome === 'merged'
            ? `restored backup from ${new Date(staged.preview.createdAtMs).toISOString()}`
            : `restored backup from ${new Date(staged.preview.createdAtMs).toISOString()} with default-deny permissions (current database unreadable)`,
        );
        return { restored: true as const, backup: staged.preview };
    };

    for (const port of candidatePorts) {
      const canonicalHostname = `sapilume-${installationId}-${port}.localhost`;
      const serverOptions: ControlCenterServerOptions = {
        host: '127.0.0.1',
        port,
        canonicalHostname,
        sessions: live.stack.sessions,
        userControl: live.stack.userControl,
        dataLifecycle: live.stack.dataLifecycle,
        agentGateway: live.stack.agentGateway,
        connectorBootstrapCredential: ensuredConnectorCredential.secret,
        needsAttention: live.stack.needsAttention,
        activityLog: live.stack.activityLog,
        diagnosticsReadModel: live.stack.diagnosticsReadModel,
        uiDir: options.uiDir ?? process.env['SAPILUME_UI_DIR'] ?? defaultControlCenterUiDir,
        cookieName: config.webSessionCookieName.value,
        sessionTtlMs: config.webSessionTtlMs.value,
        sessionBootstrap,
        backupRestore,
      };
      liveServerOptions.current = serverOptions;
      const app = buildControlCenterServer(serverOptions);
      try {
        await app.listen({ host: '127.0.0.1', port });
      } catch (error) {
        await app.close().catch(() => undefined);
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
          installationId,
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

        let closed = false;
        return {
          url,
          port,
          dataDir,
          close: async () => {
            if (closed) {
              return;
            }
            closed = true;
            live.stack.durableJobRunner.stop();
            runtimeFiles.clear(runtime.runtimeId);
            try {
              await app.close();
            } finally {
              if (live.stack.db.isOpen) {
                live.stack.db.close();
              }
              instanceLock.release();
            }
          },
        };
      } catch (error) {
        await app.close().catch(() => undefined);
        throw error;
      }
    }

    throw new ControlCenterPortConflict(candidatePorts);
  } catch (error) {
    startedJobRunner?.stop();
    if (publishedRuntimeId) {
      runtimeFiles.clear(publishedRuntimeId);
    }
    if (db.isOpen) {
      db.close();
    }
    instanceLock.release();
    if (!installationPersisted) {
      for (const created of createdCredentialAccounts) {
        try {
          await platform.credentials.delete(created.service, created.account);
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            'CORE_START_AND_CREDENTIAL_CLEANUP_FAILED',
          );
        }
      }
    }
    throw error;
  }
}
