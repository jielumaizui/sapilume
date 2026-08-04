import { randomUUID } from 'node:crypto';
import type {
  Installation,
  InstallationRepository,
  SettingsRepository,
} from '../../composition/installation.js';
import type { SqliteDatabase } from './database.js';

interface InstallationRow {
  installation_id: string;
  control_center_port: number;
  created_at_ms: number;
}

/** SQLite adapter for the platform/application installation record. */
export class SqliteInstallationRepository implements InstallationRepository {
  constructor(private readonly db: SqliteDatabase) {}

  get(): Installation | null {
    const row = this.db.get<InstallationRow>(
      'SELECT installation_id, control_center_port, created_at_ms FROM app_installations',
    );
    return row
      ? {
          installationId: row.installation_id,
          controlCenterPort: row.control_center_port,
          createdAtMs: row.created_at_ms,
        }
      : null;
  }

  create(controlCenterPort: number, installationId: string = randomUUID()): Installation {
    const installation: Installation = {
      installationId,
      controlCenterPort,
      createdAtMs: Date.now(),
    };
    this.db.run(
      'INSERT INTO app_installations (installation_id, control_center_port, created_at_ms) VALUES (?, ?, ?)',
      installation.installationId,
      installation.controlCenterPort,
      installation.createdAtMs,
    );
    return installation;
  }

  updateControlCenterPort(controlCenterPort: number): void {
    this.db.run('UPDATE app_installations SET control_center_port = ?', controlCenterPort);
  }
}

/** SQLite adapter for app-level key/value settings. */
export class SqliteSettingsRepository implements SettingsRepository {
  constructor(private readonly db: SqliteDatabase) {}

  get(key: string): string | null {
    return (
      this.db.get<{ value: string }>('SELECT value FROM app_settings WHERE key = ?', key)?.value ??
      null
    );
  }

  set(key: string, value: string): void {
    this.db.run(
      `INSERT INTO app_settings (key, value, updated_at_ms) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
      key,
      value,
      Date.now(),
    );
  }
}
