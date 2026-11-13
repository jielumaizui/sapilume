import { afterEach, describe, expect, it } from 'vitest';
import type { OwnerWorkClaim } from '../durable-work/owner-work-contract.js';
import { createGlobalReadModelsTestHarness } from '../../test-support/global-read-models-test-support.js';

const harness = createGlobalReadModelsTestHarness();
afterEach(harness.cleanup);

async function delayedHiveApply(platform: 'darwin' | 'win32') {
  const h = await (platform === 'darwin' ? harness.setup() : harness.setupWindows());
  await harness.drainReadModels(h.maintenance);
  const now = Date.now();
  h.store.recordOwnerChange({
    space: 'hive',
    ownerKind: 'COGNITION',
    ownerObjectId: 'cognition-1',
    dueAtMs: now,
    createdAtMs: now,
    summaryDelta: 0,
  });
  const lower = h.maintenance.claimDue(now, 1)[0]!;
  expect(h.database.get('SELECT projection_kind FROM app_projection_work_receipts WHERE claim_token = ?', lower.claimToken)).toEqual({
    projection_kind: 'HIVE',
  });
  expect(h.cognition.compareAndSwapHead('cognition-1', 'revision-1', 'revision-1', 'WITHDRAWN')).toBe(true);
  let higher: OwnerWorkClaim | undefined;
  // Keep real platform batch limits; complete any independently selected space.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const claim = h.maintenance.claimDue(Date.now(), 1)[0];
    if (claim === undefined) break;
    const row = h.database.get<{ projection_kind: string }>('SELECT projection_kind FROM app_projection_work_receipts WHERE claim_token = ?', claim.claimToken);
    if (row?.projection_kind === 'HIVE') {
      higher = claim;
      break;
    }
    await h.maintenance.executeClaim(claim, new AbortController().signal);
  }
  if (higher === undefined) throw new Error('Expected an actual higher Hive claim');
  expect(higher.claimToken).not.toBe(lower.claimToken);
  expect(h.hive.cell('cognition-1')).not.toBeNull();
  return { ...h, lower, higher };
}

for (const platform of ['darwin', 'win32'] as const) {
  describe(`Hive read cut through real SQLite and ${platform} publication`, () => {
    it('changes the display generation when a later actual apply cannot advance the applied watermark', async () => {
      const h = await delayedHiveApply(platform);
      const before = h.readModelStatus.status('hive');
      await h.maintenance.executeClaim(h.higher, new AbortController().signal);
      const after = h.readModelStatus.status('hive');
      expect(h.hive.cell('cognition-1')).toBeNull();
      expect(h.database.get('SELECT status FROM app_projection_work_receipts WHERE claim_token = ?', h.lower.claimToken)).toEqual({ status: 'processing' });
      expect(after.ownerWatermark).toBe(before.ownerWatermark);
      expect(after.latestWrittenOwnerWatermark).toBe(before.latestWrittenOwnerWatermark);
      expect(after.displayCacheGeneration).toBe(before.displayCacheGeneration + 1);
      expect(after.readiness).toBe('UPDATING');
      await h.maintenance.executeClaim(h.lower, new AbortController().signal);
      expect(h.readModelStatus.status('hive')).toMatchObject({
        ownerWatermark: after.latestWrittenOwnerWatermark,
        displayCacheGeneration: after.displayCacheGeneration + 1,
        readiness: 'CURRENT',
        backlogCount: 0,
      });
    });

    it('rolls actual cell apply, receipt, watermark and generation back together on epoch publication failure', async () => {
      const h = await delayedHiveApply(platform);
      const before = h.readModelStatus.status('hive');
      const cell = h.hive.cell('cognition-1');
      const receipts = h.database.all("SELECT * FROM app_projection_work_receipts WHERE projection_kind = 'HIVE' ORDER BY owner_watermark");
      h.database.run(`CREATE TEMP TRIGGER reject_hive_epoch BEFORE UPDATE OF epoch ON app_display_cache_epochs
        WHEN NEW.space_kind = 'HIVE' BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_HIVE_EPOCH_FAILURE'); END`);
      expect(() => h.maintenance.executeClaim(h.higher, new AbortController().signal)).toThrow('SYNTHETIC_HIVE_EPOCH_FAILURE');
      expect(h.hive.cell('cognition-1')).toEqual(cell);
      expect(h.readModelStatus.status('hive')).toEqual(before);
      expect(h.database.all("SELECT * FROM app_projection_work_receipts WHERE projection_kind = 'HIVE' ORDER BY owner_watermark")).toEqual(receipts);
      h.database.run('DROP TRIGGER reject_hive_epoch');
      await h.maintenance.executeClaim(h.higher, new AbortController().signal);
      expect(h.hive.cell('cognition-1')).toBeNull();
      expect(h.readModelStatus.status('hive').displayCacheGeneration).toBe(before.displayCacheGeneration + 1);
      expect(h.database.all('PRAGMA foreign_key_check')).toEqual([]);
    });
  });
}
