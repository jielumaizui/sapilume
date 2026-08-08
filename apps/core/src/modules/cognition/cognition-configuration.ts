import type { ConfigurationStore } from '../source-evidence/source-evidence-contract.js';
import { ConfigurationValueInvalid } from '../source-evidence/source-evidence.js';

// ---------------------------------------------------------------------------
// CognitionConfiguration: the F1-05 typed keys plus the F1-07 rebase bound
// (implementation plan §9.5)
// ---------------------------------------------------------------------------

export const COGNITION_INTERPRETATION_MAX_ROUNDS_KEY = 'cognition.interpretation.max_rounds';
export const COGNITION_MODEL_TOTAL_ATTEMPTS_KEY = 'cognition.model.total_attempts';
export const COGNITION_MODEL_STRUCTURED_REPAIR_KEY = 'cognition.model.structured_repair';
export const COGNITION_MODEL_CONCURRENCY_KEY = 'cognition.model.concurrency';
/** F1-07: the semantic rebase bound consumed by the head-CAS conflict path. */
export const COGNITION_SEMANTIC_REBASE_MAX_KEY = 'cognition.semantic_rebase.max';

const COGNITION_CONFIGURATION_KEYS = {
  [COGNITION_INTERPRETATION_MAX_ROUNDS_KEY]: { defaultValue: 3, hardMinimum: 1, hardMaximum: 3 },
  [COGNITION_MODEL_TOTAL_ATTEMPTS_KEY]: { defaultValue: 3, hardMinimum: 1, hardMaximum: 3 },
  [COGNITION_MODEL_STRUCTURED_REPAIR_KEY]: { defaultValue: 1, hardMinimum: 0, hardMaximum: 1 },
  [COGNITION_MODEL_CONCURRENCY_KEY]: { defaultValue: 1, hardMinimum: 1, hardMaximum: 1 },
  [COGNITION_SEMANTIC_REBASE_MAX_KEY]: { defaultValue: 2, hardMinimum: 0, hardMaximum: 2 },
} as const;

export type CognitionConfigurationKey = keyof typeof COGNITION_CONFIGURATION_KEYS;
export const COGNITION_CONFIGURATION_KEY_LIST = Object.keys(
  COGNITION_CONFIGURATION_KEYS,
) as readonly CognitionConfigurationKey[];

export function cognitionConfigurationKeyBounds(key: CognitionConfigurationKey): {
  defaultValue: number;
  hardMinimum: number;
  hardMaximum: number;
} {
  return COGNITION_CONFIGURATION_KEYS[key];
}

export interface CognitionConfigurationView {
  readonly savedValue: number | null;
  readonly effectiveValue: number;
  readonly revision: number;
  readonly updatedAtMs: number | null;
}

export class CognitionConfigurationStoreMissing extends Error {
  readonly code = 'COGNITION_CONFIGURATION_STORE_MISSING';

  constructor() {
    super('The typed configuration store is not wired for the cognition owner');
    this.name = 'CognitionConfigurationStoreMissing';
  }
}

/**
 * The owning typed commands of the cognition.* keys (owner Cognition /
 * NEXT_OPERATION, and the MODEL runner for concurrency). Only the registered
 * keys are accepted; there is no generic setter.
 */
export class CognitionConfiguration {
  constructor(private readonly configurationStore: ConfigurationStore | null = null) {}

  view(key: CognitionConfigurationKey): CognitionConfigurationView {
    const store = this.requireStore();
    const bounds = COGNITION_CONFIGURATION_KEYS[key];
    const saved = store.readValue(key);
    if (saved === null) {
      return {
        savedValue: null,
        effectiveValue: bounds.defaultValue,
        revision: 0,
        updatedAtMs: null,
      };
    }
    const parsed: unknown = JSON.parse(saved.valueJson);
    if (parsed === null) {
      return {
        savedValue: null,
        effectiveValue: bounds.defaultValue,
        revision: saved.revision,
        updatedAtMs: saved.updatedAtMs,
      };
    }
    if (!Number.isInteger(parsed)) {
      throw new ConfigurationValueInvalid(key, 'stored value is not an integer');
    }
    return {
      savedValue: parsed as number,
      effectiveValue: parsed as number,
      revision: saved.revision,
      updatedAtMs: saved.updatedAtMs,
    };
  }

  /** The effective value consumed by the next operation (NEXT_OPERATION). */
  effective(key: CognitionConfigurationKey): number {
    return this.view(key).effectiveValue;
  }

  /** Owner typed command: validates the hard range and persists with a CAS. */
  configure(key: CognitionConfigurationKey, value: number, expectedRevision: number): number {
    const bounds = COGNITION_CONFIGURATION_KEYS[key];
    if (
      !Number.isInteger(value) ||
      value < bounds.hardMinimum ||
      value > bounds.hardMaximum
    ) {
      throw new ConfigurationValueInvalid(
        key,
        `integer ${bounds.hardMinimum}-${bounds.hardMaximum} required`,
      );
    }
    return this.requireStore().saveValue({
      key,
      valueJson: JSON.stringify(value),
      expectedRevision,
      applyMode: 'NEXT_OPERATION',
    });
  }

  /** Owner typed command: removes the override so the default applies again. */
  reset(key: CognitionConfigurationKey, expectedRevision: number): number {
    return this.requireStore().resetValue({ key, expectedRevision, applyMode: 'NEXT_OPERATION' });
  }

  /** Content-free rejected receipt for a failed attempt. */
  recordRejected(
    key: CognitionConfigurationKey,
    expectedRevision: number,
    reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT',
  ): void {
    this.requireStore().recordRejectedRevision({
      key,
      expectedRevision,
      applyMode: 'NEXT_OPERATION',
      reasonCode,
    });
  }

  /** Content-free revision history of one registered key. */
  history(key: CognitionConfigurationKey) {
    return this.requireStore().listRevisions(key);
  }

  private requireStore(): ConfigurationStore {
    if (this.configurationStore === null) {
      throw new CognitionConfigurationStoreMissing();
    }
    return this.configurationStore;
  }
}
