import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function databaseAtVersion46() {
  const directory = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir)
    .filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= 46)
    .sort())
    copyFileSync(join(defaultMigrationsDir, name), join(directory, name));
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  expect(runMigrations(database, directory)).toHaveLength(46);
  database.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
  database.run(
    `INSERT INTO uc_p5_intervention_reservations
     (reservation_id, user_id, session_key, pack_id, block_id, target, reserved_at_ms)
     VALUES ('reservation-old', 'user-1', ?, 'pack-old', ?, 'DECISION_SUPPORT_DELIVERY_V1', 100)`,
    'a'.repeat(64),
    'b'.repeat(64),
  );
  return database;
}

describe('migration 0047 P5 judgment review', () => {
  it('keeps existing shared budget facts and adds only the review owner tables', () => {
    const database = databaseAtVersion46();
    expect(runMigrations(database, defaultMigrationsDir)).toEqual([
      47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75,
    ]);
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
    expect(database.get('SELECT subject_id, target FROM uc_p5_intervention_reservations WHERE reservation_id = ?', 'reservation-old')).toEqual({
      subject_id: 'pack-old',
      target: 'DECISION_SUPPORT_DELIVERY_V1',
    });
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(
      database
        .all<{ name: string }>(
          `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN
       ('cg_judgment_review_opportunities', 'cg_judgment_review_findings', 'ct_p5_review_render_receipts') ORDER BY name`,
        )
        .map((row) => row.name),
    ).toEqual(['cg_judgment_review_findings', 'cg_judgment_review_opportunities', 'ct_p5_review_render_receipts']);
  });

  it('rolls back rebuilt owners and new tables together when publication fails', () => {
    const database = databaseAtVersion46();
    database.exec(`CREATE TEMP TRIGGER reject_schema_47 BEFORE UPDATE OF schema_version ON sl_schema_metadata
      WHEN NEW.schema_version = 47 BEGIN SELECT RAISE(ABORT, 'synthetic schema 47 failure'); END`);
    expect(() => runMigrations(database, defaultMigrationsDir)).toThrow('synthetic schema 47 failure');
    expect(database.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 46 });
    expect(database.get('SELECT pack_id FROM uc_p5_intervention_reservations WHERE reservation_id = ?', 'reservation-old')).toEqual({ pack_id: 'pack-old' });
    expect(database.get("SELECT name FROM sqlite_schema WHERE name = 'cg_judgment_review_opportunities'")).toBeUndefined();
    expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
  });
});
