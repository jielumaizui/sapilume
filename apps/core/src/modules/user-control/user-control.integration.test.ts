import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { runMigrations } from '../../adapters/sqlite/migrations.js';
import { SqliteUserControlRepository } from '../../adapters/sqlite/user-control-repository.js';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import { UserControl } from './user-control.js';

describe('UserControl', () => {
  let dir: string;
  let db: SqliteDatabase;
  const directories: string[] = [];
  const databases: SqliteDatabase[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-user-control-'));
    directories.push(dir);
    db = openDatabase(join(dir, 'test.db'), 5000);
    databases.push(db);
    runMigrations(db, defaultMigrationsDir);
  });

  afterEach(() => {
    runAllCleanups('UserControl fixture cleanup failed', [
      ...databases
        .splice(0)
        .reverse()
        .map((database) => () => database.close()),
      ...directories
        .splice(0)
        .reverse()
        .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
    ]);
  });

  it('creates and returns one complete authoritative local-user state', () => {
    const userControl = new UserControl(new SqliteUserControlRepository(db));

    const state = userControl.getState();

    expect(state).toEqual({
      userId: expect.any(String),
      locale: null,
      onboardingStep: 'bookmark',
    });
    expect(userControl.getState()).toEqual(state);
  });

  it('acknowledges the bookmark step through the canonical transition', () => {
    const userControl = new UserControl(new SqliteUserControlRepository(db));

    expect(userControl.acknowledgeBookmark()).toMatchObject({ onboardingStep: 'language' });
    expect(userControl.getState()).toMatchObject({ onboardingStep: 'language' });
  });

  it('completes onboarding by atomically persisting the confirmed locale', () => {
    const userControl = new UserControl(new SqliteUserControlRepository(db));
    userControl.acknowledgeBookmark();

    expect(userControl.completeOnboarding('en')).toMatchObject({
      locale: 'en',
      onboardingStep: 'done',
    });
    expect(userControl.getState()).toMatchObject({ locale: 'en', onboardingStep: 'done' });
  });

  it('restarts onboarding as a persisted domain transition', () => {
    const userControl = new UserControl(new SqliteUserControlRepository(db));
    userControl.acknowledgeBookmark();
    userControl.completeOnboarding('en');

    expect(userControl.restartOnboarding()).toMatchObject({
      locale: 'en',
      onboardingStep: 'bookmark',
    });
    const reloaded = new UserControl(new SqliteUserControlRepository(db));
    expect(reloaded.getState()).toMatchObject({ locale: 'en', onboardingStep: 'bookmark' });
  });

  it('chooses locale through a checked authoritative write', () => {
    const userControl = new UserControl(new SqliteUserControlRepository(db));

    expect(userControl.chooseLocale('zh')).toMatchObject({ locale: 'zh' });
    expect(userControl.getState()).toMatchObject({ locale: 'zh' });
  });

  it('rejects a corrupted multi-row store instead of using LIMIT 1', () => {
    db.exec('DROP INDEX uc_users_singleton');
    db.run(
      `INSERT INTO uc_users
         (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
       VALUES ('user-1', NULL, 'bookmark', 1, 1),
              ('user-2', NULL, 'bookmark', 1, 1)`,
    );

    const userControl = new UserControl(new SqliteUserControlRepository(db));
    expect(() => userControl.getState()).toThrowError(/missing or invalid/);
  });
});
