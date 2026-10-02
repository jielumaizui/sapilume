import { type ConfigurationStore, ConfigurationValueInvalid } from '../../application/configuration-store.js';
import { AutonomyPolicy, type AutonomyMode } from '../user-control/autonomy-policy.js';
import { CapabilityUseChoices } from '../user-control/capability-use-choice.js';
import type { AutonomyEnvelope } from '../user-control/autonomy-envelope.js';

const REMOTE_BUDGET_KEY = 'evolution.remote_attempt_budget';
const NUDGE_LIMIT_KEY = 'evolution.nudge_limit';
export type NudgeLimit = 'OFF' | 'QUIET' | 'NORMAL';

export class EvolutionConfiguration {
  readonly autonomy: AutonomyPolicy;
  readonly capabilityUseChoices: CapabilityUseChoices;
  constructor(private readonly store: ConfigurationStore) {
    this.autonomy = new AutonomyPolicy(store);
    this.capabilityUseChoices = new CapabilityUseChoices(store);
  }

  read() {
    const autonomy = this.autonomy.readEffective();
    const budget = this.store.readValue(REMOTE_BUDGET_KEY);
    const limit = this.store.readValue(NUDGE_LIMIT_KEY);
    const parsedLimit: unknown = limit?.valueJson == null ? 'NORMAL' : JSON.parse(limit.valueJson);
    if (parsedLimit !== 'OFF' && parsedLimit !== 'QUIET' && parsedLimit !== 'NORMAL')
      throw new ConfigurationValueInvalid(NUDGE_LIMIT_KEY, 'stored value is outside its typed bounds');
    const readNumber = (key: string, valueJson: string | null | undefined, minimum: number, maximum: number) => {
      if (valueJson === null || valueJson === undefined) return minimum;
      const value: unknown = JSON.parse(valueJson);
      if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
        throw new ConfigurationValueInvalid(key, 'stored value is outside its typed bounds');
      }
      return value as number;
    };
    return {
      mode: autonomy.mode,
      canLearn: autonomy.canLearn,
      canUseValidated: autonomy.canUseValidated,
      remoteAttemptBudget: Math.min(readNumber(REMOTE_BUDGET_KEY, budget?.valueJson, 0, 20), autonomy.envelope?.dailyModelCalls ?? 20),
      modeRevision: autonomy.revision,
      budgetRevision: budget?.revision ?? 0,
      nudgeLimit: parsedLimit as NudgeLimit,
      nudgeLimitRevision: limit?.revision ?? 0,
    };
  }

  configure(input: {
    readonly mode: AutonomyMode;
    readonly remoteAttemptBudget: number;
    readonly envelope?: AutonomyEnvelope;
    readonly expectedAutonomyRevision?: number;
  }): void {
    if (!Number.isSafeInteger(input.remoteAttemptBudget) || input.remoteAttemptBudget < 0 || input.remoteAttemptBudget > 20) {
      throw new ConfigurationValueInvalid(REMOTE_BUDGET_KEY, 'integer 0-20 required');
    }
    this.store.transact(() => {
      const current = this.read();
      this.autonomy.configure({
        mode: input.mode,
        expectedRevision: input.expectedAutonomyRevision ?? current.modeRevision,
        ...(input.envelope === undefined ? {} : { envelope: input.envelope }),
      });
      this.store.saveValue({
        key: REMOTE_BUDGET_KEY,
        valueJson: JSON.stringify(input.remoteAttemptBudget),
        expectedRevision: current.budgetRevision,
        applyMode: 'HOT',
      });
    });
  }

  configureNudgeLimit(input: { readonly limit: NudgeLimit; readonly expectedRevision: number }): number {
    if (!['OFF', 'QUIET', 'NORMAL'].includes(input.limit)) throw new ConfigurationValueInvalid(NUDGE_LIMIT_KEY, 'invalid nudge limit');
    return this.store.saveValue({
      key: NUDGE_LIMIT_KEY,
      valueJson: JSON.stringify(input.limit),
      expectedRevision: input.expectedRevision,
      applyMode: 'HOT',
    });
  }
}
