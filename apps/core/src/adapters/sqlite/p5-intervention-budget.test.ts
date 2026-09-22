import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteP5InterventionBudget } from './p5-intervention-budget.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

describe('UserControl intervention budget', () => {
  it('reserves once per session, rolling day, and rolling week in the Pack transaction', () => {
    const db = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
    runMigrations(db, defaultMigrationsDir);
    db.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
    const budget = new SqliteP5InterventionBudget(db);
    const base = {
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'install-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      packId: 'pack-1',
      blockId: 'a'.repeat(64),
      nowMs: 1_000_000_000,
    };
    expect(db.transaction(() => budget.reserve(base))).toBe(true);
    expect(db.transaction(() => budget.reserve(base))).toBe(true);
    expect(db.transaction(() => budget.reserve({ ...base, packId: 'pack-2', nativeSessionId: 'session-2' }))).toBe(false);
    expect(db.transaction(() => budget.reserve({ ...base, packId: 'pack-3', nativeSessionId: 'session-3', nowMs: base.nowMs + 2 * 86_400_000 }))).toBe(false);
    expect(db.transaction(() => budget.reserve({ ...base, packId: 'pack-4', nativeSessionId: 'session-1', nowMs: base.nowMs + 8 * 86_400_000 }))).toBe(false);
    expect(db.transaction(() => budget.reserve({ ...base, packId: 'pack-5', nativeSessionId: 'session-5', nowMs: base.nowMs + 8 * 86_400_000 }))).toBe(true);
    expect(db.get<{ count: number }>('SELECT COUNT(*) AS count FROM uc_p5_intervention_reservations')?.count).toBe(2);
  });

  it('rolls back a reservation if the enclosing Pack transaction fails', () => {
    const db = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
    runMigrations(db, defaultMigrationsDir);
    db.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
    const budget = new SqliteP5InterventionBudget(db);
    const input = {
      userId: 'user-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'install-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      packId: 'pack-1',
      blockId: 'a'.repeat(64),
      nowMs: 1_000_000_000,
    };
    expect(() =>
      db.transaction(() => {
        budget.reserve(input);
        throw new Error('Pack write failed');
      }),
    ).toThrow('Pack write failed');
    expect(db.get('SELECT 1 FROM uc_p5_intervention_reservations')).toBeUndefined();
  });

  it('charges each renewed review presentation against the same session and rolling-week budget', () => {
    const db = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
    runMigrations(db, defaultMigrationsDir);
    db.run("INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)");
    const budget = new SqliteP5InterventionBudget(db);
    const first = budget.reserveReview({ userId: 'user-1', sessionId: 'session-one', opportunityId: 'review-one', generation: 1, nowMs: 1_000_000_000 });
    const sameAttempt = budget.reserveReview({
      userId: 'user-1',
      sessionId: 'session-one',
      opportunityId: 'review-one',
      generation: 1,
      nowMs: 1_000_000_000,
    });
    const sameSession = budget.reserveReview({
      userId: 'user-1',
      sessionId: 'session-one',
      opportunityId: 'review-one',
      generation: 2,
      nowMs: 1_000_000_000 + 8 * 86_400_000,
    });
    const sameWeek = budget.reserveReview({
      userId: 'user-1',
      sessionId: 'session-two',
      opportunityId: 'review-one',
      generation: 2,
      nowMs: 1_000_000_000 + 6 * 86_400_000,
    });
    const nextWeek = budget.reserveReview({
      userId: 'user-1',
      sessionId: 'session-two',
      opportunityId: 'review-one',
      generation: 2,
      nowMs: 1_000_000_000 + 8 * 86_400_000,
    });
    expect(first.reserved).toBe(true);
    expect(sameAttempt.reserved).toBe(true);
    expect(sameSession.reserved).toBe(false);
    expect(sameWeek.reserved).toBe(false);
    expect(nextWeek.reserved).toBe(true);
    expect(db.get('SELECT COUNT(*) AS count FROM uc_p5_intervention_reservations')).toEqual({ count: 2 });
  });
});
