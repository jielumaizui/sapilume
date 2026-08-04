import { join } from 'node:path';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import {
  buildControlCenterServer,
  type ControlCenterServerOptions,
} from '../adapters/loopback-http/server.js';
import { config } from '../config.js';
import { MacosPlatformAdapter } from '../platform/macos-platform.js';
import type { PlatformAdapter } from '../platform/platform-adapter.js';
import { UserControl, UserControlRepository } from '../modules/user-control/user-control.js';
import { InstallationStore, SettingsStore } from './installation.js';
import { defaultControlCenterUiDir, defaultMigrationsDir } from './paths.js';
import { WebSessionStore } from './web-sessions.js';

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
  db: SqliteDatabase;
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
  const dataDir = options.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? platform.defaultDataDir();
  const db = openDatabase(join(dataDir, 'sapilume.db'), config.sqliteBusyTimeoutMs.value);
  runMigrations(db, options.migrationsDir ?? defaultMigrationsDir);

  const installations = new InstallationStore(db);
  const settings = new SettingsStore(db);
  const sessions = new WebSessionStore(db, config.webSessionTtlMs.value);
  const userControl = new UserControl(new UserControlRepository(db));

  const envPort = process.env['SAPILUME_PORT'];
  const explicitPort = options.port ?? (envPort ? Number(envPort) : undefined);
  if (
    explicitPort !== undefined &&
    (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535)
  ) {
    throw new ControlCenterPortInvalid(explicitPort);
  }
  const existing = installations.get();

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

  const serverOptions: Omit<ControlCenterServerOptions, 'port'> = {
    host: '127.0.0.1',
    sessions,
    userControl,
    uiDir: options.uiDir ?? process.env['SAPILUME_UI_DIR'] ?? defaultControlCenterUiDir,
    cookieName: config.webSessionCookieName.value,
    sessionTtlMs: config.webSessionTtlMs.value,
  };

  for (const port of candidatePorts) {
    const app = buildControlCenterServer({ ...serverOptions, port });
    try {
      await app.listen({ host: '127.0.0.1', port });
    } catch (error) {
      await app.close().catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        continue;
      }
      throw error;
    }

    if (!installations.get()) {
      installations.create(port);
    }

    const url = `http://127.0.0.1:${port}/`;
    const autoOpen = options.autoOpen ?? process.env['SAPILUME_NO_AUTO_OPEN'] !== '1';
    if (autoOpen && settings.get(AUTO_OPEN_SETTING_KEY) === null) {
      try {
        await platform.openBrowser(url);
        settings.set(AUTO_OPEN_SETTING_KEY, String(Date.now()));
      } catch {
        // Best-effort only: a missing browser must not take down an already
        // listening core. The marker stays unset so a later start retries.
      }
    }

    return {
      url,
      port,
      dataDir,
      db,
      close: async () => {
        await app.close();
        db.close();
      },
    };
  }

  throw new ControlCenterPortConflict(candidatePorts);
}
