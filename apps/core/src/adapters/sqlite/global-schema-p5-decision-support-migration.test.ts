import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function databaseAtVersion44() {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= 44)
    .sort()) {
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  }
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, directory)).toHaveLength(44);
  return database;
}

describe('migration 0045 P5 decision support owner boundaries', () => {
  it('adds only the UserControl reservation and Context Pack/render tables with constrained identities', () => {
    const database = databaseAtVersion44();
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    expect(
      database
        .all<{ name: string }>(
          `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN
       ('uc_p5_intervention_reservations', 'ct_p5_decision_frames', 'ct_p5_render_receipts') ORDER BY name`,
        )
        .map(({ name }) => name),
    ).toEqual(['ct_p5_decision_frames', 'ct_p5_render_receipts', 'uc_p5_intervention_reservations']);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    expect(() =>
      database.run(
        `INSERT INTO uc_p5_intervention_reservations
       (reservation_id,user_id,session_key,pack_id,block_id,target,reserved_at_ms)
       VALUES ('bad','user-1',?,'pack','block-1', 'NUDGE',1)`,
        'a'.repeat(64),
      ),
    ).toThrow();
    expect(database.get('SELECT COUNT(*) AS count FROM uc_p5_intervention_reservations')).toEqual({ count: 0 });
  });

  it('rolls back all three tables when schema publication fails', () => {
    const database = databaseAtVersion44();
    database.exec(`CREATE TEMP TRIGGER reject_schema_45 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 45 BEGIN SELECT RAISE(ABORT, 'synthetic schema 45 failure'); END`);
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic schema 45 failure');
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 44 });
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'ct_p5_decision_frames'")).toBeUndefined();
  });
});
