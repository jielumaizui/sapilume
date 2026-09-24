import { z } from 'zod';
import type { ConfigurationStore } from '../../application/configuration-store.js';
import { ConfigurationRevisionConflict, ConfigurationValueInvalid } from '../../application/configuration-store.js';

const P5_ENABLED_CONFIGURATION_KEY = 'p5.enabled';
const P5_JUDGMENT_STANDARD_FORMATION_CONFIGURATION_KEY = 'p5.judgment_standard_formation_enabled';
const P5_DECISION_SUPPORT_CONFIGURATION_KEY = 'p5.decision_support_enabled';
const P5_PROACTIVE_REVIEW_CONFIGURATION_KEY = 'p5.proactive_review_enabled';
const P5_AUTOMATIC_SEARCH_CONFIGURATION_KEY = 'p5.automatic_search_enabled';
const P5_DISABLED_REVIEW_KINDS_CONFIGURATION_KEY = 'p5.disabled_review_kinds';
export const P5ReviewKindSchema = z.enum(['OUTCOME', 'CONTESTED', 'TEMPORAL']);
export type P5ReviewKind = z.infer<typeof P5ReviewKindSchema>;

interface P5SettingsView {
  readonly p5Enabled: boolean;
  readonly p5Revision: number;
  readonly judgmentStandardFormationEnabled: boolean;
  readonly judgmentStandardFormationRevision: number;
  readonly decisionSupportEnabled: boolean;
  readonly decisionSupportRevision: number;
  readonly proactiveReviewEnabled: boolean;
  readonly proactiveReviewRevision: number;
  readonly automaticSearchEnabled: boolean;
  readonly automaticSearchRevision: number;
  readonly disabledReviewKinds: readonly P5ReviewKind[];
  readonly disabledReviewKindsRevision: number;
}

interface ConfigureP5SettingsCommand {
  readonly p5Enabled: boolean;
  readonly judgmentStandardFormationEnabled: boolean;
  readonly expectedP5Revision: number;
  readonly expectedJudgmentStandardFormationRevision: number;
  readonly decisionSupportEnabled?: boolean | undefined;
  readonly expectedDecisionSupportRevision?: number | undefined;
  readonly proactiveReviewEnabled?: boolean | undefined;
  readonly expectedProactiveReviewRevision?: number | undefined;
  readonly automaticSearchEnabled?: boolean | undefined;
  readonly expectedAutomaticSearchRevision?: number | undefined;
  readonly disabledReviewKinds?: readonly P5ReviewKind[] | undefined;
  readonly expectedDisabledReviewKindsRevision?: number | undefined;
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

function readReviewKinds(store: ConfigurationStore): { readonly value: readonly P5ReviewKind[]; readonly revision: number } {
  const stored = store.readValue(P5_DISABLED_REVIEW_KINDS_CONFIGURATION_KEY);
  if (stored === null) return { value: [], revision: 0 };
  try {
    const value = z
      .array(P5ReviewKindSchema)
      .max(3)
      .parse(JSON.parse(stored.valueJson ?? 'null'));
    if (new Set(value).size !== value.length) throw new Error('duplicate review kind');
    return { value, revision: stored.revision };
  } catch {
    throw new ConfigurationValueInvalid(P5_DISABLED_REVIEW_KINDS_CONFIGURATION_KEY, 'persisted review kinds are invalid');
  }
}

/** UserControl-owned P5 switches; each command changes only its supplied keys. */
export class P5Settings {
  constructor(private readonly store: ConfigurationStore) {}

  decisionSupportAllowed(): boolean {
    return readBoolean(this.store, P5_ENABLED_CONFIGURATION_KEY).value && readBoolean(this.store, P5_DECISION_SUPPORT_CONFIGURATION_KEY).value;
  }

  reviewAllowed(kind: P5ReviewKind): boolean {
    const current = this.read();
    return current.p5Enabled && current.proactiveReviewEnabled && !current.disabledReviewKinds.includes(kind);
  }

  temporalReviewAllowedSinceMs(): number | null {
    const current = this.read();
    if (!current.p5Enabled || !current.proactiveReviewEnabled || current.disabledReviewKinds.includes('TEMPORAL')) return null;
    let allowedSinceMs = Math.max(
      this.store.readValue(P5_ENABLED_CONFIGURATION_KEY)?.updatedAtMs ?? 0,
      this.store.readValue(P5_PROACTIVE_REVIEW_CONFIGURATION_KEY)?.updatedAtMs ?? 0,
    );
    let cursor: string | null = null;
    do {
      const page = this.store.listRevisions(P5_DISABLED_REVIEW_KINDS_CONFIGURATION_KEY, { cursor, limit: 100 });
      for (const revision of page.revisions) {
        if (revision.result !== 'applied') continue;
        const before = z.array(P5ReviewKindSchema).parse(JSON.parse(revision.previousValueJson ?? '[]'));
        const after = z.array(P5ReviewKindSchema).parse(JSON.parse(revision.valueJson ?? '[]'));
        if (before.includes('TEMPORAL') && !after.includes('TEMPORAL')) {
          allowedSinceMs = Math.max(allowedSinceMs, revision.createdAtMs);
          return allowedSinceMs;
        }
      }
      cursor = page.nextCursor;
    } while (cursor !== null);
    return allowedSinceMs;
  }

