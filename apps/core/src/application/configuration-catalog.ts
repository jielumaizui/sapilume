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
import { F1_CONFIGURATION_KEYS } from './configuration-keys.js';
import {
  COGNITION_MODEL_TIMEOUT_MS_DEFAULT,
  COGNITION_MODEL_TIMEOUT_MS_KEY,
  COGNITION_MODEL_TIMEOUT_MS_MAX,
  COGNITION_MODEL_TIMEOUT_MS_MIN,
  type CognitionModelConfiguration,
} from '../modules/cognition/cognition-model-port.js';
import {
  COGNITION_CONFIGURATION_KEY_LIST,
  COGNITION_MODEL_CONCURRENCY_KEY,
  COGNITION_MODEL_STRUCTURED_REPAIR_KEY,
  COGNITION_MODEL_TOTAL_ATTEMPTS_KEY,
  COGNITION_INTERPRETATION_MAX_ROUNDS_KEY,
  COGNITION_SEMANTIC_REBASE_MAX_KEY,
  cognitionConfigurationKeyBounds,
  type CognitionConfiguration,
  type CognitionConfigurationKey,
} from '../modules/cognition/cognition-configuration.js';
import {
  DISTILLATION_CONFIGURATION_KEY_LIST,
  DISTILLATION_KEY_BOUNDS,
  DISTILLATION_MAX_PARALLEL_CHUNKS_KEY,
  DISTILLATION_OUTPUT_RESERVE_TOKENS_KEY,
  DISTILLATION_OVERLAP_TOKENS_KEY,
  DISTILLATION_SYSTEM_RESERVE_TOKENS_KEY,
  DISTILLATION_TARGET_INPUT_TOKENS_KEY,
  type DistillationConfiguration,
  type DistillationConfigurationKey,
} from '../modules/cognition/distillation-configuration.js';
import {
  CONTEXT_CONFIGURATION_KEY_LIST,
  contextConfigurationKeyBounds,
  type ContextConfiguration,
  type ContextConfigurationKey,
} from '../modules/context/context-configuration.js';
import {
  CONTEXT_HARD_TIMEOUT_MS_KEY,
  CONTEXT_MAX_ITEMS_KEY,
  CONTEXT_OUTPUT_BUDGET_CHARS_KEY,
  CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY,
} from '../modules/context/context-contract.js';

/** The catalog entry as the browser Settings page renders it (design §22.2). */
export interface ConfigurationCatalogEntryView {
  readonly key: string;
  readonly owner: string;
  readonly valueType: 'integer';
  readonly unit: string;
  readonly scope: 'USER_GLOBAL';
  readonly visibility: 'STANDARD';
  readonly applyMode: 'HOT' | 'NEXT_RUN' | 'NEXT_OPERATION' | 'REBUILD_REQUIRED' | 'RESTART_REQUIRED';
  readonly sensitivity: 'PUBLIC_CONFIG';
  /** AUTO keys resolve their effective number from the live formula (§9.5). */
  readonly defaultMode: 'FIXED' | 'AUTO';
  /** The fixed default, or the AUTO constant; null when AUTO is computed. */
  readonly defaultValue: number | null;
  readonly hardMinimum: number;
  readonly hardMaximum: number;
  readonly savedValue: number | null;
  /** Null only while an AUTO value needs a model that is not active yet. */
  readonly effectiveValue: number | null;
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
  readonly previousValue: number | null;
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

export class ConfigurationKeyUnknown extends Error {
  readonly code = 'CONFIGURATION_KEY_UNKNOWN';

