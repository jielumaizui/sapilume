import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { ActivityLog } from './activity-log.js';
import { productionResourceCleanupPolicy } from './resource-cleanup.js';
import { recordActivityAfterCommit, type ActivitySupportProjection } from './activity-log-support.js';

let dir: string | null = null;
let db: SqliteDatabase | null = null;

afterEach(() => {
  productionResourceCleanupPolicy.run('activity log fixture cleanup failed', [
    () => {
      if (db?.isOpen) db.close();
    },
    () => {
      if (dir !== null) rmSync(dir, { recursive: true, force: true });
    },
  ]);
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

    expect(() => new ActivityLog(database).record('new', 'test', 'new', 'new')).toThrow(/prune rejected/);
    expect(database.get<{ n: number }>('SELECT COUNT(*) AS n FROM app_activity_log')?.n).toBe(1000);
    expect(database.get("SELECT 1 FROM app_activity_log WHERE kind = 'new'")).toBeUndefined();
  });
});

describe('post-commit activity support', () => {
  it('starts the support transaction in a later timer turn', async () => {
    const record = vi.fn();
    const projection = {
      transaction: <T>(operation: () => T) => operation(),
      activityLog: { record },
      needsAttention: { resolveFor: vi.fn(), open: vi.fn() },
    } as unknown as ActivitySupportProjection;

    const pending = recordActivityAfterCommit(projection, 'IMPORTED', 'source', 'source-1', 'imported');
    expect(record).not.toHaveBeenCalled();
    await pending;
    expect(record).toHaveBeenCalledWith('IMPORTED', 'source', 'source-1', 'imported');
  });

  it('does not turn a committed command into a rejected response when support persistence fails', async () => {
    const supportFailure = new Error('activity unavailable');
    const open = vi.fn();
    const projection = {
      transaction: <T>(operation: () => T) => operation(),
      activityLog: {
        record: () => {
          throw supportFailure;
        },
      },
      needsAttention: { resolveFor: vi.fn(), open },
    } as unknown as ActivitySupportProjection;

    await expect(recordActivityAfterCommit(projection, 'IMPORTED', 'source', 'source-1', 'imported')).resolves.toMatchObject({
      warning: 'ACTIVITY_LOG_WRITE_FAILED',
      reportingFailure: null,
    });
    expect(open).toHaveBeenCalledWith('ACTIVITY_LOG_WRITE_FAILED', 'IMPORTED', 'IMPORTED support record failed with Error');
  });
});
