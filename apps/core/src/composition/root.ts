import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { openDatabase } from '../adapters/sqlite/database.js';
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
  const db = (() => {
    try {
      return openDatabase(join(dataDir, 'sapilume.db'), config.sqliteBusyTimeoutMs.value);
    } catch (error) {
      instanceLock.release();
      throw error;
    }
  })();
  const runtimeFiles = new ControlCenterRuntimeFiles(dataDir);
  let publishedRuntimeId: string | null = null;
  const createdCredentialAccounts: Array<{ service: string; account: string }> = [];
  let installationPersisted = false;

  try {
    runMigrations(db, options.migrationsDir ?? defaultMigrationsDir);

    const installations = new SqliteInstallationRepository(db);
    const settings = new SqliteSettingsRepository(db);
    const sessions = new SqliteWebSessionRepository(db, config.webSessionTtlMs.value);
    const userControl = new UserControl(new SqliteUserControlRepository(db));
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    const sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      dataLifecycle,
    );
    const connectorInbox = new SqliteConnectorInboxRepository(db);
    const durableJobs = new SqliteDurableJobRepository(db);

    // SupportedAgentCatalog sync runs before serving: registrations and
    // default preferences must exist when the first session payload is built.
    // The initial-sync marker distinguishes the first deployment (detected +
    // compatible => default enabled) from every later sync (never auto-enable).
    // beginCoreEpoch closes every open AgentSession generation left by a
    // previous core instance; the next handshake opens a fresh generation.
    const agentRuntime = new AgentRuntime(
      new SqliteAgentRuntimeRepository(db),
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
      sessions: new SqliteAgentSessionRepository(db),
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
      database: db,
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
    durableJobRunner.start(config.durableJobPollIntervalMs.value);

    const activityLog = new ActivityLog(db);
    const needsAttention = new NeedsAttention(db);
    const diagnosticsReadModel = new DiagnosticsReadModel(db, activityLog);
    // Project any bridge GapMarkers recorded while the core was down.
    projectGapMarkers(dataDir, needsAttention, activityLog);
    const initialCatalogSync = settings.get(AGENT_CATALOG_SYNC_SETTING_KEY) === null;
    await agentGateway.syncCatalog({ initialDeploymentSync: initialCatalogSync });
    if (initialCatalogSync) {
      settings.set(AGENT_CATALOG_SYNC_SETTING_KEY, String(Date.now()));
    }
    const existing = installations.get();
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

    const serverOptions: Omit<ControlCenterServerOptions, 'port' | 'canonicalHostname'> = {
      host: '127.0.0.1',
      sessions,
      userControl,
      dataLifecycle,
      agentGateway,
      connectorBootstrapCredential: ensuredConnectorCredential.secret,
      needsAttention,
      activityLog,
      diagnosticsReadModel,
      uiDir: options.uiDir ?? process.env['SAPILUME_UI_DIR'] ?? defaultControlCenterUiDir,
      cookieName: config.webSessionCookieName.value,
      sessionTtlMs: config.webSessionTtlMs.value,
      sessionBootstrap,
    };

    for (const port of candidatePorts) {
      const canonicalHostname = `sapilume-${installationId}-${port}.localhost`;
      const app = buildControlCenterServer({ ...serverOptions, canonicalHostname, port });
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
          installations.create(port, installationId);
          installationPersisted = true;
        } else if (existing.controlCenterPort !== port) {
          installations.updateControlCenterPort(port);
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
        if (autoOpen && settings.get(AUTO_OPEN_SETTING_KEY) === null) {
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
            settings.set(AUTO_OPEN_SETTING_KEY, String(Date.now()));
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
            durableJobRunner.stop();
            runtimeFiles.clear(runtime.runtimeId);
            try {
              await app.close();
            } finally {
              if (db.isOpen) {
                db.close();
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
