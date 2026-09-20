import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { ConfigurationRevisionConflict } from '../../application/configuration-store.js';
import { P5Settings } from './p5-settings.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);

function settings() {
  const database = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  runMigrations(database, defaultMigrationsDir);
  return { database, settings: new P5Settings(new SqliteConfigurationRepository(database)) };
}

describe('P5Settings', () => {
  it('defaults only the P5 master and judgment-standard formation switches to disabled', () => {
    expect(settings().settings.read()).toEqual({
      p5Enabled: false,
      p5Revision: 0,
      judgmentStandardFormationEnabled: false,
      judgmentStandardFormationRevision: 0,
    });
  });

  it('updates both current keys atomically with their existing configuration CAS revisions', () => {
    const fixture = settings();
    expect(
      fixture.settings.configure({
        p5Enabled: true,
        judgmentStandardFormationEnabled: true,
        expectedP5Revision: 0,
        expectedJudgmentStandardFormationRevision: 0,
      }),
    ).toEqual({
      p5Enabled: true,
      p5Revision: 1,
      judgmentStandardFormationEnabled: true,
      judgmentStandardFormationRevision: 1,
    });

    expect(() =>
      fixture.settings.configure({
        p5Enabled: false,
        judgmentStandardFormationEnabled: false,
        expectedP5Revision: 1,
        expectedJudgmentStandardFormationRevision: 0,
      }),
    ).toThrow(ConfigurationRevisionConflict);
    expect(fixture.settings.read()).toMatchObject({ p5Enabled: true, judgmentStandardFormationEnabled: true });
  });
});
