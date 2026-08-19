import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { bootstrapCredentialAccount } from '@sapilume/contracts/credential-account';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import {
  buildControlCenterServer,
  type ControlCenterServerOptions,
} from '../adapters/loopback-http/server.js';
import { config } from '../config.js';
import type {
  CodexInstallationProbe,
  CodexPluginProbe,
} from '../adapters/codex/codex-observation.js';
import { createDefaultPlatformAdapter } from '../platform/default-platform.js';
import type { PlatformAdapter } from '../platform/platform-adapter.js';
import { materializeAgentConnectorGapMarkers } from '../adapters/agent-connector/agent-connector-gap-projection.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import { supportErrorCode } from '../support/error-code.js';
import { rotateCoreLogs } from './core-log-rotation.js';
import {
  recoverInterruptedSwitch,
  sweepBackupScratchFiles,
  type BackupCreateDeps,
} from './backup-restore.js';
import { sweepExportStagingDirectories } from './export-composer.js';
import {
  defaultControlCenterUiDir,
  defaultMigrationsDir,
} from './paths.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import type { ConversationHistoryReader } from '../modules/source-evidence/source-conversation-history-contract.js';
import type { CodexHistorySource } from '../adapters/codex/codex-conversation-history-reader.js';
import type { ClaudeCodeHistorySource } from '../adapters/claude-code/claude-code-conversation-history-reader.js';
import type { ClaudeCodeHookProbe, ClaudeCodeInstallationProbe } from '../adapters/claude-code/claude-code-observation.js';
import type { OpenCodeHistorySource } from '../adapters/opencode/opencode-conversation-history-reader.js';
import type { OpenCodeInstallationProbe, OpenCodePluginProbe } from '../adapters/opencode/opencode-observation.js';
import type { HermesInstallationProbe, HermesPluginProbe } from '../adapters/hermes/hermes-observation.js';
import type { HermesHistorySource } from '../adapters/hermes/hermes-conversation-history-reader.js';
import type { ClineHistorySource } from '../adapters/cline/cline-conversation-history-reader.js';
import type { ClineInstallationProbe, ClinePluginProbe } from '../adapters/cline/cline-observation.js';
import type { OpenClawInstallationProbe, OpenClawPluginProbe } from '../adapters/openclaw/openclaw-observation.js';
import type { OpenClawHistorySource } from '../adapters/openclaw/openclaw-conversation-history-reader.js';
import {
  buildCoreStack,
  type CoreStack,
} from './core-stack.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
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
import { ensureOwnedBootstrapCredential } from './credential-ownership.js';
import {
  bindCoreStackToServerOptions,
  coreStackServerOptions,
} from './control-center-stack-binding.js';
import { buildSessionEndWatcher } from '../adapters/codex/codex-session-end-observation.js';
import { createOnlineBackupRestore } from './online-backup-restore.js';
import {
  ControlCenterPortConflict,
  controlCenterCandidatePorts,
} from './control-center-port-selection.js';
import { enforceOwnerOnlyUmask } from './fs-target-discipline.js';

const AUTO_OPEN_SETTING_KEY = 'control_center.auto_opened_at_ms';
const AGENT_CATALOG_SYNC_SETTING_KEY = 'agent_catalog.initial_sync_completed_at_ms';

