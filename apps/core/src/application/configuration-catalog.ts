import {
  FILE_MAX_SIZE_MIB_DEFAULT,
  FILE_MAX_SIZE_MIB_KEY,
  FILE_MAX_SIZE_MIB_MAX,
  FILE_MAX_SIZE_MIB_MIN,
} from '../modules/source-evidence/source-evidence-contract.js';
import {
  ConfigurationValueInvalid,
  type SourceEvidence,
} from '../modules/source-evidence/source-evidence.js';
import { ConfigurationRevisionConflict } from '../modules/source-evidence/source-evidence-contract.js';

/** The catalog entry as the browser Settings page renders it (design §22.2). */
export interface ConfigurationCatalogEntryView {
  readonly key: string;
  readonly owner: string;
  readonly valueType: 'integer';
  readonly unit: string;
  readonly scope: 'USER_GLOBAL';
  readonly visibility: 'STANDARD';
  readonly applyMode: 'HOT' | 'NEXT_OPERATION' | 'REBUILD_REQUIRED' | 'RESTART_REQUIRED';
  readonly sensitivity: 'PUBLIC_CONFIG';
  readonly defaultMode: 'FIXED';
  readonly defaultValue: number;
  readonly hardMinimum: number;
  readonly hardMaximum: number;
  readonly savedValue: number | null;
  readonly effectiveValue: number;
  readonly revision: number;
  readonly updatedAtMs: number | null;
}

export interface ConfigurationChange {
  readonly key: string;
  readonly value: number;
  readonly expectedRevision: number;
}

export interface ConfigurationRevisionView {
  readonly revisionId: string;
  readonly key: string;
  readonly value: number | null;
  readonly expectedRevision: number;
  readonly appliedRevision: number;
  readonly applyMode: string;
  readonly result: 'applied' | 'rejected';
  readonly createdAtMs: number;
}

export class ConfigurationKeyUnknown extends Error {
  readonly code = 'CONFIGURATION_KEY_UNKNOWN';

  constructor(readonly key: string) {
    super(`Configuration key ${key} is not registered in the ConfigurationCatalog`);
    this.name = 'ConfigurationKeyUnknown';
  }
}

interface RegisteredKey {
  readonly key: string;
  readonly owner: 'source-evidence';
  readonly unit: string;
  readonly applyMode: 'HOT';
  readonly defaultValue: number;
  readonly hardMinimum: number;
  readonly hardMaximum: number;
}

/**
 * The F1-02 registry. Every later key joins only with its first real owner
 * consumer (implementation plan §9.5); there is deliberately no generic
 * key/value, JSON or SQL setter here.
 */
const REGISTERED_KEYS: readonly RegisteredKey[] = [
  {
    key: FILE_MAX_SIZE_MIB_KEY,
    owner: 'source-evidence',
    unit: 'MiB',
    applyMode: 'HOT',
    defaultValue: FILE_MAX_SIZE_MIB_DEFAULT,
    hardMinimum: FILE_MAX_SIZE_MIB_MIN,
    hardMaximum: FILE_MAX_SIZE_MIB_MAX,
  },
];

/**
 * ConfigurationCatalog: the typed composition facade. It only aggregates
 * descriptions and routes each change to the owning Module's typed command;
 * validation failures keep the old effective value and leave a content-free
 * rejected revision row.
 */
export class ConfigurationCatalog {
  constructor(private readonly sourceEvidence: SourceEvidence) {}

  /** Every registered key with saved/effective/default values and revision. */
  describe(): ConfigurationCatalogEntryView[] {
    return REGISTERED_KEYS.map((registered) => this.describeEntry(registered));
  }

  /** The effective value consumed by the file import path (HOT). */
  effectiveFileMaxSizeMiB(): number {
    return this.sourceEvidence.currentFileMaxSizeMiB();
  }