  constructor(readonly key: string) {
    super(`Configuration key ${key} is not registered in the ConfigurationCatalog`);
    this.name = 'ConfigurationKeyUnknown';
  }
}

interface RegisteredKey {
  readonly key: string;
  readonly owner: 'source-evidence' | 'cognition-model' | 'cognition' | 'cognition-model-runner' | 'context';
  readonly unit: string;
  readonly applyMode: 'HOT' | 'NEXT_RUN' | 'NEXT_OPERATION';
  readonly defaultMode: 'FIXED' | 'AUTO';
  readonly defaultValue: number | null;
  readonly hardMinimum: number;
  readonly hardMaximum: number;
}

function cognitionKeyEntry(
  key: CognitionConfigurationKey,
  unit: string,
  owner: RegisteredKey['owner'] = 'cognition',
): RegisteredKey {
  const bounds = cognitionConfigurationKeyBounds(key);
  return {
    key,
    owner,
    unit,
    applyMode: 'NEXT_OPERATION',
    defaultMode: 'FIXED',
    defaultValue: bounds.defaultValue,
    hardMinimum: bounds.hardMinimum,
    hardMaximum: bounds.hardMaximum,
  };
}

function distillationKeyEntry(key: DistillationConfigurationKey, unit: string): RegisteredKey {
  const bounds = DISTILLATION_KEY_BOUNDS[key];
  return {
    key,
    owner: 'cognition',
    unit,
    applyMode: 'NEXT_OPERATION',
    defaultMode: 'AUTO',
    defaultValue: bounds.autoValue,
    hardMinimum: bounds.hardMinimum,
    hardMaximum: bounds.hardMaximum,
  };
}

function contextKeyEntry(key: ContextConfigurationKey, unit: string): RegisteredKey {
  const bounds = contextConfigurationKeyBounds(key);
  return {
    key,
    owner: 'context',
    unit,
    applyMode: bounds.applyMode,
    defaultMode: 'FIXED',
    defaultValue: bounds.defaultValue,
    hardMinimum: bounds.hardMinimum,
    hardMaximum: bounds.hardMaximum,
  };
}

/**
 * The F1 registry. Every later key joins only with its first real owner
 * consumer (implementation plan §9.5); there is deliberately no generic
 * key/value, JSON or SQL setter here.
 */
const REGISTERED_KEYS: readonly RegisteredKey[] = [
  {
    key: FILE_MAX_SIZE_MIB_KEY,
    owner: 'source-evidence',
    unit: 'MiB',
    applyMode: 'HOT',
    defaultMode: 'FIXED',
    defaultValue: FILE_MAX_SIZE_MIB_DEFAULT,
    hardMinimum: FILE_MAX_SIZE_MIB_MIN,
    hardMaximum: FILE_MAX_SIZE_MIB_MAX,
  },
  {
    key: COGNITION_MODEL_TIMEOUT_MS_KEY,
    owner: 'cognition-model',
    unit: 'ms',
    applyMode: 'NEXT_OPERATION',
    defaultMode: 'FIXED',
    defaultValue: COGNITION_MODEL_TIMEOUT_MS_DEFAULT,
    hardMinimum: COGNITION_MODEL_TIMEOUT_MS_MIN,
    hardMaximum: COGNITION_MODEL_TIMEOUT_MS_MAX,
  },
  // F1-05 (plan §9.5): the four cognition.* keys join with their real
  // consumers — the interpretation driver, the adapter attempt budget and
  // the MODEL runner lane.
  cognitionKeyEntry(COGNITION_INTERPRETATION_MAX_ROUNDS_KEY, 'rounds'),
  cognitionKeyEntry(COGNITION_MODEL_TOTAL_ATTEMPTS_KEY, 'attempts'),
  cognitionKeyEntry(COGNITION_MODEL_STRUCTURED_REPAIR_KEY, 'repairs'),
  cognitionKeyEntry(COGNITION_MODEL_CONCURRENCY_KEY, 'workers', 'cognition-model-runner'),
  // F1-07 (plan §9.5): the semantic rebase bound joins with its real
  // consumer — the head-CAS conflict path of the commit transaction.
  cognitionKeyEntry(COGNITION_SEMANTIC_REBASE_MAX_KEY, 'rebases'),
  // F1-06 (plan §9.5): the five distillation.* keys join with the window
  // planner / chunker consumers; AUTO always displays its effective number.
  distillationKeyEntry(DISTILLATION_TARGET_INPUT_TOKENS_KEY, 'tokens'),
  distillationKeyEntry(DISTILLATION_SYSTEM_RESERVE_TOKENS_KEY, 'tokens'),
  distillationKeyEntry(DISTILLATION_OUTPUT_RESERVE_TOKENS_KEY, 'tokens'),
  distillationKeyEntry(DISTILLATION_OVERLAP_TOKENS_KEY, 'tokens'),
  distillationKeyEntry(DISTILLATION_MAX_PARALLEL_CHUNKS_KEY, 'chunks'),
  // F1-08: Context's bounded build and retention have their first consumers.
  contextKeyEntry(CONTEXT_HARD_TIMEOUT_MS_KEY, 'ms'),
  contextKeyEntry(CONTEXT_OUTPUT_BUDGET_CHARS_KEY, 'chars'),
  contextKeyEntry(CONTEXT_MAX_ITEMS_KEY, 'items'),
  contextKeyEntry(CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY, 'days'),
];

const registeredKeySet = new Set(REGISTERED_KEYS.map((entry) => entry.key));
if (
  registeredKeySet.size !== REGISTERED_KEYS.length ||
  F1_CONFIGURATION_KEYS.some((key) => !registeredKeySet.has(key)) ||
  REGISTERED_KEYS.some((entry) => !(F1_CONFIGURATION_KEYS as readonly string[]).includes(entry.key))
) {
  throw new Error('ConfigurationCatalog registry and F1 configuration key vocabulary disagree');
}

/**
 * ConfigurationCatalog: the typed composition facade. It only aggregates
 * descriptions and routes each change to the owning Module's typed command;
 * validation failures keep the old effective value and leave a content-free
 * rejected revision row.
 */
export class ConfigurationCatalog {
  constructor(
    private readonly sourceEvidence: SourceEvidence,
    private readonly cognitionModelConfiguration: CognitionModelConfiguration,
    private readonly cognitionConfiguration: CognitionConfiguration,
    private readonly distillationConfiguration: DistillationConfiguration,
    private readonly contextConfiguration: ContextConfiguration,
  ) {}

