import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { ConfigurationRevisionConflict } from '../../application/configuration-store.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { EvolutionConfiguration } from '../evolution/evolution-configuration.js';
import { AUTONOMY_POLICY_KEY, AutonomyPolicy } from './autonomy-policy.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);
function fixture() {
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  runMigrations(db, defaultMigrationsDir);
  const store = new SqliteConfigurationRepository(db);
  return { db, policy: new AutonomyPolicy(store), settings: new EvolutionConfiguration(store) };
}

describe('UC autonomy choice and learning pause', () => {
  it('preserves validated use and budget through pause, reopen and a stale revision', () => {
    const f = fixture();
    expect(f.policy.readEffective()).toEqual({ mode: 'ARRANGE_ONLY', revision: 0, canLearn: false, canUseValidated: false, envelope: null });
    f.settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 8 });
    const revision = f.policy.readEffective().revision;
    f.policy.configure({ mode: 'LEARNING_PAUSED', expectedRevision: revision });
    expect(new AutonomyPolicy(new SqliteConfigurationRepository(f.db)).readEffective()).toEqual({
      mode: 'LEARNING_PAUSED',
      revision: revision + 1,
      canLearn: false,
      canUseValidated: true,
      envelope: null,
    });
    expect(f.settings.read()).toMatchObject({ remoteAttemptBudget: 8, canLearn: false, canUseValidated: true });
    expect(() => f.policy.configure({ mode: 'BOUNDED_AUTO', expectedRevision: revision })).toThrow(ConfigurationRevisionConflict);
    expect(f.policy.readEffective().mode).toBe('LEARNING_PAUSED');
    expect(f.db.get("SELECT 1 FROM app_configuration_values WHERE key = 'evolution.enabled'")).toBeUndefined();
  });

  it('does not turn an unselected validated-use choice on by entering pause', () => {
    const f = fixture();
    f.policy.configure({ mode: 'LEARNING_PAUSED', expectedRevision: 0 });
    expect(f.policy.readEffective()).toMatchObject({ canLearn: false, canUseValidated: false });
    f.settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 1 });
    f.settings.configure({ mode: 'ARRANGE_ONLY', remoteAttemptBudget: 1 });
    expect(f.policy.readEffective()).toMatchObject({ canLearn: false, canUseValidated: false });
  });

  it('cannot partly enable the policy when the original budget write fails', () => {
    const f = fixture();
    f.db.exec(`CREATE TRIGGER reject_budget BEFORE INSERT ON app_configuration_values
      WHEN NEW.key = 'evolution.remote_attempt_budget' BEGIN SELECT RAISE(ABORT, 'budget rejected'); END`);
    expect(() => f.settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 8 })).toThrow('budget rejected');
    expect(f.policy.readEffective().revision).toBe(0);
    expect(f.db.get('SELECT 1 FROM app_configuration_values WHERE key = ?', AUTONOMY_POLICY_KEY)).toBeUndefined();
  });
});