  /**
   * One atomic batch: every key is validated against the registry and its
   * owner before anything is saved. A stale expected revision or an invalid
   * value changes nothing and records a rejected revision.
   */
  change(input: { changes: readonly ConfigurationChange[] }): ConfigurationCatalogEntryView[] {
    for (const change of input.changes) {
      const registered = this.registered(change.key);
      if (!Number.isInteger(change.value)) {
        throw this.rejectInvalid(
          registered,
          change.expectedRevision,
          'value must be an integer',
        );
      }
      if (change.value < registered.hardMinimum || change.value > registered.hardMaximum) {
        throw this.rejectInvalid(
          registered,
          change.expectedRevision,
          `integer ${registered.hardMinimum}-${registered.hardMaximum} required`,
        );
      }
    }
    // The batch commits through the owners in one transaction: a failure
    // anywhere keeps every old effective value. The rejected receipt is
    // recorded after the failed transaction, so it survives the rollback.
    try {
      this.sourceEvidence.transactConfiguration(() => {
        for (const change of input.changes) {
          this.route(change.key, change.value, change.expectedRevision);
        }
      });
    } catch (error) {
      if (
        (error instanceof ConfigurationRevisionConflict ||
          error instanceof ConfigurationValueInvalid) &&
        error.key === FILE_MAX_SIZE_MIB_KEY
      ) {
        const failed = input.changes.find((change) => change.key === error.key);
        this.sourceEvidence.recordRejectedFileMaxSizeRevision(failed?.expectedRevision ?? 0);
      }
      throw error;
    }
    return this.describe();
  }

  /** Restores one key's default through the same CAS discipline. */
  reset(input: { key: string; expectedRevision: number }): ConfigurationCatalogEntryView[] {
    const registered = this.registered(input.key);
    try {
      if (registered.key === FILE_MAX_SIZE_MIB_KEY) {
        this.sourceEvidence.resetFileMaxSizeMiB(input.expectedRevision);
      }
    } catch (error) {
      if (error instanceof ConfigurationRevisionConflict) {
        this.sourceEvidence.recordRejectedFileMaxSizeRevision(input.expectedRevision);
      }
      throw error;
    }
    return this.describe();
  }

  /** Content-free change history for one registered key. */
  history(key: string): ConfigurationRevisionView[] {
    this.registered(key);
    return this.sourceEvidence
      .fileMaxSizeRevisionHistory()
      .map((revision) => ({
        revisionId: revision.revisionId,
        key: revision.key,
        value: revision.valueJson === null ? null : (JSON.parse(revision.valueJson) as number),
        expectedRevision: revision.expectedRevision,
        appliedRevision: revision.appliedRevision,
        applyMode: revision.applyMode,
        result: revision.result,
        createdAtMs: revision.createdAtMs,
      }));
  }

  private describeEntry(registered: RegisteredKey): ConfigurationCatalogEntryView {
    if (registered.key !== FILE_MAX_SIZE_MIB_KEY) {
      throw new ConfigurationKeyUnknown(registered.key);
    }
    const view = this.sourceEvidence.fileMaxSizeMiB();
    return {
      key: registered.key,
      owner: registered.owner,
      valueType: 'integer',
      unit: registered.unit,
      scope: 'USER_GLOBAL',
      visibility: 'STANDARD',
      applyMode: registered.applyMode,
      sensitivity: 'PUBLIC_CONFIG',
      defaultMode: 'FIXED',
      defaultValue: registered.defaultValue,
      hardMinimum: registered.hardMinimum,
      hardMaximum: registered.hardMaximum,
      savedValue: view.savedValue,
      effectiveValue: view.effectiveValue,
      revision: view.revision,
      updatedAtMs: view.updatedAtMs,
    };
  }

  private route(key: string, value: number, expectedRevision: number): void {
    if (key === FILE_MAX_SIZE_MIB_KEY) {
      this.sourceEvidence.configureFileMaxSizeMiB(value, expectedRevision);
      return;
    }
    throw new ConfigurationKeyUnknown(key);
  }

  private rejectInvalid(
    registered: RegisteredKey,
    expectedRevision: number,
    detail: string,
  ): ConfigurationValueInvalid {
    this.sourceEvidence.recordRejectedFileMaxSizeRevision(expectedRevision);
    return new ConfigurationValueInvalid(registered.key, detail);
  }

  private registered(key: string): RegisteredKey {
    const found = REGISTERED_KEYS.find((entry) => entry.key === key);
    if (found === undefined) {
      throw new ConfigurationKeyUnknown(key);
    }
    return found;
  }
}
