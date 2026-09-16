import { type ConfigurationStore, ConfigurationValueInvalid } from '../../application/configuration-store.js';

const ENABLED_KEY = 'evolution.enabled';
const REMOTE_BUDGET_KEY = 'evolution.remote_attempt_budget';

export class EvolutionConfiguration {
  constructor(private readonly store: ConfigurationStore) {}

  read() {
    const enabled = this.store.readValue(ENABLED_KEY);
    const budget = this.store.readValue(REMOTE_BUDGET_KEY);
    const readNumber = (key: string, valueJson: string | null | undefined, minimum: number, maximum: number) => {
      if (valueJson === null || valueJson === undefined) return minimum;
      const value: unknown = JSON.parse(valueJson);
      if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
        throw new ConfigurationValueInvalid(key, 'stored value is outside its typed bounds');
      }
      return value as number;
    };
    return {
      enabled: readNumber(ENABLED_KEY, enabled?.valueJson, 0, 1) === 1,
      remoteAttemptBudget: readNumber(REMOTE_BUDGET_KEY, budget?.valueJson, 0, 20),
      enabledRevision: enabled?.revision ?? 0,
      budgetRevision: budget?.revision ?? 0,
    };
  }

  configure(input: { readonly enabled: boolean; readonly remoteAttemptBudget: number }): void {
    if (
      !Number.isSafeInteger(input.remoteAttemptBudget) ||
      input.remoteAttemptBudget < 0 ||
      input.remoteAttemptBudget > 20 ||
      (!input.enabled && input.remoteAttemptBudget !== 0)
    ) {
      throw new ConfigurationValueInvalid(REMOTE_BUDGET_KEY, 'integer 0-20 required; disabled uses zero');
    }
    this.store.transact(() => {
      const current = this.read();
      this.store.saveValue({
        key: ENABLED_KEY,
        valueJson: input.enabled ? '1' : '0',
        expectedRevision: current.enabledRevision,
        applyMode: 'HOT',
      });
      this.store.saveValue({
        key: REMOTE_BUDGET_KEY,
        valueJson: JSON.stringify(input.remoteAttemptBudget),
        expectedRevision: current.budgetRevision,
        applyMode: 'HOT',
      });
    });
  }
}
