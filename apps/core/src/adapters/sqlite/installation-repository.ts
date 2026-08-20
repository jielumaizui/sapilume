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
  data_generation_id: string | null;
  active_pair_binding_id: string | null;
}

/** SQLite adapter for the platform/application installation record. */
export class SqliteInstallationRepository implements InstallationRepository {
  constructor(private readonly db: SqliteDatabase) {}

  get(): Installation | null {
    const row = this.db.get<InstallationRow>(
      'SELECT installation_id, control_center_port, created_at_ms, data_generation_id, active_pair_binding_id FROM app_installations',
    );
    return row
      ? {
          installationId: row.installation_id,
          controlCenterPort: row.control_center_port,
          createdAtMs: row.created_at_ms,
          dataGenerationId: row.data_generation_id,
          activePairBindingId: row.active_pair_binding_id,
        }
      : null;
  }

  create(controlCenterPort: number, installationId: string = randomUUID(), createdAtMs: number = Date.now()): Installation {
    if (!Number.isSafeInteger(createdAtMs) || createdAtMs < 0) throw new Error('INSTALLATION_CREATED_AT_INVALID');
    const installation: Installation = {
      installationId,
      controlCenterPort,
      createdAtMs,
      dataGenerationId: null,
      activePairBindingId: null,
    };
    this.db.run(
      'INSERT INTO app_installations (installation_id, control_center_port, created_at_ms) VALUES (?, ?, ?)',
      installation.installationId,
      installation.controlCenterPort,
      installation.createdAtMs,
    );
    return installation;
  }

  updateDevelopmentControlCenterPort(controlCenterPort: number): void {
    this.db.run('UPDATE app_installations SET control_center_port = ?', controlCenterPort);
  }

  bindActivePair(input: {
    installationId: string;
    controlCenterPort: number;
    dataGenerationId: string;
    activePairBindingId: string;
  }): void {
    const result = this.db.run(
      `UPDATE app_installations
       SET control_center_port = ?, data_generation_id = ?, active_pair_binding_id = ?
       WHERE installation_id = ? AND data_generation_id IS NULL AND active_pair_binding_id IS NULL`,
      input.controlCenterPort,
      input.dataGenerationId,
      input.activePairBindingId,
      input.installationId,
    );
    if (result.changes !== 1) {
      const current = this.get();
      if (current?.installationId === input.installationId
        && current.controlCenterPort === input.controlCenterPort
        && current.dataGenerationId === input.dataGenerationId
        && current.activePairBindingId === input.activePairBindingId) return;
      throw new Error('INSTALLATION_ACTIVE_PAIR_BINDING_TARGET_MISMATCH');
    }
  }

  assertActivePairBinding(input: {
    installationId: string;
    controlCenterPort: number;
    dataGenerationId: string;
    activePairBindingId: string;
  }): void {
    const current = this.get();
    if (current === null
      || current.installationId !== input.installationId
      || current.controlCenterPort !== input.controlCenterPort
      || current.dataGenerationId !== input.dataGenerationId
      || current.activePairBindingId !== input.activePairBindingId) {
      throw new Error('INSTALLATION_ACTIVE_PAIR_BINDING_MISMATCH');
    }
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
