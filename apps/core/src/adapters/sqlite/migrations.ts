import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SqliteDatabase } from './database.js';

const MIGRATION_NAME = /^(\d+)_[a-z0-9_]+\.sql$/;

/**
 * Forward-only, transactional raw SQL migrations. A failed migration rolls
 * back its transaction so core never serves a half-applied schema; already
 * applied versions are never re-run and out-of-order versions are rejected.
 */
export function runMigrations(db: SqliteDatabase, migrationsDir: string): number[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at_ms INTEGER NOT NULL
    )
  `);

  const appliedRows = db
    .prepare('SELECT version FROM app_schema_migrations')
    .all() as Array<{ version: number }>;
  const applied = new Set(appliedRows.map((row) => row.version));
  const maxApplied = applied.size === 0 ? 0 : Math.max(...applied);

  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();

  const appliedNow: number[] = [];
  for (const file of files) {
    const match = MIGRATION_NAME.exec(file);
    if (!match || match[1] === undefined) {
      throw new Error(`invalid migration file name: ${file}`);
    }
    const version = Number(match[1]);
    if (applied.has(version)) {
      continue;
    }
    if (version <= maxApplied) {
      throw new Error(`forward-only migration violation: ${file} (already at ${maxApplied})`);
    }
    const sql = readFileSync(join(migrationsDir, file), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO app_schema_migrations (version, applied_at_ms) VALUES (?, ?)').run(
        version,
        Date.now(),
      );
    })();
    appliedNow.push(version);
  }
  return appliedNow;
}
