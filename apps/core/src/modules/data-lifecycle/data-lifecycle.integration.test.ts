import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteDataLifecycleRepository } from '../../adapters/sqlite/data-lifecycle-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { DataLifecycle } from './data-lifecycle.js';

function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('expected operation to throw');
}

describe('DataLifecycle data use permissions', () => {
  let dir: string;
  let db: SqliteDatabase;
  let dataLifecycle: DataLifecycle;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-data-lifecycle-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('denies both F0 data uses by default', () => {
    expect(dataLifecycle.getPermissions()).toEqual([
      { useKind: 'NEW_CONVERSATION_CAPTURE', state: 'revoked', generation: 1 },
      { useKind: 'CONTEXT_DELIVERY', state: 'revoked', generation: 1 },
    ]);
    expect(dataLifecycle.checkEligibility('NEW_CONVERSATION_CAPTURE')).toEqual({
      eligible: false,
      generation: 1,
    });
    expect(dataLifecycle.checkEligibility('CONTEXT_DELIVERY')).toEqual({
      eligible: false,
      generation: 1,
    });
  });

  it('grants and revokes each use independently with its own generation', () => {
    const granted = dataLifecycle.grantUse('NEW_CONVERSATION_CAPTURE');
    expect(granted).toEqual({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      state: 'granted',
      generation: 2,
    });
    expect(dataLifecycle.checkEligibility('NEW_CONVERSATION_CAPTURE')).toEqual({
      eligible: true,
      generation: 2,
    });

    // The other use is untouched: independent state and generation.
    expect(dataLifecycle.checkEligibility('CONTEXT_DELIVERY')).toEqual({
      eligible: false,
      generation: 1,
    });

    const revoked = dataLifecycle.revokeUse('NEW_CONVERSATION_CAPTURE');
    expect(revoked).toEqual({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      state: 'revoked',
      generation: 3,
    });
    expect(dataLifecycle.checkEligibility('NEW_CONVERSATION_CAPTURE')).toEqual({
      eligible: false,
      generation: 3,
    });
  });

  it('covers all four capture/context combinations', () => {
    const expectCombination = (
      capture: { eligible: boolean; generation: number },
      context: { eligible: boolean; generation: number },
    ) => {
      expect(dataLifecycle.checkEligibility('NEW_CONVERSATION_CAPTURE')).toEqual(capture);
      expect(dataLifecycle.checkEligibility('CONTEXT_DELIVERY')).toEqual(context);
    };

    expectCombination({ eligible: false, generation: 1 }, { eligible: false, generation: 1 });

    dataLifecycle.grantUse('NEW_CONVERSATION_CAPTURE');
    expectCombination({ eligible: true, generation: 2 }, { eligible: false, generation: 1 });

    dataLifecycle.grantUse('CONTEXT_DELIVERY');
    expectCombination({ eligible: true, generation: 2 }, { eligible: true, generation: 2 });

    dataLifecycle.revokeUse('NEW_CONVERSATION_CAPTURE');
    expectCombination({ eligible: false, generation: 3 }, { eligible: true, generation: 2 });
  });

  it('treats repeated grants and revokes as idempotent without bumping the generation', () => {
    expect(dataLifecycle.grantUse('CONTEXT_DELIVERY').generation).toBe(2);
    expect(dataLifecycle.grantUse('CONTEXT_DELIVERY')).toEqual({
      useKind: 'CONTEXT_DELIVERY',
      state: 'granted',
      generation: 2,
    });
    expect(dataLifecycle.revokeUse('NEW_CONVERSATION_CAPTURE')).toEqual({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      state: 'revoked',
      generation: 1,
    });
  });

  it('applies revocation prospectively: new eligibility checks fail immediately', () => {
    dataLifecycle.grantUse('NEW_CONVERSATION_CAPTURE');
    const grantedEpoch = dataLifecycle.checkEligibility('NEW_CONVERSATION_CAPTURE');
    expect(grantedEpoch).toEqual({ eligible: true, generation: 2 });

    dataLifecycle.revokeUse('NEW_CONVERSATION_CAPTURE');

    // A consumer that snapshot the granted epoch can detect the revocation by
    // comparing generations; fresh checks are denied.
    const now = dataLifecycle.checkEligibility('NEW_CONVERSATION_CAPTURE');
    expect(now.eligible).toBe(false);
    expect(now.generation).toBeGreaterThan(grantedEpoch.generation);
  });

  it('persists permission state across repository reloads', () => {
    dataLifecycle.grantUse('CONTEXT_DELIVERY');

    const reloaded = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    expect(reloaded.checkEligibility('CONTEXT_DELIVERY')).toEqual({
      eligible: true,
      generation: 2,
    });
  });

  it('fails closed on a missing permission row instead of inventing a default', () => {
    db.run("DELETE FROM dl_data_use_permissions WHERE use_kind = 'CONTEXT_DELIVERY'");

    const reloaded = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    expect(thrownBy(() => reloaded.checkEligibility('CONTEXT_DELIVERY'))).toMatchObject({
      code: 'DATA_LIFECYCLE_STATE_CORRUPT',
    });
    expect(thrownBy(() => reloaded.getPermissions())).toMatchObject({
      code: 'DATA_LIFECYCLE_STATE_CORRUPT',
    });
    expect(thrownBy(() => reloaded.grantUse('CONTEXT_DELIVERY'))).toMatchObject({
      code: 'DATA_LIFECYCLE_STATE_CORRUPT',
    });
  });

  it('fails closed on an unknown persisted state', () => {
    db.exec('PRAGMA foreign_keys = OFF');
    db.run("ALTER TABLE dl_data_use_permissions RENAME TO dl_data_use_permissions_plain");
    db.exec(`
      CREATE TABLE dl_data_use_permissions (
        use_kind TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        generation INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      )
    `);
    db.run(
      `INSERT INTO dl_data_use_permissions (use_kind, state, generation, updated_at_ms)
       VALUES ('NEW_CONVERSATION_CAPTURE', 'sometimes', 1, 1),
              ('CONTEXT_DELIVERY', 'revoked', 1, 1)`,
    );

    const reloaded = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    expect(thrownBy(() => reloaded.checkEligibility('NEW_CONVERSATION_CAPTURE'))).toMatchObject({
      code: 'DATA_LIFECYCLE_STATE_CORRUPT',
    });
  });
});
