import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { baselineReadModelPublication } from '../../composition/read-model-publication.js';
import { createGlobalReadModelsTestHarness } from '../../test-support/global-read-models-test-support.js';

const harness = createGlobalReadModelsTestHarness();
const { setupWithPublication, drainReadModels } = harness;
const hiveChanges = (count: number, dueAtMs = 20) =>
  Array.from({ length: count }, () => ({
    space: 'hive' as const,
    ownerKind: 'COGNITION',
    ownerObjectId: 'cognition-1',
    dueAtMs,
    createdAtMs: 20,
    summaryDelta: 0,
  }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(20);
});
afterEach(() => {
  vi.useRealTimers();
  harness.cleanup();
});

describe('baseline read-model projection recovery', () => {
  it.each([
    { label: 'baseline UUID token', persistedToken: '6f6f9a80-9d50-4cf0-9828-1b4f4efb9f69' },
    { label: 'syntactically valid rme1 token', persistedToken: 'rme1:123e4567-e89b-42d3-a456-426614174000:20:2001:0' },
    { label: 'malformed rme1-prefixed token', persistedToken: 'rme1:not-valid' },
  ])('treats a $label as opaque while preserving the lease fence and baseline reason', async ({ persistedToken }) => {
    const { database, store, maintenance } = await setupWithPublication(baselineReadModelPublication);
    await drainReadModels(maintenance, 20);
    store.recordOwnerChanges(hiveChanges(1_000));
    const claim = maintenance.claimDue(20, 1)[0]!;
    expect(
      database.run(
        `UPDATE app_projection_work_receipts SET claim_token = ?
         WHERE claim_token = ? AND status = 'processing'`,
        persistedToken,
        claim.claimToken,
      ).changes,
    ).toBe(1_000);

    const beforeLease = database.get(
      `SELECT status, attempt_count, last_error_code, lease_until_ms
       FROM app_projection_work_receipts WHERE claim_token = ? LIMIT 1`,
      persistedToken,
    );
    expect(maintenance.recoverExpiredClaims(claim.leaseUntilMs - 1)).toBe(0);
    expect(
      database.get(
        `SELECT status, attempt_count, last_error_code, lease_until_ms
         FROM app_projection_work_receipts WHERE claim_token = ? LIMIT 1`,
        persistedToken,
      ),
    ).toEqual(beforeLease);

    expect(maintenance.recoverExpiredClaims(claim.leaseUntilMs)).toBe(1_000);
    expect(
      database.get(
        `SELECT status, attempt_count, last_error_code, claim_token, lease_until_ms
         FROM app_projection_work_receipts
         WHERE projection_kind = 'HIVE' AND owner_watermark = 2`,
      ),
    ).toEqual({
      status: 'pending',
      attempt_count: 1,
      last_error_code: 'PROJECTION_LEASE_EXPIRED',
      claim_token: null,
      lease_until_ms: null,
    });
  });
});