export interface StartCoreOptions {
  dataDir?: string | undefined;
  port?: number | undefined;
  platform?: PlatformAdapter | undefined;
  autoOpen?: boolean | undefined;
  uiDir?: string | undefined;
  migrationsDir?: string | undefined;
  codexProbe?: CodexInstallationProbe | undefined;
  codexPluginProbe?: CodexPluginProbe | undefined;
  claudeCodeProbe?: ClaudeCodeInstallationProbe | undefined;
  claudeCodeHookProbe?: ClaudeCodeHookProbe | undefined;
  openCodeProbe?: OpenCodeInstallationProbe | undefined;
  openCodePluginProbe?: OpenCodePluginProbe | undefined;
  hermesProbe?: HermesInstallationProbe | undefined;
  hermesPluginProbe?: HermesPluginProbe | undefined;
  clineProbe?: ClineInstallationProbe | undefined;
  clinePluginProbe?: ClinePluginProbe | undefined;
  openClawProbe?: OpenClawInstallationProbe | undefined;
  openClawPluginProbe?: OpenClawPluginProbe | undefined;
  /** Composition-injected ConversationHistoryReader instances (default: none). */
  conversationHistoryReaders?: readonly ConversationHistoryReader[] | undefined;
  codexHistorySource?: CodexHistorySource | undefined;
  claudeCodeHistorySource?: ClaudeCodeHistorySource | undefined;
  openCodeHistorySource?: OpenCodeHistorySource | undefined;
  hermesHistorySource?: HermesHistorySource | undefined;
  clineHistorySource?: ClineHistorySource | undefined;
  openClawHistorySource?: OpenClawHistorySource | undefined;
  /** P2-02A test seam: an injected model transport for the e2e harness. */
  modelTransport?: import('../adapters/cognition-model/openai-compatible-adapter.js').ModelTransport | undefined;
}

export interface RunningCore {
  url: string;
  port: number;
  dataDir: string;
  /** The composition's own owner graph, for in-process harness wiring. */
  stack: CoreStack;
  close(): Promise<void>;
}

/**
 * Composition root: opens the only SQLite connection, runs migrations, wires
 * UserControl and the loopback HTTP adapter. Port resolution is stable:
 * an explicit port wins; otherwise the persisted installation port is used
 * and a conflict is an error, never a silent port switch.
 */