  private isCognitionKey(key: string): key is CognitionConfigurationKey {
    return (COGNITION_CONFIGURATION_KEY_LIST as readonly string[]).includes(key);
  }

  private isDistillationKey(key: string): key is DistillationConfigurationKey {
    return (DISTILLATION_CONFIGURATION_KEY_LIST as readonly string[]).includes(key);
  }

  private isContextKey(key: string): key is ContextConfigurationKey {
    return (CONTEXT_CONFIGURATION_KEY_LIST as readonly string[]).includes(key);
  }

  /** Every registered key with saved/effective/default values and revision. */
  describe(): ConfigurationCatalogEntryView[] {
    return REGISTERED_KEYS.map((registered) => this.describeEntry(registered));
  }

  /** The effective value consumed by the file import path (HOT). */
  effectiveFileMaxSizeMiB(): number {
    return this.sourceEvidence.currentFileMaxSizeMiB();
  }

  /** The effective per-call model timeout consumed by the adapter (NEXT_OPERATION). */
  effectiveModelTimeoutMs(): number {
    return this.cognitionModelConfiguration.currentModelTimeoutMs();
  }

  /** The shared outbound budget consumed by the adapter (NEXT_OPERATION). */
  effectiveModelTotalAttempts(): number {
    return this.cognitionConfiguration.effective(COGNITION_MODEL_TOTAL_ATTEMPTS_KEY);
  }

  /** The structured repair bound consumed by the adapter (NEXT_OPERATION). */
  effectiveModelStructuredRepairs(): number {
    return this.cognitionConfiguration.effective(COGNITION_MODEL_STRUCTURED_REPAIR_KEY);
  }

  /** The MODEL lane concurrency consumed by the runner (F1: fixed at 1). */
  effectiveModelConcurrency(): number {
    return this.cognitionConfiguration.effective(COGNITION_MODEL_CONCURRENCY_KEY);
  }

  /** The effective distillation budgets consumed per operation (NEXT_OPERATION). */
  effectiveDistillationTargetInputTokens(): number | null {
    return this.distillationConfiguration.effectiveTargetInputTokens();
  }

  effectiveDistillationReserves(): {
    readonly systemReserveTokens: number;
    readonly outputReserveTokens: number;
  } {
    return this.distillationConfiguration.effectiveReserves();
  }

  effectiveContextHardTimeoutMs(): number {
    return this.contextConfiguration.effective(CONTEXT_HARD_TIMEOUT_MS_KEY);
  }

  effectiveContextOutputBudgetChars(): number {
    return this.contextConfiguration.effective(CONTEXT_OUTPUT_BUDGET_CHARS_KEY);
  }

  effectiveContextMaxItems(): number {
    return this.contextConfiguration.effective(CONTEXT_MAX_ITEMS_KEY);
  }

