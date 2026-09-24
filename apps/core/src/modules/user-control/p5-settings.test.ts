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
  it('defaults P5 formation and decision support to disabled', () => {
    const fixture = settings();
    expect(fixture.settings.decisionSupportAllowed()).toBe(false);
    expect(fixture.settings.read()).toEqual({
      p5Enabled: false,
      p5Revision: 0,
      judgmentStandardFormationEnabled: false,
      judgmentStandardFormationRevision: 0,
      decisionSupportEnabled: false,
      decisionSupportRevision: 0,
      proactiveReviewEnabled: false,
      proactiveReviewRevision: 0,
      automaticSearchEnabled: false,
      automaticSearchRevision: 0,
      disabledReviewKinds: [],
      disabledReviewKindsRevision: 0,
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
      decisionSupportEnabled: false,
      decisionSupportRevision: 0,
      proactiveReviewEnabled: false,
      proactiveReviewRevision: 0,
      automaticSearchEnabled: false,
      automaticSearchRevision: 0,
      disabledReviewKinds: [],
      disabledReviewKindsRevision: 0,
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

  it('updates decision support with its own CAS revision without changing formation', () => {
    const fixture = settings();
    expect(
      fixture.settings.configure({
        p5Enabled: true,
        judgmentStandardFormationEnabled: false,
        expectedP5Revision: 0,
        expectedJudgmentStandardFormationRevision: 0,
        decisionSupportEnabled: true,
        expectedDecisionSupportRevision: 0,
      }),
    ).toMatchObject({
      decisionSupportEnabled: true,
      decisionSupportRevision: 1,
      judgmentStandardFormationEnabled: false,
      judgmentStandardFormationRevision: 0,
    });
    expect(() =>
      fixture.settings.configure({
        p5Enabled: true,
        judgmentStandardFormationEnabled: false,
        expectedP5Revision: 1,
        expectedJudgmentStandardFormationRevision: 1,
        decisionSupportEnabled: false,
        expectedDecisionSupportRevision: 0,
      }),
    ).toThrow(ConfigurationRevisionConflict);
    expect(fixture.settings.read().decisionSupportEnabled).toBe(true);
    expect(fixture.settings.decisionSupportAllowed()).toBe(true);
    fixture.settings.configure({
      p5Enabled: false,
      judgmentStandardFormationEnabled: false,
      expectedP5Revision: 1,
      expectedJudgmentStandardFormationRevision: 0,
    });
    expect(fixture.settings.decisionSupportAllowed()).toBe(false);
  });

  it('does not create redundant revisions when the submitted state is unchanged', () => {
    const fixture = settings();
    expect(
      fixture.settings.configure({
        p5Enabled: false,
        judgmentStandardFormationEnabled: false,
        expectedP5Revision: 0,
        expectedJudgmentStandardFormationRevision: 0,
        decisionSupportEnabled: false,
        expectedDecisionSupportRevision: 0,
      }),
    ).toMatchObject({ p5Revision: 0, judgmentStandardFormationRevision: 0, decisionSupportRevision: 0 });
  });

  it('persists disabled review kinds with their own CAS revision and rejects duplicates', () => {
    const fixture = settings();
    expect(
      fixture.settings.configure({
        p5Enabled: false,
        judgmentStandardFormationEnabled: false,
        expectedP5Revision: 0,
        expectedJudgmentStandardFormationRevision: 0,
        disabledReviewKinds: ['OUTCOME', 'CONTESTED'],
        expectedDisabledReviewKindsRevision: 0,
      }),
    ).toMatchObject({ disabledReviewKinds: ['CONTESTED', 'OUTCOME'], disabledReviewKindsRevision: 1 });
    expect(() =>
      fixture.settings.configure({
        p5Enabled: false,
        judgmentStandardFormationEnabled: false,
        expectedP5Revision: 0,
        expectedJudgmentStandardFormationRevision: 0,
        disabledReviewKinds: ['CONTESTED'],
        expectedDisabledReviewKindsRevision: 0,
      }),
    ).toThrow(ConfigurationRevisionConflict);
    expect(() =>
      fixture.settings.configure({
        p5Enabled: false,
        judgmentStandardFormationEnabled: false,
        expectedP5Revision: 0,
        expectedJudgmentStandardFormationRevision: 0,
        disabledReviewKinds: ['OUTCOME', 'OUTCOME'],
        expectedDisabledReviewKindsRevision: 1,
      }),
    ).toThrow();
  });

  it('keeps automatic search disabled until explicitly enabled through its own CAS revision', () => {
    const fixture = settings();
    expect(fixture.settings.read()).toMatchObject({ automaticSearchEnabled: false, automaticSearchRevision: 0 });
    expect(
      fixture.settings.configure({
        p5Enabled: true,
        judgmentStandardFormationEnabled: false,
        expectedP5Revision: 0,
        expectedJudgmentStandardFormationRevision: 0,
        automaticSearchEnabled: true,
        expectedAutomaticSearchRevision: 0,
      }),
    ).toMatchObject({ automaticSearchEnabled: true, automaticSearchRevision: 1 });
    expect(() =>
      fixture.settings.configure({
        p5Enabled: true,
        judgmentStandardFormationEnabled: false,
        expectedP5Revision: 1,
        expectedJudgmentStandardFormationRevision: 0,
        automaticSearchEnabled: false,
        expectedAutomaticSearchRevision: 0,
      }),
    ).toThrow(ConfigurationRevisionConflict);
    expect(fixture.settings.read().automaticSearchEnabled).toBe(true);
  });
});
