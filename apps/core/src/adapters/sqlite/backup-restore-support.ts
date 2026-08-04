import type { SqliteDatabase } from './database.js';

/**
 * SQL side of encrypted backup/restore (F0-10). All backup/restore SQL lives
 * here so the composition layer never writes statements.
 *
 * Merge policy when the current database is still readable:
 * - DataUsePermission rows: the CURRENT database wins. A backup never
 *   silently re-grants or re-revokes a data use.
 * - DeletionGeneration: per target keep the maximum; a backup must not lower
 *   a known deletion barrier.
 * - DeletionTombstones: union by id; known deletes survive a restore.
 * - Installation, settings and web sessions are machine-local truth: the
 *   CURRENT database replaces the staged rows (the session that drives the
 *   restore keeps working after the switch).
 * Everything else (projects, bindings, evidence, inbox, jobs, runtime and
 * support tables) comes from the backup. That includes the activity log and
 * needs-attention items: post-backup log entries are superseded and a
 * dismissed attention item may reappear — both are diagnostic views, never
 * business truth.
 */

export interface BackupInventoryCounts {
  projects: number;
  sources: number;
  sourceRevisions: number;
  pendingInboxEvents: number;
  deletionTombstones: number;
}

function countOf(db: SqliteDatabase, sql: string): number {
  return db.get<{ n: number }>(sql)?.n ?? 0;
}

/** Content inventory recorded in the manifest and shown on restore preview. */
export function readBackupInventory(db: SqliteDatabase): BackupInventoryCounts {
  return {
    projects: countOf(db, 'SELECT COUNT(*) AS n FROM uc_projects'),
    sources: countOf(db, 'SELECT COUNT(*) AS n FROM se_sources'),
    sourceRevisions: countOf(db, 'SELECT COUNT(*) AS n FROM se_source_revisions'),
    pendingInboxEvents: countOf(
      db,
      "SELECT COUNT(*) AS n FROM lag_connector_inbox WHERE status = 'accepted'",
    ),
    deletionTombstones: countOf(db, 'SELECT COUNT(*) AS n FROM dl_deletion_tombstones'),
  };
}

export function maxAppliedMigrationVersion(db: SqliteDatabase): number {
  return db.get<{ v: number | null }>('SELECT MAX(version) AS v FROM app_schema_migrations')?.v ?? 0;
}

/** Full integrity check of a database (used on staged snapshots). */
export function databaseIntegrityOk(db: SqliteDatabase): boolean {
  const rows = db.all<{ integrity_check: string }>('PRAGMA integrity_check');
  return rows.length === 1 && rows[0]?.integrity_check === 'ok';
}

/** WAL checkpoint (TRUNCATE) so a database becomes a single self-contained file. */
export function checkpointTruncate(db: SqliteDatabase): void {
  db.pragmaValue('wal_checkpoint(TRUNCATE)');
}

/**
 * Light readability probe over exactly the tables the merge reads. Used to
 * distinguish "current database is unreadable" (restore needs the explicit
 * old-data confirmation) from a genuine merge failure (a bug, rethrown).
 */
export function databaseReadable(db: SqliteDatabase): boolean {
  try {
    db.get('SELECT COUNT(*) AS n FROM dl_data_use_permissions');
    db.get('SELECT COUNT(*) AS n FROM dl_deletion_generations');
    db.get('SELECT COUNT(*) AS n FROM dl_deletion_tombstones');
    db.get('SELECT COUNT(*) AS n FROM app_installations');
    db.get('SELECT COUNT(*) AS n FROM app_settings');
    db.get('SELECT COUNT(*) AS n FROM app_web_sessions');
    return true;
  } catch {
    return false;
  }
}

interface PermissionRow {
  use_kind: string;
  state: string;
  generation: number;
  updated_at_ms: number;
}

interface DeletionGenerationRow {
  target_type: string;
  target_key: string;
  generation: number;
  updated_at_ms: number;
}

interface TombstoneRow {
  tombstone_id: string;
  target_type: string;
  target_key: string;
  generation: number;
  source_generation: number;
  created_at_ms: number;
}

