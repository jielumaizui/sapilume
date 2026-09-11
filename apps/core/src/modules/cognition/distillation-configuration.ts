import { type ConfigurationHistoryPageRequest, type ConfigurationStore, ConfigurationValueInvalid } from '../../application/configuration-store.js';

/**
 * The five distillation.* configuration keys (implementation plan §9.5,
 * F1-06): owner Cognition, NEXT_OPERATION. Every key is AUTO by default and
 * the AUTO effective number is always shown; a manual override is validated
 * against its range plus the cross-field reserve/overlap rules.
 */

export const DISTILLATION_TARGET_INPUT_TOKENS_KEY = 'distillation.target_input_tokens';
export const DISTILLATION_SYSTEM_RESERVE_TOKENS_KEY = 'distillation.system_reserve_tokens';
export const DISTILLATION_OUTPUT_RESERVE_TOKENS_KEY = 'distillation.output_reserve_tokens';
export const DISTILLATION_OVERLAP_TOKENS_KEY = 'distillation.overlap_tokens';
export const DISTILLATION_MAX_PARALLEL_CHUNKS_KEY = 'distillation.max_parallel_chunks';

/** The AUTO formula constants (plan §9.5). */
export const AUTO_TARGET_INPUT_CAP_TOKENS = 16_384;
export const AUTO_SYSTEM_RESERVE_TOKENS = 1024;
export const AUTO_OUTPUT_RESERVE_TOKENS = 2048;
export const MIN_EFFECTIVE_INPUT_TOKENS = 512;
export const AUTO_OVERLAP_CAP_TOKENS = 256;

export interface DistillationKeyBounds {
  readonly hardMinimum: number;
  readonly hardMaximum: number;
  /** The fixed AUTO value, or null when AUTO is computed from the model. */
  readonly autoValue: number | null;
}

export type DistillationConfigurationKey =
  | typeof DISTILLATION_TARGET_INPUT_TOKENS_KEY
  | typeof DISTILLATION_SYSTEM_RESERVE_TOKENS_KEY
  | typeof DISTILLATION_OUTPUT_RESERVE_TOKENS_KEY
  | typeof DISTILLATION_OVERLAP_TOKENS_KEY
  | typeof DISTILLATION_MAX_PARALLEL_CHUNKS_KEY;

export const DISTILLATION_CONFIGURATION_KEY_LIST = [
  DISTILLATION_TARGET_INPUT_TOKENS_KEY,
  DISTILLATION_SYSTEM_RESERVE_TOKENS_KEY,
  DISTILLATION_OUTPUT_RESERVE_TOKENS_KEY,
  DISTILLATION_OVERLAP_TOKENS_KEY,
  DISTILLATION_MAX_PARALLEL_CHUNKS_KEY,
] as const;

export const DISTILLATION_KEY_BOUNDS: Readonly<Record<DistillationConfigurationKey, DistillationKeyBounds>> = {
  [DISTILLATION_TARGET_INPUT_TOKENS_KEY]: {
    hardMinimum: 512,
    hardMaximum: AUTO_TARGET_INPUT_CAP_TOKENS,
    autoValue: null,
  },
  [DISTILLATION_SYSTEM_RESERVE_TOKENS_KEY]: {
    hardMinimum: 256,
    hardMaximum: 4096,
    autoValue: AUTO_SYSTEM_RESERVE_TOKENS,
  },
  [DISTILLATION_OUTPUT_RESERVE_TOKENS_KEY]: {
    hardMinimum: 256,
    hardMaximum: 8192,
    autoValue: AUTO_OUTPUT_RESERVE_TOKENS,
  },
  [DISTILLATION_OVERLAP_TOKENS_KEY]: { hardMinimum: 0, hardMaximum: 512, autoValue: null },
  // F1 allows exactly one parallel chunk (plan §9.5).
  [DISTILLATION_MAX_PARALLEL_CHUNKS_KEY]: { hardMinimum: 1, hardMaximum: 1, autoValue: 1 },
};

/** The declared budgets of the active model profile (null while none is active). */
export interface ActiveModelBudgets {
  readonly inputBudgetTokens: number;
  readonly outputBudgetTokens: number;
}

export function distillationAutoTargetTokens(contextWindowTokens: number, systemReserveTokens: number, outputReserveTokens: number): number {
  return Math.min(AUTO_TARGET_INPUT_CAP_TOKENS, contextWindowTokens - systemReserveTokens - outputReserveTokens);
}

