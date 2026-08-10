/** Neutral persistence seam used by typed Module configuration owners. */
export interface StoredConfigurationValue {
  readonly valueJson: string;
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
  readonly reasonCode:
    | 'APPLIED'
    | 'VALUE_INVALID'
    | 'REVISION_CONFLICT'
    | 'HISTORICAL_REJECTED_REASON_UNAVAILABLE';
  readonly createdAtMs: number;
}

export interface ConfigurationStore {
  transact<T>(operation: () => T): T;
  readValue(key: string): StoredConfigurationValue | null;
  saveValue(input: {
    key: string;
    valueJson: string;
    expectedRevision: number;
    applyMode: string;
  }): number;
  resetValue(input: { key: string; expectedRevision: number; applyMode: string }): number;
  recordRejectedRevision(input: {
    key: string;
    expectedRevision: number;
    applyMode: string;
    reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT';
  }): void;
  listRevisions(key: string): ConfigurationRevisionRecord[];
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

  constructor(readonly key: string, detail: string) {
    super(`Configuration value for ${key} is invalid: ${detail}`);
    this.name = 'ConfigurationValueInvalid';
  }
}
