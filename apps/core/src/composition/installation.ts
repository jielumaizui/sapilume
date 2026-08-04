import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';

export interface Installation {
  installationId: string;
  controlCenterPort: number;
  createdAtMs: number;
}

interface InstallationRow {
  installation_id: string;
  control_center_port: number;
  created_at_ms: number;
}

/**
 * Platform/application-owned installation record. Exactly one row per data
 * directory; it pins the stable Control Center port so a bookmarked address
 * survives restarts.
 */
export class InstallationStore {
  constructor(private readonly db: SqliteDatabase) {}

  get(): Installation | null {
    const row = this.db
      .prepare('SELECT installation_id, control_center_port, created_at_ms FROM app_installations')
      .get() as InstallationRow | undefined;
    if (!row) {
      return null;
    }
    return {
      installationId: row.installation_id,
      controlCenterPort: row.control_center_port,
      createdAtMs: row.created_at_ms,
    };
  }

  create(controlCenterPort: number): Installation {
    const installation: Installation = {
      installationId: randomUUID(),
      controlCenterPort,
      createdAtMs: Date.now(),
    };
    this.db
      .prepare(
        'INSERT INTO app_installations (installation_id, control_center_port, created_at_ms) VALUES (?, ?, ?)',
      )
      .run(installation.installationId, installation.controlCenterPort, installation.createdAtMs);
    return installation;
  }
}

/** App-level key/value settings (e.g. the auto-open-once marker). */
export class SettingsStore {
  constructor(private readonly db: SqliteDatabase) {}

  get(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  set(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(key, value, Date.now());
  }
}
