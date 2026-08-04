import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SqliteDatabase } from './database.js';

const MIGRATION_NAME = /^(\d+)_[a-z0-9_]+\.sql$/;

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
