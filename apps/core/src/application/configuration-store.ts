/** Neutral persistence seam used by typed Module configuration owners. */
export interface StoredConfigurationValue {
  /** Null is the canonical codec value for a persisted JSON null reset epoch. */
  readonly valueJson: string | null;
  readonly revision: number;
  readonly updatedAtMs: number;
}

export interface ConfigurationRevisionRecord {
  readonly revisionId: string;
  readonly key: string;
  readonly valueJson: string | null;
  readonly previousValueJson: string | null;
  readonly expectedRevision: number;
  readonly appliedRevision: number;
  readonly applyMode: string;
  readonly result: 'applied' | 'rejected';
  readonly reasonCode: 'APPLIED' | 'VALUE_INVALID' | 'REVISION_CONFLICT' | 'HISTORICAL_REJECTED_REASON_UNAVAILABLE';
  readonly createdAtMs: number;
}

export const CONFIGURATION_HISTORY_PAGE_DEFAULT = 100;
export const CONFIGURATION_HISTORY_PAGE_MAX = 100;

export interface ConfigurationHistoryPageRequest {
  readonly cursor: string | null;
  readonly limit: number;
}

export interface ConfigurationRevisionPage {
  readonly revisions: readonly ConfigurationRevisionRecord[];
  readonly nextCursor: string | null;
}

export interface ConfigurationStore {
  transact<T>(operation: () => T): T;
  readValue(key: string): StoredConfigurationValue | null;
  saveValue(input: { key: string; valueJson: string; expectedRevision: number; applyMode: string }): number;
  resetValue(input: { key: string; expectedRevision: number; applyMode: string }): number;
  recordRejectedRevision(input: { key: string; expectedRevision: number; applyMode: string; reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT' }): void;
  listRevisions(key: string, input: ConfigurationHistoryPageRequest): ConfigurationRevisionPage;
}

export class ConfigurationHistoryCursorInvalid extends Error {
  readonly code = 'CONFIGURATION_HISTORY_CURSOR_INVALID';

  constructor() {
    super('The configuration history cursor is invalid or belongs to another key');
    this.name = 'ConfigurationHistoryCursorInvalid';
  }
}

export class ConfigurationRevisionConflict extends Error {
  readonly code = 'CONFIGURATION_REVISION_CONFLICT';

  constructor(readonly key: string) {
    super(`Configuration key ${key} changed since the expected revision`);
    this.name = 'ConfigurationRevisionConflict';
  }
}

export class ConfigurationValueInvalid extends Error {
  readonly code = 'CONFIGURATION_VALUE_INVALID';

  constructor(
    readonly key: string,
    detail: string,
  ) {
    super(`Configuration value for ${key} is invalid: ${detail}`);
    this.name = 'ConfigurationValueInvalid';
  }
}
