import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { ActivityLog } from './activity-log.js';

let dir: string | null = null;
let db: SqliteDatabase | null = null;

afterEach(() => {
  if (db?.isOpen) {
    db.close();
  }
  if (dir !== null) {
    rmSync(dir, { recursive: true, force: true });
  }
  db = null;
  dir = null;
});

describe('ActivityLog', () => {
  it('rolls back its insert when bounded pruning fails', () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-activity-log-'));
    const database = openDatabase(join(dir, 'test.db'), 5000);
    db = database;
    runMigrations(database, defaultMigrationsDir);
    database.transaction(() => {
      for (let index = 0; index < 1000; index += 1) {
        database.run(
          `INSERT INTO app_activity_log
             (entry_id, kind, object_type, object_id, summary, created_at_ms)
           VALUES (?, 'seed', 'test', ?, 'seed', ?)`,
          `entry-${index}`,
          String(index),
          index,
        );
      }
    });
    database.exec(`
      CREATE TRIGGER reject_activity_prune
      BEFORE DELETE ON app_activity_log
      BEGIN
        SELECT RAISE(ABORT, 'prune rejected');
      END
    `);

    expect(() => new ActivityLog(database).record('new', 'test', 'new', 'new')).toThrow(
      /prune rejected/,
    );
    expect(database.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_activity_log')?.n).toBe(1000);
    expect(database.get("SELECT 1 FROM app_activity_log WHERE kind = 'new'")).toBeUndefined();
  });
});
