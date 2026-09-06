import { randomUUID } from 'node:crypto';
import {
  CONFIGURATION_HISTORY_PAGE_MAX,
  ConfigurationHistoryCursorInvalid,
  type ConfigurationHistoryPageRequest,
  ConfigurationRevisionConflict,
  type ConfigurationRevisionPage,
  type ConfigurationRevisionRecord,
  type ConfigurationStore,
  type StoredConfigurationValue,
} from '../../application/configuration-store.js';
import type { SqliteDatabase } from './database.js';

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
  row_id: number;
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

interface ConfigurationHistoryCursor {
  readonly version: 1;
  readonly key: string;
  readonly snapshotRowId: number;
  readonly beforeCreatedAtMs: number;
  readonly beforeRowId: number;
}

function decodeHistoryCursor(encoded: string, key: string): ConfigurationHistoryCursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      (parsed as Partial<ConfigurationHistoryCursor>).version !== 1 ||
      (parsed as Partial<ConfigurationHistoryCursor>).key !== key ||
      !Number.isSafeInteger((parsed as Partial<ConfigurationHistoryCursor>).snapshotRowId) ||
      !Number.isSafeInteger((parsed as Partial<ConfigurationHistoryCursor>).beforeCreatedAtMs) ||
      !Number.isSafeInteger((parsed as Partial<ConfigurationHistoryCursor>).beforeRowId)
    ) {
      throw new ConfigurationHistoryCursorInvalid();
    }
    const cursor = parsed as ConfigurationHistoryCursor;
    if (cursor.snapshotRowId < 1 || cursor.beforeCreatedAtMs < 0 || cursor.beforeRowId < 1 || cursor.beforeRowId > cursor.snapshotRowId) {
      throw new ConfigurationHistoryCursorInvalid();
    }
    return cursor;
  } catch (error) {
    if (error instanceof ConfigurationHistoryCursorInvalid) throw error;
    throw new ConfigurationHistoryCursorInvalid();
  }
}

function encodeHistoryCursor(cursor: ConfigurationHistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function revisionRecord(row: RevisionRow): ConfigurationRevisionRecord {
  return {
    revisionId: row.revision_id,
    key: row.key,
    valueJson: row.value_json,
    previousValueJson: row.previous_value_json,
    expectedRevision: row.expected_revision,
    appliedRevision: row.applied_revision,
    applyMode: row.apply_mode,
    result: row.result === 'applied' ? 'applied' : 'rejected',
    reasonCode: row.reason_code as ConfigurationRevisionRecord['reasonCode'],
    createdAtMs: row.created_at_ms,
  };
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
    const row = this.db.get<ValueRow>('SELECT value_json, revision, updated_at_ms FROM app_configuration_values WHERE key = ?', key);
    return row === undefined
      ? null
      : {
          valueJson: row.value_json.trim() === 'null' ? null : row.value_json,
          revision: row.revision,
          updatedAtMs: row.updated_at_ms,
        };
  }

  currentRevision(key: string): number {
    return this.readValue(key)?.revision ?? 0;
  }

  saveValue(input: { key: string; valueJson: string; expectedRevision: number; applyMode: string }): number {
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

  recordRejectedRevision(input: { key: string; expectedRevision: number; applyMode: string; reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT' }): void {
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

  listRevisions(key: string, input: ConfigurationHistoryPageRequest): ConfigurationRevisionPage {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > CONFIGURATION_HISTORY_PAGE_MAX) {
      throw new RangeError(`configuration history limit must be between 1 and ${CONFIGURATION_HISTORY_PAGE_MAX}`);
    }
    return this.db.transaction(() => {
      const cursor = input.cursor === null ? null : decodeHistoryCursor(input.cursor, key);
      const snapshotRowId =
        cursor?.snapshotRowId ??
        this.db.get<{ snapshot_row_id: number | null }>('SELECT max(rowid) AS snapshot_row_id FROM app_configuration_revisions WHERE key = ?', key)
          ?.snapshot_row_id ??
        null;
      if (snapshotRowId === null) return { revisions: [], nextCursor: null };

      const select = `SELECT rowid AS row_id, revision_id, key, value_json, expected_revision, applied_revision,
                             apply_mode, result, created_at_ms, previous_value_json, reason_code
                      FROM app_configuration_revisions
                      WHERE key = ? AND rowid <= ?`;
      const rows =
        cursor === null
          ? this.db.all<RevisionRow>(`${select} ORDER BY created_at_ms DESC, rowid DESC LIMIT ?`, key, snapshotRowId, input.limit + 1)
          : this.db.all<RevisionRow>(
              `${select} AND (created_at_ms < ? OR (created_at_ms = ? AND rowid < ?))
               ORDER BY created_at_ms DESC, rowid DESC LIMIT ?`,
              key,
              snapshotRowId,
              cursor.beforeCreatedAtMs,
              cursor.beforeCreatedAtMs,
              cursor.beforeRowId,
              input.limit + 1,
            );
      const pageRows = rows.slice(0, input.limit);
      const last = pageRows.at(-1);
      return {
        revisions: pageRows.map(revisionRecord),
        nextCursor:
          rows.length <= input.limit || last === undefined
            ? null
            : encodeHistoryCursor({
                version: 1,
                key,
                snapshotRowId,
                beforeCreatedAtMs: last.created_at_ms,
                beforeRowId: last.row_id,
              }),
      };
    });
  }
}