  effectiveContextPackReceiptRetentionDays(): number {
    return this.contextConfiguration.effective(CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY);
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
        error instanceof ConfigurationRevisionConflict ||
        error instanceof ConfigurationValueInvalid
      ) {
        const failed = input.changes.find((change) => change.key === error.key);
        if (failed !== undefined) {
          this.recordRejected(
            failed.key,
            failed.expectedRevision,
            error instanceof ConfigurationRevisionConflict
              ? 'REVISION_CONFLICT'
              : 'VALUE_INVALID',
          );
        }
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
      } else if (this.isCognitionKey(registered.key)) {
        this.cognitionConfiguration.reset(registered.key, input.expectedRevision);
      } else if (this.isDistillationKey(registered.key)) {
        this.distillationConfiguration.reset(registered.key, input.expectedRevision);
      } else if (this.isContextKey(registered.key)) {
        this.contextConfiguration.reset(registered.key, input.expectedRevision);
      } else {
        this.cognitionModelConfiguration.resetModelTimeoutMs(input.expectedRevision);
      }
    } catch (error) {
      if (error instanceof ConfigurationRevisionConflict) {
        this.recordRejected(registered.key, input.expectedRevision, 'REVISION_CONFLICT');
      }
      throw error;
    }
    return this.describe();
  }

  /** Content-free change history for one registered key. */
  history(key: string): ConfigurationRevisionView[] {
    this.registered(key);
    const revisions = this.isCognitionKey(key)
      ? this.cognitionConfiguration.history(key)
      : this.isDistillationKey(key)
        ? this.distillationConfiguration.history(key)
        : this.isContextKey(key)
          ? this.contextConfiguration.history(key)
        : key === FILE_MAX_SIZE_MIB_KEY
          ? this.sourceEvidence.fileMaxSizeRevisionHistory()
          : this.cognitionModelConfiguration.modelTimeoutRevisionHistory();
    return revisions.map((revision) => ({
      revisionId: revision.revisionId,
      key: revision.key,
      value: revision.valueJson === null ? null : (JSON.parse(revision.valueJson) as number),
      previousValue:
        revision.previousValueJson === null
          ? null
          : (JSON.parse(revision.previousValueJson) as number | null),
      expectedRevision: revision.expectedRevision,
      appliedRevision: revision.appliedRevision,
      applyMode: revision.applyMode,
      result: revision.result,
      reasonCode: revision.reasonCode,
      createdAtMs: revision.createdAtMs,
    }));
  }

  private describeEntry(registered: RegisteredKey): ConfigurationCatalogEntryView {
    const view = this.isCognitionKey(registered.key)
      ? this.cognitionConfiguration.view(registered.key)
      : this.isDistillationKey(registered.key)
        ? this.distillationConfiguration.view(registered.key)
        : this.isContextKey(registered.key)
          ? this.contextConfiguration.view(registered.key)
        : registered.key === FILE_MAX_SIZE_MIB_KEY
          ? this.sourceEvidence.fileMaxSizeMiB()
          : this.cognitionModelConfiguration.modelTimeoutMs();
    return {
      key: registered.key,
      owner: registered.owner,
      valueType: 'integer',
      unit: registered.unit,
      scope: 'USER_GLOBAL',
      visibility: 'STANDARD',
      applyMode: registered.applyMode,
      sensitivity: 'PUBLIC_CONFIG',
      defaultMode: registered.defaultMode,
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
    if (key === COGNITION_MODEL_TIMEOUT_MS_KEY) {
      this.cognitionModelConfiguration.configureModelTimeoutMs(value, expectedRevision);
      return;
    }
    if (this.isCognitionKey(key)) {
      this.cognitionConfiguration.configure(key, value, expectedRevision);
      return;
    }
    if (this.isDistillationKey(key)) {
      this.distillationConfiguration.configure(key, value, expectedRevision);
      return;
    }
    if (this.isContextKey(key)) {
      this.contextConfiguration.configure(key, value, expectedRevision);
      return;
    }
    throw new ConfigurationKeyUnknown(key);
  }

  private recordRejected(
    key: string,
    expectedRevision: number,
    reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT',
  ): void {
    if (key === FILE_MAX_SIZE_MIB_KEY) {
      this.sourceEvidence.recordRejectedFileMaxSizeRevision(expectedRevision, reasonCode);
      return;
    }
    if (this.isCognitionKey(key)) {
      this.cognitionConfiguration.recordRejected(key, expectedRevision, reasonCode);
      return;
    }
    if (this.isDistillationKey(key)) {
      this.distillationConfiguration.recordRejected(key, expectedRevision, reasonCode);
      return;
    }
    if (this.isContextKey(key)) {
      this.contextConfiguration.recordRejected(key, expectedRevision, reasonCode);
      return;
    }
    this.cognitionModelConfiguration.recordRejectedModelTimeoutRevision(expectedRevision, reasonCode);
  }

  private rejectInvalid(
    registered: RegisteredKey,
    expectedRevision: number,
    detail: string,
  ): ConfigurationValueInvalid {
    this.recordRejected(registered.key, expectedRevision, 'VALUE_INVALID');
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
