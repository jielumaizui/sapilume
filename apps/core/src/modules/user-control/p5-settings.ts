import { z } from 'zod';
import type { ConfigurationStore } from '../../application/configuration-store.js';
import { ConfigurationRevisionConflict, ConfigurationValueInvalid } from '../../application/configuration-store.js';

const P5_ENABLED_CONFIGURATION_KEY = 'p5.enabled';
const P5_JUDGMENT_STANDARD_FORMATION_CONFIGURATION_KEY = 'p5.judgment_standard_formation_enabled';
const P5_DECISION_SUPPORT_CONFIGURATION_KEY = 'p5.decision_support_enabled';

interface P5SettingsView {
  readonly p5Enabled: boolean;
  readonly p5Revision: number;
  readonly judgmentStandardFormationEnabled: boolean;
  readonly judgmentStandardFormationRevision: number;
  readonly decisionSupportEnabled: boolean;
  readonly decisionSupportRevision: number;
}

interface ConfigureP5SettingsCommand {
  readonly p5Enabled: boolean;
  readonly judgmentStandardFormationEnabled: boolean;
  readonly expectedP5Revision: number;
  readonly expectedJudgmentStandardFormationRevision: number;
  readonly decisionSupportEnabled?: boolean | undefined;
  readonly expectedDecisionSupportRevision?: number | undefined;
}

function readBoolean(store: ConfigurationStore, key: string): { readonly value: boolean; readonly revision: number } {
  const stored = store.readValue(key);
  if (stored === null) return { value: false, revision: 0 };
  try {
    return { value: z.boolean().parse(JSON.parse(stored.valueJson ?? 'null')), revision: stored.revision };
  } catch {
    throw new ConfigurationValueInvalid(key, 'persisted value is not a boolean');
  }
}

/** UserControl-owned P5 switches; each command changes only its supplied keys. */
export class P5Settings {
  constructor(private readonly store: ConfigurationStore) {}

  read(): P5SettingsView {
    const p5 = readBoolean(this.store, P5_ENABLED_CONFIGURATION_KEY);
    const formation = readBoolean(this.store, P5_JUDGMENT_STANDARD_FORMATION_CONFIGURATION_KEY);
    const support = readBoolean(this.store, P5_DECISION_SUPPORT_CONFIGURATION_KEY);
    return {
      p5Enabled: p5.value,
      p5Revision: p5.revision,
      judgmentStandardFormationEnabled: formation.value,
      judgmentStandardFormationRevision: formation.revision,
      decisionSupportEnabled: support.value,
      decisionSupportRevision: support.revision,
    };
  }

  configure(command: ConfigureP5SettingsCommand): P5SettingsView {
    const parsed = z
      .object({
        p5Enabled: z.boolean(),
        judgmentStandardFormationEnabled: z.boolean(),
        expectedP5Revision: z.number().int().nonnegative(),
        expectedJudgmentStandardFormationRevision: z.number().int().nonnegative(),
        decisionSupportEnabled: z.boolean().optional(),
        expectedDecisionSupportRevision: z.number().int().nonnegative().optional(),
      })
      .strict()
      .refine((value) => (value.decisionSupportEnabled === undefined) === (value.expectedDecisionSupportRevision === undefined))
      .parse(command);
    return this.store.transact(() => {
      const current = this.read();
      if (current.p5Revision !== parsed.expectedP5Revision) throw new ConfigurationRevisionConflict(P5_ENABLED_CONFIGURATION_KEY);
      if (current.judgmentStandardFormationRevision !== parsed.expectedJudgmentStandardFormationRevision)
        throw new ConfigurationRevisionConflict(P5_JUDGMENT_STANDARD_FORMATION_CONFIGURATION_KEY);
      if (parsed.expectedDecisionSupportRevision !== undefined && current.decisionSupportRevision !== parsed.expectedDecisionSupportRevision) {
        throw new ConfigurationRevisionConflict(P5_DECISION_SUPPORT_CONFIGURATION_KEY);
      }
      if (current.p5Enabled !== parsed.p5Enabled)
        this.store.saveValue({
          key: P5_ENABLED_CONFIGURATION_KEY,
          valueJson: JSON.stringify(parsed.p5Enabled),
          expectedRevision: parsed.expectedP5Revision,
          applyMode: 'HOT',
        });
      if (current.judgmentStandardFormationEnabled !== parsed.judgmentStandardFormationEnabled)
        this.store.saveValue({
          key: P5_JUDGMENT_STANDARD_FORMATION_CONFIGURATION_KEY,
          valueJson: JSON.stringify(parsed.judgmentStandardFormationEnabled),
          expectedRevision: parsed.expectedJudgmentStandardFormationRevision,
          applyMode: 'HOT',
        });
      if (parsed.decisionSupportEnabled !== undefined && parsed.expectedDecisionSupportRevision !== undefined) {
        if (current.decisionSupportEnabled !== parsed.decisionSupportEnabled)
          this.store.saveValue({
            key: P5_DECISION_SUPPORT_CONFIGURATION_KEY,
            valueJson: JSON.stringify(parsed.decisionSupportEnabled),
            expectedRevision: parsed.expectedDecisionSupportRevision,
            applyMode: 'HOT',
          });
      }
      return this.read();
    });
  }
}
