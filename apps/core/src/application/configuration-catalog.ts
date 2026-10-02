import {
  COGNITION_CONFIGURATION_KEY_LIST,
  COGNITION_INTERPRETATION_MAX_ROUNDS_KEY,
  COGNITION_MODEL_CONCURRENCY_KEY,
  COGNITION_MODEL_STRUCTURED_REPAIR_KEY,
  COGNITION_MODEL_TOTAL_ATTEMPTS_KEY,
  COGNITION_SEMANTIC_REBASE_MAX_KEY,
  type CognitionConfiguration,
  type CognitionConfigurationKey,
  cognitionConfigurationKeyBounds,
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
  type ContextConfiguration,
  type ContextConfigurationKey,
  contextConfigurationKeyBounds,
} from '../modules/context/context-configuration.js';
import {
  CONTEXT_HARD_TIMEOUT_MS_KEY,
  CONTEXT_MAX_ITEMS_KEY,
  CONTEXT_OUTPUT_BUDGET_CHARS_KEY,
  CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY,
} from '../modules/context/context-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { AutonomyMode } from '../modules/user-control/autonomy-policy.js';
import type { AutonomyEnvelope } from '../modules/user-control/autonomy-envelope.js';
import type { EvolutionConfiguration } from '../modules/evolution/evolution-configuration.js';
import type { NudgeLimit } from '../modules/evolution/evolution-configuration.js';
import { STORAGE_WARNING_BUDGET_GIB_KEY, type StorageWarningConfiguration } from '../modules/data-lifecycle/storage-warning-configuration.js';
import {
  AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_DEFAULT,
  AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY,
  AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_MAX,
  AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_MIN,
  type AgentRuntimeConfiguration,
} from '../modules/agent-runtime/agent-runtime-configuration.js';
import {
  FILE_MAX_SIZE_MIB_DEFAULT,
  FILE_MAX_SIZE_MIB_KEY,
  FILE_MAX_SIZE_MIB_MAX,
  FILE_MAX_SIZE_MIB_MIN,
} from '../modules/source-evidence/source-evidence-contract.js';
import { F1_CONFIGURATION_KEYS } from './configuration-keys.js';
import {
  CONFIGURATION_HISTORY_PAGE_DEFAULT,
  type ConfigurationHistoryPageRequest,
  ConfigurationRevisionConflict,
  type ConfigurationRevisionPage,
  ConfigurationValueInvalid,
} from './configuration-store.js';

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
  readonly reasonCode: 'APPLIED' | 'VALUE_INVALID' | 'REVISION_CONFLICT' | 'HISTORICAL_REJECTED_REASON_UNAVAILABLE';
  readonly createdAtMs: number;
}

export interface ConfigurationHistoryPageView {
  readonly revisions: readonly ConfigurationRevisionView[];
  readonly nextCursor: string | null;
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
  readonly owner: 'source-evidence' | 'cognition-model' | 'cognition' | 'cognition-model-runner' | 'context' | 'agent-runtime' | 'data-lifecycle';
  readonly unit: string;
  readonly applyMode: 'HOT' | 'NEXT_RUN' | 'NEXT_OPERATION';
  readonly defaultMode: 'FIXED' | 'AUTO';
  readonly defaultValue: number | null;
  readonly hardMinimum: number;
  readonly hardMaximum: number;
}