export interface DistillationConfigurationView {
  readonly savedValue: number | null;
  /** The effective number AUTO resolves to; null only when no model is active. */
  readonly effectiveValue: number | null;
  readonly revision: number;
  readonly updatedAtMs: number | null;
}

export class DistillationConfigurationStoreMissing extends Error {
  readonly code = 'DISTILLATION_CONFIGURATION_STORE_MISSING';

  constructor() {
    super('The typed configuration store is not wired for the distillation owner');
    this.name = 'DistillationConfigurationStoreMissing';
  }
}

export class DistillationConfiguration {
  constructor(
    private readonly dependencies: {
      configurationStore: ConfigurationStore | null;
      activeModelBudgets: () => ActiveModelBudgets | null;
    },
  ) {}

  view(key: DistillationConfigurationKey): DistillationConfigurationView {
    const store = this.requireStore();
    const saved = store.readValue(key);
    const savedValue = this.parseSaved(key, saved?.valueJson ?? null);
    return {
      savedValue,
      effectiveValue: this.effectiveValueOf(key, savedValue),
      revision: saved?.revision ?? 0,
      updatedAtMs: saved?.updatedAtMs ?? null,
    };
  }

  /** The effective input budget one window plans against (NEXT_OPERATION). */
  effectiveTargetInputTokens(): number | null {
    return this.view(DISTILLATION_TARGET_INPUT_TOKENS_KEY).effectiveValue;
  }

  /** The effective reserves consumed by window planning and profile activation. */
  effectiveReserves(): { systemReserveTokens: number; outputReserveTokens: number } {
    return {
      systemReserveTokens: this.view(DISTILLATION_SYSTEM_RESERVE_TOKENS_KEY).effectiveValue as number,
      outputReserveTokens: this.view(DISTILLATION_OUTPUT_RESERVE_TOKENS_KEY).effectiveValue as number,
    };
  }

  effectiveOverlapTokens(): number | null {
    return this.view(DISTILLATION_OVERLAP_TOKENS_KEY).effectiveValue;
  }

  /** F1 fixes chunk parallelism at 1. */
  effectiveMaxParallelChunks(): number {
    return this.view(DISTILLATION_MAX_PARALLEL_CHUNKS_KEY).effectiveValue as number;
  }

  /** Owner typed command: validates range + cross-field rules, persists with a CAS. */
  configure(key: DistillationConfigurationKey, value: number, expectedRevision: number): number {
    return this.configureBatch([{ key, value, expectedRevision }])[0]!;
  }

  configureBatch(changes: readonly { key: DistillationConfigurationKey; value: number; expectedRevision: number }[]): number[] {
    const first = changes[0];
    if (first === undefined) return [];
    const store = this.requireStore();
    return store.transact(() => {
      const proposedValues = new Map<DistillationConfigurationKey, number>();
      for (const { key, value } of changes) {
        if (proposedValues.has(key)) throw new ConfigurationValueInvalid(key, 'duplicate key in configuration batch');
        proposedValues.set(key, value);
      }
      this.assertValidProposedConfiguration(first.key, first.value, proposedValues);
      return changes.map(({ key, value, expectedRevision }) =>
        store.saveValue({
          key,
          valueJson: JSON.stringify(value),
          expectedRevision,
          applyMode: 'NEXT_OPERATION',
        }),
      );
    });
  }

  /** Owner typed command: removes the override so AUTO applies again. */
  reset(key: DistillationConfigurationKey, expectedRevision: number): number {
    this.assertValidProposedConfiguration(key, null);
    return this.requireStore().resetValue({ key, expectedRevision, applyMode: 'NEXT_OPERATION' });
  }

  /** Content-free rejected receipt for a failed attempt. */
  recordRejected(key: DistillationConfigurationKey, expectedRevision: number, reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT'): void {
    this.requireStore().recordRejectedRevision({
      key,
      expectedRevision,
      applyMode: 'NEXT_OPERATION',
      reasonCode,
    });
  }

  /** Content-free revision history of one registered key. */
  history(key: DistillationConfigurationKey, input: ConfigurationHistoryPageRequest) {
    return this.requireStore().listRevisions(key, input);
  }

