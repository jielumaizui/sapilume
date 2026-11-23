import { copyFileSync, readdirSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import {
  createGlobalSchemaTestHarness,
  defaultMigrationsDir,
  join,
  READ_MODEL_FIRST_UNFINISHED_SQL,
  ReadModelStore,
  runMigrations,
} from '../../test-support/global-schema-test-support.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

it('atomically replaces only the unfinished lookup index and preserves failed, leased, scheduled and completed receipts', () => {
  const migrations = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 72)) {
    copyFileSync(join(defaultMigrationsDir, name), join(migrations, name));
  }
  const receiptMigrations = harness.temporaryDirectory();
  for (const name of readdirSync(defaultMigrationsDir).filter((name) => /^\d{4}_.+\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 73)) {
    copyFileSync(join(defaultMigrationsDir, name), join(receiptMigrations, name));
  }
  const path = join(harness.temporaryDirectory(), 'receipts.db');
  const db = harness.databaseAt(path);
  expect(runMigrations(db, migrations)).toHaveLength(72);
  const store = new ReadModelStore(db);
  const limits = { sources: 1, workshop: 1, hive: 1, garden: 1 };
  const now = Date.now();
  const ids = store.recordOwnerChanges(
    ['failed', 'leased', 'done', 'pending'].map((ownerObjectId) => ({
      space: 'sources' as const,
      ownerKind: 'SOURCE',
      ownerObjectId,
      dueAtMs: now,
      createdAtMs: now,
      summaryDelta: 0,
    })),
  );
  const failed = store.claimDue(now, limits, 100)!;
  expect(failed.receipts.map((receipt) => receipt.receiptId)).toEqual([ids[0]]);
  store.failBatchTerminal(failed, 'SYNTHETIC_PROJECTION_FAILURE');
  const leased = store.claimDue(now, limits, 100)!;
  expect(leased.receipts.map((receipt) => receipt.receiptId)).toEqual([ids[1]]);
  const completed = store.claimDue(now, limits, 100)!;
  store.completeBatch(completed, now, () => undefined);
  const future = store.recordOwnerChange({
    space: 'hive',
    ownerKind: 'COGNITION',
    ownerObjectId: 'future',
    dueAtMs: now + 1_000,
    createdAtMs: now,
    summaryDelta: 0,
  });
  const rows = () => db.all('SELECT * FROM app_projection_work_receipts ORDER BY projection_kind, receipt_id');
  const watermarks = () => db.all('SELECT * FROM app_projection_watermarks ORDER BY projection_kind');
  const otherSchema = () => db.all("SELECT type,name,sql FROM sqlite_schema WHERE name <> 'app_projection_work_watermark' ORDER BY type,name");
  const originalRows = rows();
  const originalWatermarks = watermarks();
  const originalSchema = otherSchema();
  const originalIndex = db.get("SELECT sql FROM sqlite_schema WHERE name='app_projection_work_watermark'");
  db.exec(`CREATE TRIGGER reject_receipt_index BEFORE UPDATE OF schema_version ON sl_schema_metadata
    WHEN NEW.schema_version=73 BEGIN SELECT RAISE(ABORT,'synthetic receipt index failure'); END`);
  expect(() => runMigrations(db, receiptMigrations)).toThrow('synthetic receipt index failure');
  expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 72 });
  expect(db.get("SELECT sql FROM sqlite_schema WHERE name='app_projection_work_watermark'")).toEqual(originalIndex);
  expect(rows()).toEqual(originalRows);
  expect(watermarks()).toEqual(originalWatermarks);
  db.exec('DROP TRIGGER reject_receipt_index');

  expect(runMigrations(db, receiptMigrations)).toEqual([73]);
  expect(rows()).toEqual(originalRows);
  expect(watermarks()).toEqual(originalWatermarks);
  expect(otherSchema()).toEqual(originalSchema);
  expect(
    db.all<{ name: string; partial: number }>("PRAGMA index_list('app_projection_work_receipts')").find((row) => row.name === 'app_projection_work_watermark')
      ?.partial,
  ).toBe(1);
  const first = (space: string, after: number) => db.get<{ owner_watermark: number }>(READ_MODEL_FIRST_UNFINISHED_SQL, space, after)?.owner_watermark;
  expect(first('SOURCES', 0)).toBe(failed.receipts[0]!.ownerWatermark);
  expect(first('SOURCES', failed.receipts[0]!.ownerWatermark)).toBe(leased.receipts[0]!.ownerWatermark);
  expect(first('SOURCES', leased.receipts[0]!.ownerWatermark)).toBe(completed.receipts[0]!.ownerWatermark + 1);
  expect(store.recoverExpiredClaims(now + 99, 3)).toBe(0);
  expect(store.recoverExpiredClaims(now + 100, 3)).toBe(1);
  for (let index = 0; index < 2; index += 1) {
    const claim = store.claimDue(now + 100, limits, 100)!;
    expect(claim.receipts[0]!.space).toBe('sources');
    store.completeBatch(claim, now + 100, () => undefined);
  }
  expect(db.get("SELECT readiness, owner_watermark FROM app_projection_watermarks WHERE projection_kind='SOURCES'")).toEqual({
    readiness: 'FAILED',
    owner_watermark: failed.receipts[0]!.ownerWatermark - 1,
  });
  expect(store.claimDue(now + 999, limits, 100)).toBeNull();
  const scheduled = store.claimDue(now + 1_000, limits, 100)!;
  expect(scheduled.receipts.map((receipt) => receipt.receiptId)).toEqual([future]);
  expect(() =>
    store.completeBatch(scheduled, now + 1_000, () => {
      throw new Error('synthetic apply failure');
    }),
  ).toThrow('synthetic apply failure');
  expect(first('HIVE', 0)).toBe(scheduled.receipts[0]!.ownerWatermark);
  store.completeBatch(scheduled, now + 1_000, () => undefined);
  expect(first('HIVE', 0)).toBeUndefined();
  expect(db.get('SELECT count(*) AS count FROM app_projection_work_receipts')).toEqual({ count: originalRows.length });
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  db.close();
  const reopened = harness.databaseAt(path);
  expect(runMigrations(reopened, receiptMigrations)).toEqual([]);
  expect(reopened.get(READ_MODEL_FIRST_UNFINISHED_SQL, 'SOURCES', 0)).toEqual({ owner_watermark: failed.receipts[0]!.ownerWatermark });
});
