import type { ConfigurationHistoryPageRequest, ConfigurationStore } from '../../application/configuration-store.js';
import { ConfigurationValueInvalid } from '../../application/configuration-store.js';

export const STORAGE_WARNING_BUDGET_GIB_KEY = 'storage.warning_budget_gib';

/** Zero disables the soft warning; positive values are GiB. */
export class StorageWarningConfiguration {
  constructor(private readonly store: ConfigurationStore) {}

  view() {
    const saved = this.store.readValue(STORAGE_WARNING_BUDGET_GIB_KEY);
    const value = saved?.valueJson === null || saved === null ? 0 : (JSON.parse(saved.valueJson) as unknown);
    if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 1024) {
      throw new ConfigurationValueInvalid(STORAGE_WARNING_BUDGET_GIB_KEY, 'stored budget is invalid');
    }
    return {
      savedValue: saved?.valueJson === null || saved === null ? null : (value as number),
      effectiveValue: value as number,
      revision: saved?.revision ?? 0,
      updatedAtMs: saved?.updatedAtMs ?? null,
    };
  }

  configure(value: number, expectedRevision: number): number {
    if (!Number.isInteger(value) || value < 0 || value > 1024)
      throw new ConfigurationValueInvalid(STORAGE_WARNING_BUDGET_GIB_KEY, '0 or an integer from 1 to 1024 GiB required');
    return this.store.saveValue({ key: STORAGE_WARNING_BUDGET_GIB_KEY, valueJson: JSON.stringify(value), expectedRevision, applyMode: 'HOT' });
  }

  reset(expectedRevision: number): number {
    return this.store.resetValue({ key: STORAGE_WARNING_BUDGET_GIB_KEY, expectedRevision, applyMode: 'HOT' });
  }

  recordRejected(expectedRevision: number, reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT'): void {
    this.store.recordRejectedRevision({ key: STORAGE_WARNING_BUDGET_GIB_KEY, expectedRevision, applyMode: 'HOT', reasonCode });
  }

  history(input: ConfigurationHistoryPageRequest) {
    return this.store.listRevisions(STORAGE_WARNING_BUDGET_GIB_KEY, input);
  }
}
