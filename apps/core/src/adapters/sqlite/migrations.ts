import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SqliteDatabase } from './database.js';

const MIGRATION_NAME = /^(\d+)_[a-z0-9_]+\.sql$/;
const F1_SOURCE_PROJECT_EVIDENCE_SPANS_MIGRATION = '0018_f1_source_project_evidence_spans.sql';

/**
 * The released F0 desktop database marked the session-scoped Source shape as
 * v17, while the later v17 SQL files describe the turn-scoped shape. Normalize
 * only the missing nullable columns immediately before 0018, in its enclosing
 * transaction. This makes 0018 capable of reading both shipped predecessor
 * shapes without creating a second durable state or guessing a turn.
 */
function normalizeHistoricalV17SourceTurnColumns(db: SqliteDatabase): void {
  const columns = new Set(
    db.all<{ name: string }>("SELECT name FROM pragma_table_info('se_sources')")
      .map((column) => column.name),
  );
  const hasTurnId = columns.has('turn_id');
  const hasNativeTurnId = columns.has('native_turn_id');

  if (!hasTurnId && !hasNativeTurnId) {
    db.exec(`
      ALTER TABLE se_sources ADD COLUMN turn_id TEXT;
      ALTER TABLE se_sources ADD COLUMN native_turn_id TEXT;
    `);
    return;
  }
  if (hasTurnId !== hasNativeTurnId) {
    throw new Error('incompatible v17 se_sources shape: turn identity columns must be paired');
  }
}

/** Highest migration version this build ships; restore compatibility gate. */
export function highestAvailableMigrationVersion(migrationsDir: string): number {
  let highest = 0;
  for (const file of readdirSync(migrationsDir)) {
    const match = MIGRATION_NAME.exec(file);
    if (match?.[1] !== undefined) {
      highest = Math.max(highest, Number(match[1]));
    }
  }
  return highest;
}

/**
 * Forward-only, transactional raw SQL migrations. A failed migration rolls
 * back its transaction so core never serves a half-applied schema; already
 * applied versions are never re-run and out-of-order versions are rejected.
 */
export function runMigrations(db: SqliteDatabase, migrationsDir: string): number[] {  db.exec(`
    CREATE TABLE IF NOT EXISTS app_schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at_ms INTEGER NOT NULL
    )
  `);

  const appliedRows = db.all<{ version: number }>(
    'SELECT version FROM app_schema_migrations',
  );
  const applied = new Set(appliedRows.map((row) => row.version));
  let maxApplied = applied.size === 0 ? 0 : Math.max(...applied);

  const seenVersions = new Set<number>();
  const migrations = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .map((file) => {
      const match = MIGRATION_NAME.exec(file);
      if (!match || match[1] === undefined) {
        throw new Error(`invalid migration file name: ${file}`);
      }
      const version = Number(match[1]);
      if (seenVersions.has(version)) {
        throw new Error(`duplicate migration version: ${version}`);
      }
      seenVersions.add(version);
      return { file, version };
    })
    .sort((left, right) => left.version - right.version);

  const appliedNow: number[] = [];
  for (const { file, version } of migrations) {
    if (applied.has(version)) {
      continue;
    }
    if (version <= maxApplied) {
      throw new Error(`forward-only migration violation: ${file} (already at ${maxApplied})`);
    }
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    db.transaction(() => {
      if (file === F1_SOURCE_PROJECT_EVIDENCE_SPANS_MIGRATION) {
        normalizeHistoricalV17SourceTurnColumns(db);
      }
      db.exec(sql);
      db.run(
        'INSERT INTO app_schema_migrations (version, applied_at_ms) VALUES (?, ?)',
        version,
        Date.now(),
      );
    });
    appliedNow.push(version);
    applied.add(version);
    maxApplied = version;
  }
  return appliedNow;
}