function cognitionKeyEntry(key: CognitionConfigurationKey, unit: string, owner: RegisteredKey['owner'] = 'cognition'): RegisteredKey {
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
 * Registry of configuration keys consumed by typed owners. Changes route
 * through those owners rather than a generic key/value, JSON or SQL setter.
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
  // Interpretation rounds, adapter attempts and the MODEL runner lane.
  cognitionKeyEntry(COGNITION_INTERPRETATION_MAX_ROUNDS_KEY, 'rounds'),
  cognitionKeyEntry(COGNITION_MODEL_TOTAL_ATTEMPTS_KEY, 'attempts'),
  cognitionKeyEntry(COGNITION_MODEL_STRUCTURED_REPAIR_KEY, 'repairs'),
  cognitionKeyEntry(COGNITION_MODEL_CONCURRENCY_KEY, 'workers', 'cognition-model-runner'),
  // Head-CAS conflict bound inside the commit transaction.
  cognitionKeyEntry(COGNITION_SEMANTIC_REBASE_MAX_KEY, 'rebases'),
  // Window planner and chunker budgets; AUTO resolves against the active model.
  distillationKeyEntry(DISTILLATION_TARGET_INPUT_TOKENS_KEY, 'tokens'),
  distillationKeyEntry(DISTILLATION_SYSTEM_RESERVE_TOKENS_KEY, 'tokens'),
  distillationKeyEntry(DISTILLATION_OUTPUT_RESERVE_TOKENS_KEY, 'tokens'),
  distillationKeyEntry(DISTILLATION_OVERLAP_TOKENS_KEY, 'tokens'),
  distillationKeyEntry(DISTILLATION_MAX_PARALLEL_CHUNKS_KEY, 'chunks'),
  // Context build and receipt retention bounds.
  contextKeyEntry(CONTEXT_HARD_TIMEOUT_MS_KEY, 'ms'),
  contextKeyEntry(CONTEXT_OUTPUT_BUDGET_CHARS_KEY, 'chars'),
  contextKeyEntry(CONTEXT_MAX_ITEMS_KEY, 'items'),
  contextKeyEntry(CONTEXT_PACK_RECEIPT_RETENTION_DAYS_KEY, 'days'),
  {
    key: AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY,
    owner: 'agent-runtime',
    unit: 'attempts',
    applyMode: 'NEXT_RUN',
    defaultMode: 'FIXED',
    defaultValue: AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_DEFAULT,
    hardMinimum: AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_MIN,
    hardMaximum: AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_MAX,
  },
  {
    key: STORAGE_WARNING_BUDGET_GIB_KEY,
    owner: 'data-lifecycle',
    unit: 'GiB',
    applyMode: 'HOT',
    defaultMode: 'FIXED',
    defaultValue: 0,
    hardMinimum: 0,
    hardMaximum: 1024,
  },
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
    private readonly cognitionConfiguration: CognitionConfiguration,
    private readonly distillationConfiguration: DistillationConfiguration,
    private readonly contextConfiguration: ContextConfiguration,
    private readonly agentRuntimeConfiguration: AgentRuntimeConfiguration,
    private readonly evolutionConfiguration: EvolutionConfiguration,
    private readonly storageWarningConfiguration: StorageWarningConfiguration,
  ) {}

  evolutionSettings() {
    return this.evolutionConfiguration.read();
  }

  storageWarningBudgetGiB(): number {
    return this.storageWarningConfiguration.view().effectiveValue;
  }

  configureEvolutionNudgeLimit(input: { readonly limit: NudgeLimit; readonly expectedRevision: number }): number {
    return this.evolutionConfiguration.configureNudgeLimit(input);
  }

  configureEvolution(input: {
    readonly mode: AutonomyMode;
    readonly remoteAttemptBudget: number;
    readonly envelope?: AutonomyEnvelope;
    readonly expectedAutonomyRevision?: number;
  }): void {
    this.evolutionConfiguration.configure(input);
  }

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

  /** One synchronous NEXT_RUN snapshot consumed by AgentRuntime when a Run is first created. */
  effectiveContextRunBudget(): {
    readonly refreshLimit: number;
    readonly contextConfigRevision: number;
    readonly contextTimeoutMs: number;
    readonly contextMaxItems: number;
    readonly contextMaxChars: number;
  } {
    const timeout = this.contextConfiguration.view(CONTEXT_HARD_TIMEOUT_MS_KEY);
    const maxItems = this.contextConfiguration.view(CONTEXT_MAX_ITEMS_KEY);
    const maxChars = this.contextConfiguration.view(CONTEXT_OUTPUT_BUDGET_CHARS_KEY);
    const refreshLimit = this.agentRuntimeConfiguration.view();
    return {
      refreshLimit: refreshLimit.effectiveValue,
      contextConfigRevision: timeout.revision + maxItems.revision + maxChars.revision + refreshLimit.revision,
      contextTimeoutMs: timeout.effectiveValue,
      contextMaxItems: maxItems.effectiveValue,
      contextMaxChars: maxChars.effectiveValue,
    };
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
        throw this.rejectInvalid(registered, change.expectedRevision, 'value must be an integer');
      }
      if (change.value < registered.hardMinimum || change.value > registered.hardMaximum) {
        throw this.rejectInvalid(registered, change.expectedRevision, `integer ${registered.hardMinimum}-${registered.hardMaximum} required`);
      }
    }
    // The batch commits through the owners in one transaction: a failure
    // anywhere keeps every old effective value. The rejected receipt is
    // recorded after the failed transaction, so it survives the rollback.
    try {
      this.sourceEvidence.transactConfiguration(() => {
        this.distillationConfiguration.configureBatch(
          input.changes.flatMap((change) => (this.isDistillationKey(change.key) ? [{ ...change, key: change.key }] : [])),
        );
        for (const change of input.changes) {
          if (!this.isDistillationKey(change.key)) this.route(change.key, change.value, change.expectedRevision);
        }
      });
    } catch (error) {
      if (error instanceof ConfigurationRevisionConflict || error instanceof ConfigurationValueInvalid) {
        const failed = input.changes.find((change) => change.key === error.key);
        if (failed !== undefined) {
          this.recordRejected(failed.key, failed.expectedRevision, error instanceof ConfigurationRevisionConflict ? 'REVISION_CONFLICT' : 'VALUE_INVALID');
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
      } else if (registered.key === AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY) {
        this.agentRuntimeConfiguration.reset(input.expectedRevision);
      } else if (registered.key === STORAGE_WARNING_BUDGET_GIB_KEY) {
        this.storageWarningConfiguration.reset(input.expectedRevision);
      } else {
        throw new ConfigurationKeyUnknown(registered.key);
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
  history(key: string, input: ConfigurationHistoryPageRequest = { cursor: null, limit: CONFIGURATION_HISTORY_PAGE_DEFAULT }): ConfigurationHistoryPageView {
    this.registered(key);
    const page = this.historyFor(key, input);
    return {
      revisions: page.revisions.map((revision) => ({
        revisionId: revision.revisionId,
        key: revision.key,
        value: revision.valueJson === null ? null : (JSON.parse(revision.valueJson) as number),
        previousValue: revision.previousValueJson === null ? null : (JSON.parse(revision.previousValueJson) as number | null),
        expectedRevision: revision.expectedRevision,
        appliedRevision: revision.appliedRevision,
        applyMode: revision.applyMode,
        result: revision.result,
        reasonCode: revision.reasonCode,
        createdAtMs: revision.createdAtMs,
      })),
      nextCursor: page.nextCursor,
    };
  }

  private describeEntry(registered: RegisteredKey): ConfigurationCatalogEntryView {
    const view = this.viewFor(registered.key);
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
    if (this.isCognitionKey(key)) {
      this.cognitionConfiguration.configure(key, value, expectedRevision);
      return;
    }
    if (this.isContextKey(key)) {
      this.contextConfiguration.configure(key, value, expectedRevision);
      return;
    }
    if (key === AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY) {
      this.agentRuntimeConfiguration.configure(value, expectedRevision);
      return;
    }
    if (key === STORAGE_WARNING_BUDGET_GIB_KEY) {
      this.storageWarningConfiguration.configure(value, expectedRevision);
      return;
    }
    throw new ConfigurationKeyUnknown(key);
  }

  private historyFor(key: string, input: ConfigurationHistoryPageRequest): ConfigurationRevisionPage {
    if (key === FILE_MAX_SIZE_MIB_KEY) {
      return this.sourceEvidence.fileMaxSizeRevisionHistory(input);
    }
    if (this.isCognitionKey(key)) {
      return this.cognitionConfiguration.history(key, input);
    }
    if (this.isDistillationKey(key)) {
      return this.distillationConfiguration.history(key, input);
    }
    if (this.isContextKey(key)) {
      return this.contextConfiguration.history(key, input);
    }
    if (key === AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY) return this.agentRuntimeConfiguration.history(input);
    if (key === STORAGE_WARNING_BUDGET_GIB_KEY) return this.storageWarningConfiguration.history(input);
    throw new ConfigurationKeyUnknown(key);
  }

  private viewFor(key: string): {
    readonly savedValue: number | null;
    readonly effectiveValue: number | null;
    readonly revision: number;
    readonly updatedAtMs: number | null;
  } {
    if (key === FILE_MAX_SIZE_MIB_KEY) {
      return this.sourceEvidence.fileMaxSizeMiB();
    }
    if (this.isCognitionKey(key)) {
      return this.cognitionConfiguration.view(key);
    }
    if (this.isDistillationKey(key)) {
      return this.distillationConfiguration.view(key);
    }
    if (this.isContextKey(key)) {
      return this.contextConfiguration.view(key);
    }
    if (key === AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY) return this.agentRuntimeConfiguration.view();
    if (key === STORAGE_WARNING_BUDGET_GIB_KEY) return this.storageWarningConfiguration.view();
    throw new ConfigurationKeyUnknown(key);
  }

  private recordRejected(key: string, expectedRevision: number, reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT'): void {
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
    if (key === AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY) {
      this.agentRuntimeConfiguration.recordRejected(expectedRevision, reasonCode);
      return;
    }
    if (key === STORAGE_WARNING_BUDGET_GIB_KEY) {
      this.storageWarningConfiguration.recordRejected(expectedRevision, reasonCode);
      return;
    }
    throw new ConfigurationKeyUnknown(key);
  }

  private rejectInvalid(registered: RegisteredKey, expectedRevision: number, detail: string): ConfigurationValueInvalid {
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
