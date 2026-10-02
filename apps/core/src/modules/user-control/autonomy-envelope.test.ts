import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { ConfigurationRevisionConflict } from '../../application/configuration-store.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { EvolutionConfiguration } from '../evolution/evolution-configuration.js';
import { AutonomyPolicy } from './autonomy-policy.js';
import { AutonomyEnvelopeSchema, AUTONOMY_RECOMMENDED_BUDGET, autonomySourceSelected } from './autonomy-envelope.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);
const selected = () =>
  AutonomyEnvelopeSchema.parse({
    version: 'autonomy-envelope-v1',
    sourceScope: { kind: 'SOURCE_SET', sourceIds: ['source-a'] },
    agentRegistrationIds: ['codex-a'],
    models: [{ role: 'LLM', profileId: 'llm-a', generation: 2, purposes: ['CAPABILITY_BUILD', 'PROBLEM_ANALYSIS'] }],
    capabilityLearning: true,
    useQualifiedCapabilities: true,
    automaticActivation: true,
    publicSearchAuthorization: null,
    ...AUTONOMY_RECOMMENDED_BUDGET,
  });
function fixture() {
  const db = harness.databaseAt(join(harness.temporaryDirectory(), 'sapilume.db'));
  runMigrations(db, defaultMigrationsDir);
  const store = new SqliteConfigurationRepository(db);
  return { db, store, policy: new AutonomyPolicy(store), settings: new EvolutionConfiguration(store) };
}

describe('explicit UC automatic scope and original EV budget intersection', () => {
  it('keeps an old enabled user legacy-only until a whole scope is explicitly saved', () => {
    const f = fixture();
    f.settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 20 });
    expect(f.policy.readEffective().envelope).toBeNull();
    const revision = f.policy.readEffective().revision;
    f.policy.configure({ mode: 'BOUNDED_AUTO', expectedRevision: revision, envelope: selected() });
    expect(f.settings.read().remoteAttemptBudget).toBe(8);
    const current = new AutonomyPolicy(new SqliteConfigurationRepository(f.db)).readEffective();
    expect(current.envelope).toEqual(selected());
    expect(autonomySourceSelected(current.envelope!, 'source-a')).toBe(true);
    expect(autonomySourceSelected(current.envelope!, 'unselected-source')).toBe(false);
    expect(f.db.get('SELECT COUNT(*) AS count FROM dl_data_use_grants')).toEqual({ count: 0 });
  });

  it('preserves selected scope and validated use across pause, budget changes and stale writes', () => {
    const f = fixture();
    f.settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 20 });
    f.policy.configure({ mode: 'BOUNDED_AUTO', expectedRevision: 1, envelope: selected() });
    f.settings.configure({ mode: 'LEARNING_PAUSED', remoteAttemptBudget: 3 });
    expect(f.settings.read()).toMatchObject({ mode: 'LEARNING_PAUSED', remoteAttemptBudget: 3, canLearn: false, canUseValidated: true });
    expect(f.policy.readEffective().envelope).toEqual(selected());
    expect(() => f.policy.configure({ mode: 'BOUNDED_AUTO', expectedRevision: 2, envelope: selected() })).toThrow(ConfigurationRevisionConflict);
    expect(f.policy.readEffective().mode).toBe('LEARNING_PAUSED');
    f.settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 20 });
    expect(f.settings.read().remoteAttemptBudget).toBe(8);
  });

  it('never turns a separately disabled capability-use choice on with a mode change', () => {
    const f = fixture();
    f.policy.configure({ mode: 'ARRANGE_ONLY', expectedRevision: 0, envelope: { ...selected(), useQualifiedCapabilities: false, automaticActivation: false } });
    f.settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 20 });
    expect(f.policy.readEffective().canUseValidated).toBe(false);
  });

  it('rejects ambiguous or impossible scopes before writing any policy revision', () => {
    const f = fixture();
    for (const invalid of [
      { ...selected(), agentRegistrationIds: ['a', 'a'] },
      { ...selected(), sourceScope: { kind: 'SOURCE_SET', sourceIds: ['a', 'a'] } },
      { ...selected(), models: [{ role: 'EMBEDDING', profileId: 'p', generation: 1, purposes: ['CAPABILITY_BUILD'] }] },
      { ...selected(), capabilityLearning: false },
      { ...selected(), dailyModelCalls: 21 },
    ])
      expect(() => f.policy.configure({ mode: 'BOUNDED_AUTO', expectedRevision: 0, envelope: invalid as ReturnType<typeof selected> })).toThrow();
    expect(f.policy.readEffective().revision).toBe(0);
  });
});