  private effectiveValueOf(key: DistillationConfigurationKey, savedValue: number | null): number | null {
    if (savedValue !== null) {
      return savedValue;
    }
    const bounds = DISTILLATION_KEY_BOUNDS[key];
    if (bounds.autoValue !== null) {
      return bounds.autoValue;
    }
    if (key === DISTILLATION_TARGET_INPUT_TOKENS_KEY) {
      const budgets = this.dependencies.activeModelBudgets();
      if (budgets === null) {
        return null;
      }
      const reserves = this.effectiveReserves();
      return distillationAutoTargetTokens(budgets.inputBudgetTokens, reserves.systemReserveTokens, reserves.outputReserveTokens);
    }
    // overlap AUTO = min(256, floor(target / 8)); it needs the effective target.
    const target = this.effectiveTargetInputTokens();
    if (target === null) {
      return null;
    }
    return Math.min(AUTO_OVERLAP_CAP_TOKENS, Math.floor(target / 8));
  }

  /** Validates every cross-field invariant against the state after this command. */
  private assertValidProposedConfiguration(
    changedKey: DistillationConfigurationKey,
    changedValue: number | null,
    proposedValues: ReadonlyMap<DistillationConfigurationKey, number> = new Map(),
  ): void {
    const saved = new Map<DistillationConfigurationKey, number | null>(
      DISTILLATION_CONFIGURATION_KEY_LIST.map((key) => {
        const stored = this.requireStore().readValue(key);
        return [key, this.parseSaved(key, stored?.valueJson ?? null)];
      }),
    );
    for (const [key, value] of proposedValues) {
      const bounds = DISTILLATION_KEY_BOUNDS[key];
      if (!Number.isInteger(value) || value < bounds.hardMinimum || value > bounds.hardMaximum) {
        throw new ConfigurationValueInvalid(key, `integer ${bounds.hardMinimum}-${bounds.hardMaximum} required`);
      }
      saved.set(key, value);
    }
    saved.set(changedKey, changedValue);
    const systemReserveTokens = saved.get(DISTILLATION_SYSTEM_RESERVE_TOKENS_KEY) ?? AUTO_SYSTEM_RESERVE_TOKENS;
    const outputReserveTokens = saved.get(DISTILLATION_OUTPUT_RESERVE_TOKENS_KEY) ?? AUTO_OUTPUT_RESERVE_TOKENS;
    const budgets = this.dependencies.activeModelBudgets();
    const savedTarget = saved.get(DISTILLATION_TARGET_INPUT_TOKENS_KEY) ?? null;
    const target = savedTarget ?? (budgets === null ? null : distillationAutoTargetTokens(budgets.inputBudgetTokens, systemReserveTokens, outputReserveTokens));
    const savedOverlap = saved.get(DISTILLATION_OVERLAP_TOKENS_KEY) ?? null;
    const overlap = savedOverlap ?? (target === null ? null : Math.min(AUTO_OVERLAP_CAP_TOKENS, Math.floor(target / 8)));

    if (budgets !== null) {
      if (outputReserveTokens >= budgets.outputBudgetTokens) {
        throw new ConfigurationValueInvalid(changedKey, `output reserve must stay below the active model output cap of ${budgets.outputBudgetTokens}`);
      }
      const capability = distillationAutoTargetTokens(budgets.inputBudgetTokens, systemReserveTokens, outputReserveTokens);
      if (target !== null && target > capability) {
        throw new ConfigurationValueInvalid(changedKey, `effective target exceeds the active model capability of ${capability}`);
      }
    }
    if (target !== null && overlap !== null) {
      const overlapCap = Math.min(DISTILLATION_KEY_BOUNDS[DISTILLATION_OVERLAP_TOKENS_KEY].hardMaximum, Math.floor(target / 4));
      if (overlap > overlapCap) {
        throw new ConfigurationValueInvalid(changedKey, `effective overlap exceeds one quarter of the effective target (${overlapCap})`);
      }
    }
  }

  private parseSaved(key: DistillationConfigurationKey, valueJson: string | null): number | null {
    if (valueJson === null) {
      return null;
    }
    const parsed: unknown = JSON.parse(valueJson);
    if (parsed === null) {
      return null;
    }
    if (!Number.isInteger(parsed)) {
      throw new ConfigurationValueInvalid(key, 'stored value is not an integer');
    }
    return parsed as number;
  }

  private requireStore(): ConfigurationStore {
    if (this.dependencies.configurationStore === null) {
      throw new DistillationConfigurationStoreMissing();
    }
    return this.dependencies.configurationStore;
  }
}
