import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { openDatabase } from '../adapters/sqlite/database.js';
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
import { MacosPlatformAdapter } from '../platform/macos-platform.js';
import type { PlatformAdapter } from '../platform/platform-adapter.js';
import { UserControl } from '../modules/user-control/user-control.js';
import { defaultControlCenterUiDir, defaultMigrationsDir } from './paths.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import { openTicketUrl, WebSessionBootstrap } from './web-session-bootstrap.js';

const AUTO_OPEN_SETTING_KEY = 'control_center.auto_opened_at_ms';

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

  try {
    runMigrations(db, options.migrationsDir ?? defaultMigrationsDir);

    const installations = new SqliteInstallationRepository(db);
    const settings = new SqliteSettingsRepository(db);
    const sessions = new SqliteWebSessionRepository(db, config.webSessionTtlMs.value);
    const userControl = new UserControl(new SqliteUserControlRepository(db));
    const existing = installations.get();
    const installationId = existing?.installationId ?? randomUUID();
    const bootstrapCredential = runtimeFiles.ensureBootstrapCredential();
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
        } else if (existing.controlCenterPort !== port) {
          installations.updateControlCenterPort(port);
        }

        const url = `http://${canonicalHostname}:${port}/`;
        const runtime = runtimeFiles.publish({
          pid: process.pid,
          port,
          canonicalUrl: url,
          startedAtMs: Date.now(),
        });
        publishedRuntimeId = runtime.runtimeId;

        const autoOpen = options.autoOpen ?? process.env['SAPILUME_NO_AUTO_OPEN'] !== '1';
        if (autoOpen && settings.get(AUTO_OPEN_SETTING_KEY) === null) {
          try {
            const ticket = sessionBootstrap.issueOpenTicket(bootstrapCredential);
            if (!ticket) {
              throw new Error('WEB_BOOTSTRAP_CREDENTIAL_INVALID');
            }
            await platform.openBrowser(openTicketUrl(url, ticket));
            settings.set(AUTO_OPEN_SETTING_KEY, String(Date.now()));
          } catch {
            // Best-effort only: a missing browser must not take down an
            // already listening core. A later start retries.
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
    throw error;
  }
}