export async function startCore(options: StartCoreOptions = {}): Promise<RunningCore> {
  enforceOwnerOnlyUmask();
  const platform = options.platform ?? createDefaultPlatformAdapter();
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
      // crash-orphaned backup/restore scratch files and export staging.
      recoverInterruptedSwitch(dbPath);
      sweepBackupScratchFiles(dataDir);
      sweepExportStagingDirectories(dataDir);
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
  let builtStack: CoreStack | null = null;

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
    const admissionGate = new ApplicationAdmissionGate();
    const buildStack = (database: SqliteDatabase): CoreStack =>
      buildCoreStack({
        database,
        admissionGate,
        databasePath: dbPath,
        installationId,
        requestedDataDir,
        credentials: registeredCredentials,
        codexProbe: options.codexProbe,
        codexPluginProbe: options.codexPluginProbe,
        claudeCodeProbe: options.claudeCodeProbe,
        claudeCodeHookProbe: options.claudeCodeHookProbe,
        openCodeProbe: options.openCodeProbe,
        openCodePluginProbe: options.openCodePluginProbe,
        hermesProbe: options.hermesProbe,
        hermesPluginProbe: options.hermesPluginProbe,
        clineProbe: options.clineProbe,
        clinePluginProbe: options.clinePluginProbe,
        openClawProbe: options.openClawProbe,
        openClawPluginProbe: options.openClawPluginProbe,
        conversationHistoryReaders: options.conversationHistoryReaders,
        codexHistorySource: options.codexHistorySource,
        claudeCodeHistorySource: options.claudeCodeHistorySource,
        openCodeHistorySource: options.openCodeHistorySource,
        hermesHistorySource: options.hermesHistorySource,
        clineHistorySource: options.clineHistorySource,
        openClawHistorySource: options.openClawHistorySource,
        modelTransport: options.modelTransport,
      });

    const live: { stack: CoreStack } = { stack: buildStack(db) };
    builtStack = live.stack;
    await live.stack.portableArchive.recover(Date.now());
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
    // Materialize any bridge GapMarkers recorded while the core was down.
    materializeAgentConnectorGapMarkers(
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
      onCommit: (agentTypes) => {
        for (const agentType of agentTypes) {
          live.stack.needsAttention.resolveFor('AGENT_REPROBE_FAILED', agentType);
        }
      },
    });
    if (initialCatalogSync) {
      live.stack.settings.set(AGENT_CATALOG_SYNC_SETTING_KEY, String(Date.now()));
    }
    const ensuredCredential = await ensureOwnedBootstrapCredential({
      credentials: registeredCredentials,
      registry: runtimeFiles,
      service: CONTROL_CENTER_BOOTSTRAP_SERVICE,
      scopedAccount: scopedBootstrapAccount,
    });
    if (ensuredCredential.created) {
      createdCredentialAccounts.push({
        service: CONTROL_CENTER_BOOTSTRAP_SERVICE,
        account: scopedBootstrapAccount,
      });
    }
    const bootstrapCredential = ensuredCredential.secret;
    const ensuredConnectorCredential = await ensureOwnedBootstrapCredential({
      credentials: registeredCredentials,
      registry: runtimeFiles,
      service: CONNECTOR_BOOTSTRAP_SERVICE,
      scopedAccount: scopedBootstrapAccount,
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
    const candidatePorts = controlCenterCandidatePorts({
      explicitPort,
      existingPort: existing?.controlCenterPort,
      defaultPort: config.controlCenterDefaultPort.value,
      probeLimit: config.controlCenterPortProbeLimit.value,
    });

    const backupDeps: BackupCreateDeps = {
      dataDir,
      dbPath,
      credentials: platform.credentials,
      installationId,
      migrationsDir,
      sqliteBusyTimeoutMs: config.sqliteBusyTimeoutMs.value,
    };
    let activeControlCenterPort = existing?.controlCenterPort ?? candidatePorts[0]!;

    // Handlers read module instances through this object per request, so a
    // restore rebinds it to the post-switch stack in place.
    const liveServerOptions: { current: ControlCenterServerOptions | null } = { current: null };
    const rewireServerStack = (stack: CoreStack): void => {
      const target = liveServerOptions.current;
      if (target !== null) bindCoreStackToServerOptions(target, stack);
    };

    const backupRestore = createOnlineBackupRestore({
      backupDeps,
      live,
      buildStack,
      rewireServerStack,
      sessionBootstrap,
      migrationsDir,
      installationId,
      activeControlCenterPort: () => activeControlCenterPort,
      durableWorkPollIntervalMs: config.durableWorkPollIntervalMs.value,
    });
    for (const port of candidatePorts) {
      const runtimeId = randomUUID();
      const canonicalHostname = `sapilume-${installationId}-${port}.localhost`;
      const sessionEndWatcher = buildSessionEndWatcher(() => live.stack, admissionGate);
      const serverOptions: ControlCenterServerOptions = {
        host: '127.0.0.1',
        port,
        runtimeId,
        installationId,
        canonicalHostname,
        ...coreStackServerOptions(live.stack),
        connectorBootstrapCredential: ensuredConnectorCredential.secret,
        uiDir: options.uiDir ?? process.env['SAPILUME_UI_DIR'] ?? defaultControlCenterUiDir,
        sessionBootstrap,
        backupRestore,
        sessionEndWatcher,
        transaction: <T>(operation: () => T): T => live.stack.db.transaction(operation),
        admissionGate,
      };
      liveServerOptions.current = serverOptions;
      const app = buildControlCenterServer(serverOptions);
      try {
        await app.listen({ host: '127.0.0.1', port });
        activeControlCenterPort = port;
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
          parentPid: process.ppid,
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
        live.stack.startBackgroundWork(config.durableWorkPollIntervalMs.value);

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
              await live.stack.stopBackgroundWork();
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
                await live.stack.closeForDatabaseReplacement();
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
          // The composition's current owner graph for in-process harness
          // wiring (route tests, the e2e command worker): a restore swaps
          // live.stack, so the accessor always reads the post-switch stack.
          // Never a second owner path: harnesses call owner APIs through it.
          get stack() {
            return live.stack;
          },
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
                // Retry only failed resource steps; successful cleanup remains committed.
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
        await builtStack?.closeForDatabaseReplacement();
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