  read(): P5SettingsView {
    const p5 = readBoolean(this.store, P5_ENABLED_CONFIGURATION_KEY);
    const formation = readBoolean(this.store, P5_JUDGMENT_STANDARD_FORMATION_CONFIGURATION_KEY);
    const support = readBoolean(this.store, P5_DECISION_SUPPORT_CONFIGURATION_KEY);
    const review = readBoolean(this.store, P5_PROACTIVE_REVIEW_CONFIGURATION_KEY);
    const automaticSearch = readBoolean(this.store, P5_AUTOMATIC_SEARCH_CONFIGURATION_KEY);
    const disabledKinds = readReviewKinds(this.store);
    return {
      p5Enabled: p5.value,
      p5Revision: p5.revision,
      judgmentStandardFormationEnabled: formation.value,
      judgmentStandardFormationRevision: formation.revision,
      decisionSupportEnabled: support.value,
      decisionSupportRevision: support.revision,
      proactiveReviewEnabled: review.value,
      proactiveReviewRevision: review.revision,
      automaticSearchEnabled: automaticSearch.value,
      automaticSearchRevision: automaticSearch.revision,
      disabledReviewKinds: disabledKinds.value,
      disabledReviewKindsRevision: disabledKinds.revision,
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
        proactiveReviewEnabled: z.boolean().optional(),
        expectedProactiveReviewRevision: z.number().int().nonnegative().optional(),
        automaticSearchEnabled: z.boolean().optional(),
        expectedAutomaticSearchRevision: z.number().int().nonnegative().optional(),
        disabledReviewKinds: z
          .array(P5ReviewKindSchema)
          .max(3)
          .refine((value) => new Set(value).size === value.length)
          .optional(),
        expectedDisabledReviewKindsRevision: z.number().int().nonnegative().optional(),
      })
      .strict()
      .refine((value) => (value.decisionSupportEnabled === undefined) === (value.expectedDecisionSupportRevision === undefined))
      .refine((value) => (value.proactiveReviewEnabled === undefined) === (value.expectedProactiveReviewRevision === undefined))
      .refine((value) => (value.automaticSearchEnabled === undefined) === (value.expectedAutomaticSearchRevision === undefined))
      .refine((value) => (value.disabledReviewKinds === undefined) === (value.expectedDisabledReviewKindsRevision === undefined))
      .parse(command);
    return this.store.transact(() => {
      const current = this.read();
      if (current.p5Revision !== parsed.expectedP5Revision) throw new ConfigurationRevisionConflict(P5_ENABLED_CONFIGURATION_KEY);
      if (current.judgmentStandardFormationRevision !== parsed.expectedJudgmentStandardFormationRevision)
        throw new ConfigurationRevisionConflict(P5_JUDGMENT_STANDARD_FORMATION_CONFIGURATION_KEY);
      if (parsed.expectedDecisionSupportRevision !== undefined && current.decisionSupportRevision !== parsed.expectedDecisionSupportRevision) {
        throw new ConfigurationRevisionConflict(P5_DECISION_SUPPORT_CONFIGURATION_KEY);
      }
      if (parsed.expectedProactiveReviewRevision !== undefined && current.proactiveReviewRevision !== parsed.expectedProactiveReviewRevision) {
        throw new ConfigurationRevisionConflict(P5_PROACTIVE_REVIEW_CONFIGURATION_KEY);
      }
      if (parsed.expectedAutomaticSearchRevision !== undefined && current.automaticSearchRevision !== parsed.expectedAutomaticSearchRevision) {
        throw new ConfigurationRevisionConflict(P5_AUTOMATIC_SEARCH_CONFIGURATION_KEY);
      }
      if (parsed.expectedDisabledReviewKindsRevision !== undefined && current.disabledReviewKindsRevision !== parsed.expectedDisabledReviewKindsRevision) {
        throw new ConfigurationRevisionConflict(P5_DISABLED_REVIEW_KINDS_CONFIGURATION_KEY);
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
      if (parsed.proactiveReviewEnabled !== undefined && parsed.expectedProactiveReviewRevision !== undefined) {
        if (current.proactiveReviewEnabled !== parsed.proactiveReviewEnabled)
          this.store.saveValue({
            key: P5_PROACTIVE_REVIEW_CONFIGURATION_KEY,
            valueJson: JSON.stringify(parsed.proactiveReviewEnabled),
            expectedRevision: parsed.expectedProactiveReviewRevision,
            applyMode: 'HOT',
          });
      }
      if (parsed.automaticSearchEnabled !== undefined && parsed.expectedAutomaticSearchRevision !== undefined) {
        if (current.automaticSearchEnabled !== parsed.automaticSearchEnabled)
          this.store.saveValue({
            key: P5_AUTOMATIC_SEARCH_CONFIGURATION_KEY,
            valueJson: JSON.stringify(parsed.automaticSearchEnabled),
            expectedRevision: parsed.expectedAutomaticSearchRevision,
            applyMode: 'HOT',
          });
      }
      if (parsed.disabledReviewKinds !== undefined && parsed.expectedDisabledReviewKindsRevision !== undefined) {
        const next = [...parsed.disabledReviewKinds].sort();
        if (JSON.stringify([...current.disabledReviewKinds].sort()) !== JSON.stringify(next))
          this.store.saveValue({
            key: P5_DISABLED_REVIEW_KINDS_CONFIGURATION_KEY,
            valueJson: JSON.stringify(next),
            expectedRevision: parsed.expectedDisabledReviewKindsRevision,
            applyMode: 'HOT',
          });
      }
      return this.read();
    });
  }
}
