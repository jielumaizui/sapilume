import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from './database.js';
import { ConfigurationRevisionConflict } from '../../modules/source-evidence/source-evidence-contract.js';
import type {
  ConfigurationRevisionRecord,
  ConfigurationStore,
  StoredConfigurationValue,
} from '../../modules/source-evidence/source-evidence.js';

export { ConfigurationRevisionConflict };

class ConfigurationStateCorrupt extends Error {
  readonly code = 'CONFIGURATION_STATE_CORRUPT';

  constructor() {
    super('The authoritative configuration state is missing or invalid');
    this.name = 'ConfigurationStateCorrupt';
  }
}

interface ValueRow {
  value_json: string;
  revision: number;
  updated_at_ms: number;
}

interface RevisionRow {
  revision_id: string;
  key: string;
  value_json: string | null;
  expected_revision: number;
  applied_revision: number;
  apply_mode: string;
  result: string;
  previous_value_json: string | null;
  reason_code: string;
  created_at_ms: number;
}

/**
 * SQLite adapter for the typed ConfigurationCatalog storage (app_*). All
 * writes go through an owner typed command with an expected-revision CAS;
 * the value row and its revision receipt commit in one transaction.
 */
export class SqliteConfigurationRepository implements ConfigurationStore {
  constructor(private readonly db: SqliteDatabase) {}

  transact<T>(operation: () => T): T {
    return this.db.transaction(operation);
  }

  readValue(key: string): StoredConfigurationValue | null {
    const row = this.db.get<ValueRow>(
      'SELECT value_json, revision, updated_at_ms FROM app_configuration_values WHERE key = ?',
      key,
    );
    return row === undefined
      ? null
      : { valueJson: row.value_json, revision: row.revision, updatedAtMs: row.updated_at_ms };
  }

  currentRevision(key: string): number {
    return this.readValue(key)?.revision ?? 0;
  }

  saveValue(input: {
    key: string;
    valueJson: string;
    expectedRevision: number;
    applyMode: string;
  }): number {
    return this.db.transaction(() => {
      const current = this.readValue(input.key);
      const currentRevision = current?.revision ?? 0;
      if (currentRevision !== input.expectedRevision) {
        throw new ConfigurationRevisionConflict(input.key);
      }
      const nextRevision = currentRevision + 1;
      const now = Date.now();
      if (current === null) {
        const inserted = this.db.run(
          'INSERT INTO app_configuration_values (key, value_json, revision, updated_at_ms) VALUES (?, ?, ?, ?)',
          input.key,
          input.valueJson,
          nextRevision,
          now,
        );
        if (inserted.changes !== 1) {
          throw new ConfigurationStateCorrupt();
        }
      } else {
        const updated = this.db.run(
          'UPDATE app_configuration_values SET value_json = ?, revision = ?, updated_at_ms = ? WHERE key = ? AND revision = ?',
          input.valueJson,
          nextRevision,
          now,
          input.key,
          input.expectedRevision,
        );
        if (updated.changes !== 1) {
          throw new ConfigurationStateCorrupt();
        }
      }
      this.insertRevision({
        key: input.key,
        valueJson: input.valueJson,
        previousValueJson: current?.valueJson ?? null,
        expectedRevision: input.expectedRevision,
        appliedRevision: nextRevision,
        applyMode: input.applyMode,
        result: 'applied',
        reasonCode: 'APPLIED',
      });
      return nextRevision;
    });
  }

  resetValue(input: { key: string; expectedRevision: number; applyMode: string }): number {
    return this.db.transaction(() => {
      const current = this.readValue(input.key);
      const currentRevision = current?.revision ?? 0;
      if (currentRevision !== input.expectedRevision) {
        throw new ConfigurationRevisionConflict(input.key);
      }
      const nextRevision = currentRevision + 1;
      const now = Date.now();
      // The epoch row survives a reset as JSON null: "no override" at a new
      // revision, never a silent return to revision 0.
      const saved = this.db.run(
        `INSERT INTO app_configuration_values (key, value_json, revision, updated_at_ms)
         VALUES (?, 'null', ?, ?)
         ON CONFLICT (key) DO UPDATE SET
           value_json = 'null', revision = excluded.revision,
           updated_at_ms = excluded.updated_at_ms`,
        input.key,
        nextRevision,
        now,
      );
      if (saved.changes !== 1) {
        throw new ConfigurationStateCorrupt();
      }
      this.insertRevision({
        key: input.key,
        valueJson: null,
        previousValueJson: current?.valueJson ?? null,
        expectedRevision: input.expectedRevision,
        appliedRevision: nextRevision,
        applyMode: input.applyMode,
        result: 'applied',
        reasonCode: 'APPLIED',
      });
      return nextRevision;
    });
  }

  recordRejectedRevision(input: {
    key: string;
    expectedRevision: number;
    applyMode: string;
    reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT';
  }): void {
    this.insertRevision({
      key: input.key,
      valueJson: null,
      previousValueJson: this.readValue(input.key)?.valueJson ?? null,
      expectedRevision: input.expectedRevision,
      appliedRevision: this.currentRevision(input.key),
      applyMode: input.applyMode,
      result: 'rejected',
      reasonCode: input.reasonCode,
    });
  }

  private insertRevision(input: {
    key: string;
    valueJson: string | null;
    previousValueJson: string | null;
    expectedRevision: number;
    appliedRevision: number;
    applyMode: string;
    result: 'applied' | 'rejected';
    reasonCode: ConfigurationRevisionRecord['reasonCode'];
  }): void {
    const inserted = this.db.run(
      `INSERT INTO app_configuration_revisions
         (revision_id, key, value_json, expected_revision, applied_revision,
          apply_mode, result, created_at_ms, previous_value_json, reason_code)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(),
      input.key,
      input.valueJson,
      input.expectedRevision,
      input.appliedRevision,
      input.applyMode,
      input.result,
      Date.now(),
      input.previousValueJson,
      input.reasonCode,
    );
    if (inserted.changes !== 1) {
      throw new ConfigurationStateCorrupt();
    }
  }

  listRevisions(key: string): ConfigurationRevisionRecord[] {
    return this.db
      .all<RevisionRow>(
        `SELECT revision_id, key, value_json, expected_revision, applied_revision,
                apply_mode, result, created_at_ms, previous_value_json, reason_code
         FROM app_configuration_revisions WHERE key = ?
         ORDER BY created_at_ms, rowid`,
        key,
      )
      .map((row) => ({
        revisionId: row.revision_id,
        key: row.key,
        valueJson: row.value_json,
        previousValueJson: row.previous_value_json,
        expectedRevision: row.expected_revision,
        appliedRevision: row.applied_revision,
        applyMode: row.apply_mode,
        result: row.result === 'applied' ? ('applied' as const) : ('rejected' as const),
        reasonCode: row.reason_code as ConfigurationRevisionRecord['reasonCode'],
        createdAtMs: row.created_at_ms,
      }));
  }
}