interface InstallationRow {
  installation_id: string;
  control_center_port: number;
  created_at_ms: number;
}

interface SettingRow {
  key: string;
  value: string;
  updated_at_ms: number;
}

interface WebSessionRow {
  session_id: string;
  secret_hash: string;
  csrf_token_hash: string;
  created_at_ms: number;
  expires_at_ms: number;
  last_seen_at_ms: number;
}

/** Merges current safety/machine state into the staged database atomically. */
export function mergeCurrentSafetyStateIntoStaging(
  current: SqliteDatabase,
  staging: SqliteDatabase,
): void {
  const permissions = current.all<PermissionRow>(
    'SELECT use_kind, state, generation, updated_at_ms FROM dl_data_use_permissions',
  );
  const generations = current.all<DeletionGenerationRow>(
    'SELECT target_type, target_key, generation, updated_at_ms FROM dl_deletion_generations',
  );
  const tombstones = current.all<TombstoneRow>(
    'SELECT tombstone_id, target_type, target_key, generation, source_generation, created_at_ms FROM dl_deletion_tombstones',
  );
  const installations = current.all<InstallationRow>(
    'SELECT installation_id, control_center_port, created_at_ms FROM app_installations',
  );
  const settings = current.all<SettingRow>('SELECT key, value, updated_at_ms FROM app_settings');
  const webSessions = current.all<WebSessionRow>(
    'SELECT session_id, secret_hash, csrf_token_hash, created_at_ms, expires_at_ms, last_seen_at_ms FROM app_web_sessions',
  );

  staging.transaction(() => {
    for (const row of permissions) {
      staging.run(
        `INSERT INTO dl_data_use_permissions (use_kind, state, generation, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (use_kind) DO UPDATE SET
           state = excluded.state,
           generation = excluded.generation,
           updated_at_ms = excluded.updated_at_ms`,
        row.use_kind,
        row.state,
        row.generation,
        row.updated_at_ms,
      );
    }
    for (const row of generations) {
      staging.run(
        `INSERT INTO dl_deletion_generations (target_type, target_key, generation, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (target_type, target_key) DO UPDATE SET
           generation = MAX(dl_deletion_generations.generation, excluded.generation),
           updated_at_ms = MAX(dl_deletion_generations.updated_at_ms, excluded.updated_at_ms)`,
        row.target_type,
        row.target_key,
        row.generation,
        row.updated_at_ms,
      );
    }
    for (const row of tombstones) {
      staging.run(
        `INSERT OR IGNORE INTO dl_deletion_tombstones
           (tombstone_id, target_type, target_key, generation, source_generation, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
        row.tombstone_id,
        row.target_type,
        row.target_key,
        row.generation,
        row.source_generation,
        row.created_at_ms,
      );
    }
    staging.run('DELETE FROM app_installations');
    for (const row of installations) {
      staging.run(
        'INSERT INTO app_installations (installation_id, control_center_port, created_at_ms) VALUES (?, ?, ?)',
        row.installation_id,
        row.control_center_port,
        row.created_at_ms,
      );
    }
    for (const row of settings) {
      staging.run(
        `INSERT INTO app_settings (key, value, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
        row.key,
        row.value,
        row.updated_at_ms,
      );
    }
    staging.run('DELETE FROM app_web_sessions');
    for (const row of webSessions) {
      staging.run(
        `INSERT INTO app_web_sessions
           (session_id, secret_hash, csrf_token_hash, created_at_ms, expires_at_ms, last_seen_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
        row.session_id,
        row.secret_hash,
        row.csrf_token_hash,
        row.created_at_ms,
        row.expires_at_ms,
        row.last_seen_at_ms,
      );
    }
  });
}

/**
 * Unreadable-current-database path: the backup's own permission state must
 * never take effect (default deny), and the generation bump guarantees any
 * acceptance recorded against a pre-restore epoch stays inert.
 */
export function forceDefaultDenyPermissions(staging: SqliteDatabase, nowMs: number): void {
  staging.run(
    "UPDATE dl_data_use_permissions SET state = 'revoked', generation = generation + 1, updated_at_ms = ?",
    nowMs,
  );
}
