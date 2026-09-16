import { type ConfigurationHistoryPageRequest, type ConfigurationStore, ConfigurationValueInvalid } from '../../application/configuration-store.js';
import {
  CONTEXT_HARD_TIMEOUT_MS_DEFAULT,
  CONTEXT_HARD_TIMEOUT_MS_KEY,
  CONTEXT_MAX_ITEMS_DEFAULT,
  CONTEXT_MAX_ITEMS_KEY,
  CONTEXT_OUTPUT_BUDGET_CHARS_DEFAULT,
  CONTEXT_OUTPUT_BUDGET_CHARS_KEY,
  CONTEXT_PACK_RECEIPT_RETENTION_DAYS_DEFAULT,
  CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY,
} from './context-contract.js';

const CONTEXT_CONFIGURATION_KEYS = {
  [CONTEXT_HARD_TIMEOUT_MS_KEY]: {
    defaultValue: CONTEXT_HARD_TIMEOUT_MS_DEFAULT,
    hardMinimum: 250,
    hardMaximum: 1500,
    applyMode: 'NEXT_RUN',
  },
  [CONTEXT_OUTPUT_BUDGET_CHARS_KEY]: {
    defaultValue: CONTEXT_OUTPUT_BUDGET_CHARS_DEFAULT,
    hardMinimum: 256,
    hardMaximum: 2200,
    applyMode: 'NEXT_RUN',
  },
  [CONTEXT_MAX_ITEMS_KEY]: {
    defaultValue: CONTEXT_MAX_ITEMS_DEFAULT,
    hardMinimum: 1,
    hardMaximum: 20,
    applyMode: 'NEXT_RUN',
  },
  [CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY]: {
    defaultValue: CONTEXT_PACK_RECEIPT_RETENTION_DAYS_DEFAULT,
    hardMinimum: 1,
    hardMaximum: 30,
    applyMode: 'HOT',
  },
} as const;

export type ContextConfigurationKey = keyof typeof CONTEXT_CONFIGURATION_KEYS;
export const CONTEXT_CONFIGURATION_KEY_LIST = Object.keys(CONTEXT_CONFIGURATION_KEYS) as readonly ContextConfigurationKey[];

export function contextConfigurationKeyBounds(key: ContextConfigurationKey) {
  return CONTEXT_CONFIGURATION_KEYS[key];
}

export interface ContextConfigurationView {
  readonly savedValue: number | null;
  readonly effectiveValue: number;
  readonly revision: number;
  readonly updatedAtMs: number | null;
}

/** Typed owner commands for Context build and retention configuration. */
export class ContextConfiguration {
  private onPackRetentionTightened: (() => void) | null = null;
  private onSelectionConfigurationChanged: (() => void) | null = null;

  constructor(
    private readonly store: ConfigurationStore,
    private readonly tightenPackRetention?: (days: number) => void,
  ) {}

  attachPackRetentionInvalidation(invalidate: () => void): void {
    this.onPackRetentionTightened = invalidate;
  }

  attachSelectionConfigurationInvalidation(invalidate: () => void): void {
    this.onSelectionConfigurationChanged = invalidate;
  }

  view(key: ContextConfigurationKey): ContextConfigurationView {
    const bounds = CONTEXT_CONFIGURATION_KEYS[key];
    const saved = this.store.readValue(key);
    if (saved === null || saved.valueJson === null) {
      return {
        savedValue: null,
        effectiveValue: bounds.defaultValue,
        revision: saved?.revision ?? 0,
        updatedAtMs: saved?.updatedAtMs ?? null,
      };
    }
    const value: unknown = JSON.parse(saved.valueJson);
    if (!Number.isInteger(value)) {
      throw new ConfigurationValueInvalid(key, 'stored value is not an integer');
    }
    const numericValue = value as number;
    return {
      savedValue: numericValue,
      effectiveValue: numericValue,
      revision: saved.revision,
      updatedAtMs: saved.updatedAtMs,
    };
  }

  effective(key: ContextConfigurationKey): number {
    return this.view(key).effectiveValue;
  }

  configure(key: ContextConfigurationKey, value: number, expectedRevision: number): number {
    const bounds = CONTEXT_CONFIGURATION_KEYS[key];
    if (!Number.isInteger(value) || value < bounds.hardMinimum || value > bounds.hardMaximum) {
      throw new ConfigurationValueInvalid(key, `integer ${bounds.hardMinimum}-${bounds.hardMaximum} required`);
    }
    return this.store.transact(() => {
      const previousValue = this.effective(key);
      const revision = this.store.saveValue({
        key,
        valueJson: JSON.stringify(value),
        expectedRevision,
        applyMode: bounds.applyMode,
      });
      if (key === CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY && value < previousValue) {
        this.tightenPackRetention?.(value);
        this.onPackRetentionTightened?.();
      } else if (key !== CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY && value !== previousValue) {
        this.onSelectionConfigurationChanged?.();
      }
      return revision;
    });
  }

  reset(key: ContextConfigurationKey, expectedRevision: number): number {
    return this.store.transact(() => {
      const previousValue = this.effective(key);
      const revision = this.store.resetValue({
        key,
        expectedRevision,
        applyMode: CONTEXT_CONFIGURATION_KEYS[key].applyMode,
      });
      if (key !== CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY && previousValue !== CONTEXT_CONFIGURATION_KEYS[key].defaultValue) {
        this.onSelectionConfigurationChanged?.();
      }
      return revision;
    });
  }

  recordRejected(key: ContextConfigurationKey, expectedRevision: number, reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT'): void {
    this.store.recordRejectedRevision({
      key,
      expectedRevision,
      applyMode: CONTEXT_CONFIGURATION_KEYS[key].applyMode,
      reasonCode,
    });
  }

  history(key: ContextConfigurationKey, input: ConfigurationHistoryPageRequest) {
    return this.store.listRevisions(key, input);
  }
}
