import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { CognitionModelConfiguration } from '../modules/cognition/cognition-model-port.js';
import { CognitionConfiguration } from '../modules/cognition/cognition.js';
import { ContextConfiguration } from '../modules/context/context-configuration.js';
import {
  DistillationConfiguration,
  type ActiveModelBudgets,
} from '../modules/cognition/distillation-configuration.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { ConfigurationCatalog } from './configuration-catalog.js';

describe('ConfigurationCatalog typed facade (F1-02)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let sourceEvidence: SourceEvidence;
  let catalog: ConfigurationCatalog;
  let activeBudgets: ActiveModelBudgets | null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-configuration-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
    const configurationStore = new SqliteConfigurationRepository(db);
    sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)),
      dataLifecycle,
      configurationStore,
    );
    activeBudgets = null;
    catalog = new ConfigurationCatalog(
      sourceEvidence,
      new CognitionModelConfiguration(configurationStore),
      new CognitionConfiguration(configurationStore),
      new DistillationConfiguration({
        configurationStore,
        activeModelBudgets: () => activeBudgets,
      }),
      new ContextConfiguration(configurationStore),
    );
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves the registered file.max_size_mib entry with its default effective value', () => {
    const entries = catalog.describe();
    expect(entries).toHaveLength(16);
    expect(entries[0]).toMatchObject({
      key: 'file.max_size_mib',
      owner: 'source-evidence',
      valueType: 'integer',
      unit: 'MiB',
      scope: 'USER_GLOBAL',
      applyMode: 'HOT',
      sensitivity: 'PUBLIC_CONFIG',
      defaultMode: 'FIXED',
      defaultValue: 10,
      hardMinimum: 1,
      hardMaximum: 64,
      savedValue: null,
      effectiveValue: 10,
      revision: 0,
      updatedAtMs: null,
    });
  });

  it('serves the F1-07 cognition.semantic_rebase.max entry with its fixed default and bounds', () => {
    const entry = catalog
      .describe()
      .find((candidate) => candidate.key === 'cognition.semantic_rebase.max');
    expect(entry).toMatchObject({
      owner: 'cognition',
      applyMode: 'NEXT_OPERATION',
      defaultMode: 'FIXED',
      defaultValue: 2,
      hardMinimum: 0,
      hardMaximum: 2,
      savedValue: null,
      effectiveValue: 2,
    });
    // The hard boundary is 0-2; anything wider is rejected before any write.
    expect(() =>
      catalog.change({
        changes: [{ key: 'cognition.semantic_rebase.max', value: 3, expectedRevision: 0 }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    const changed = catalog.change({
      changes: [{ key: 'cognition.semantic_rebase.max', value: 0, expectedRevision: 0 }],
    });
    expect(
      changed.find((candidate) => candidate.key === 'cognition.semantic_rebase.max'),
    ).toMatchObject({ savedValue: 0, effectiveValue: 0, revision: 1 });
  });

  it('saves a typed change with an expected revision and bumps the revision', () => {
    const entries = catalog.change({
      changes: [{ key: 'file.max_size_mib', value: 5, expectedRevision: 0 }],
    });
    expect(entries[0]).toMatchObject({
      savedValue: 5,
      effectiveValue: 5,
      revision: 1,
      updatedAtMs: expect.any(Number),
    });
    expect(sourceEvidence.currentFileMaxSizeMiB()).toBe(5);
    const history = catalog.history('file.max_size_mib');
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      key: 'file.max_size_mib',
      value: 5,
      expectedRevision: 0,
      appliedRevision: 1,
      applyMode: 'HOT',
      result: 'applied',
    });
  });

  it('rejects a stale expected revision and keeps the old effective value', () => {
    catalog.change({ changes: [{ key: 'file.max_size_mib', value: 5, expectedRevision: 0 }] });

    expect(() =>
      catalog.change({ changes: [{ key: 'file.max_size_mib', value: 8, expectedRevision: 0 }] }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_REVISION_CONFLICT' }));
    expect(catalog.describe()[0]).toMatchObject({
      savedValue: 5,
      effectiveValue: 5,
      revision: 1,
    });
    const history = catalog.history('file.max_size_mib');
    expect(history).toHaveLength(2);
    expect(history[1]).toMatchObject({
      value: null,
      expectedRevision: 0,
      appliedRevision: 1,
      result: 'rejected',
    });
  });

  it('rejects out-of-range values with the hard boundary', () => {
    for (const value of [0, 65, -1]) {
      expect(() =>
        catalog.change({ changes: [{ key: 'file.max_size_mib', value, expectedRevision: 0 }] }),
      ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    }
    expect(catalog.describe()[0]).toMatchObject({ savedValue: null, effectiveValue: 10, revision: 0 });
  });

  it('rejects unknown keys: no generic key/value, JSON or SQL setter exists', () => {
    for (const key of [
      // An unregistered future key remains unknown; Context's F1-08 keys are
      // intentionally no longer in this list because they now have consumers.
      'context.future_key',
      'app_settings',
      'dl_data_use_grants',
      'file.max_size_mib; DROP TABLE se_sources',
      '{"key": "file.max_size_mib"}',
    ]) {
      expect(() =>
        catalog.change({ changes: [{ key, value: 5, expectedRevision: 0 }] }),
      ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_KEY_UNKNOWN' }));
    }
    expect(catalog.describe()[0]).toMatchObject({ savedValue: null, effectiveValue: 10 });
  });

  it('resets to the default with an expected revision and records history', () => {
    catalog.change({ changes: [{ key: 'file.max_size_mib', value: 4, expectedRevision: 0 }] });

    const entries = catalog.reset({ key: 'file.max_size_mib', expectedRevision: 1 });
    expect(entries[0]).toMatchObject({ savedValue: null, effectiveValue: 10, revision: 2 });
    expect(sourceEvidence.currentFileMaxSizeMiB()).toBe(10);
    expect(catalog.history('file.max_size_mib')).toHaveLength(2);

    expect(() => catalog.reset({ key: 'file.max_size_mib', expectedRevision: 1 })).toThrowError(
      expect.objectContaining({ code: 'CONFIGURATION_REVISION_CONFLICT' }),
    );
    expect(catalog.describe()[0]).toMatchObject({ effectiveValue: 10, revision: 2 });
  });

  it('validates every key of a batch before saving anything atomically', () => {
    expect(() =>
      catalog.change({
        changes: [
          { key: 'file.max_size_mib', value: 6, expectedRevision: 0 },
          { key: 'context.future_key', value: 1500, expectedRevision: 0 },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_KEY_UNKNOWN' }));
    expect(catalog.describe()[0]).toMatchObject({ savedValue: null, effectiveValue: 10, revision: 0 });
    expect(catalog.history('file.max_size_mib')).toHaveLength(0);
  });

  it('persists saved values across reloads', () => {
    catalog.change({ changes: [{ key: 'file.max_size_mib', value: 3, expectedRevision: 0 }] });
    const reloadedLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
    const reloadedStore = new SqliteConfigurationRepository(db);
    const reloadedEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)),
      reloadedLifecycle,
      reloadedStore,
    );
    const reloaded = new ConfigurationCatalog(
      reloadedEvidence,
      new CognitionModelConfiguration(reloadedStore),
      new CognitionConfiguration(reloadedStore),
      new DistillationConfiguration({
        configurationStore: reloadedStore,
        activeModelBudgets: () => activeBudgets,
      }),
      new ContextConfiguration(reloadedStore),
    );
    expect(reloaded.describe()[0]).toMatchObject({
      savedValue: 3,
      effectiveValue: 3,
      revision: 1,
    });
  });

  it('serves the F1-04 cognition.model.timeout_ms entry with its Model Adapter owner and NEXT_OPERATION apply mode', () => {
    const entry = catalog.describe().find((candidate) => candidate.key === 'cognition.model.timeout_ms');
    expect(entry).toMatchObject({
      key: 'cognition.model.timeout_ms',
      owner: 'cognition-model',
      unit: 'ms',
      applyMode: 'NEXT_OPERATION',
      defaultValue: 30000,
      hardMinimum: 1000,
      hardMaximum: 120000,
      savedValue: null,
      effectiveValue: 30000,
      revision: 0,
    });
    expect(catalog.effectiveModelTimeoutMs()).toBe(30000);
  });

  it('saves, rejects and resets cognition.model.timeout_ms through the same CAS discipline', () => {
    const changed = catalog.change({
      changes: [{ key: 'cognition.model.timeout_ms', value: 45000, expectedRevision: 0 }],
    });
    const entry = changed.find((candidate) => candidate.key === 'cognition.model.timeout_ms');
    expect(entry).toMatchObject({ savedValue: 45000, effectiveValue: 45000, revision: 1 });
    expect(catalog.effectiveModelTimeoutMs()).toBe(45000);

    expect(() =>
      catalog.change({
        changes: [{ key: 'cognition.model.timeout_ms', value: 60000, expectedRevision: 0 }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_REVISION_CONFLICT' }));
    for (const value of [0, 999, 120001]) {
      expect(() =>
        catalog.change({
          changes: [{ key: 'cognition.model.timeout_ms', value, expectedRevision: 1 }],
        }),
      ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    }
    expect(catalog.effectiveModelTimeoutMs()).toBe(45000);

    const history = catalog.history('cognition.model.timeout_ms');
    expect(history.map((revision) => revision.result)).toEqual([
      'applied',
      'rejected',
      'rejected',
      'rejected',
      'rejected',
    ]);
    expect(history.map((revision) => ({
      previousValue: revision.previousValue,
      value: revision.value,
      reasonCode: revision.reasonCode,
    }))).toEqual([
      { previousValue: null, value: 45_000, reasonCode: 'APPLIED' },
      { previousValue: 45_000, value: null, reasonCode: 'REVISION_CONFLICT' },
      { previousValue: 45_000, value: null, reasonCode: 'VALUE_INVALID' },
      { previousValue: 45_000, value: null, reasonCode: 'VALUE_INVALID' },
      { previousValue: 45_000, value: null, reasonCode: 'VALUE_INVALID' },
    ]);

    const reset = catalog.reset({ key: 'cognition.model.timeout_ms', expectedRevision: 1 });
    expect(reset.find((candidate) => candidate.key === 'cognition.model.timeout_ms')).toMatchObject(
      { savedValue: null, effectiveValue: 30000, revision: 2 },
    );
    expect(catalog.effectiveModelTimeoutMs()).toBe(30000);
  });

  it('keeps both keys atomic in one batch: an invalid second key saves nothing', () => {
    expect(() =>
      catalog.change({
        changes: [
          { key: 'file.max_size_mib', value: 6, expectedRevision: 0 },
          { key: 'cognition.model.timeout_ms', value: 5, expectedRevision: 0 },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    expect(catalog.describe().find((entry) => entry.key === 'file.max_size_mib')).toMatchObject({
      savedValue: null,
      revision: 0,
    });
    expect(catalog.history('file.max_size_mib')).toHaveLength(0);
  });

  it('serves the four F1-05 cognition.* entries with their fixed defaults and bounds', () => {
    const entries = catalog.describe();
    const byKey = new Map(entries.map((entry) => [entry.key, entry]));
    expect(byKey.get('cognition.interpretation.max_rounds')).toMatchObject({
      owner: 'cognition',
      applyMode: 'NEXT_OPERATION',
      defaultValue: 3,
      hardMinimum: 1,
      hardMaximum: 3,
      savedValue: null,
      effectiveValue: 3,
    });
    expect(byKey.get('cognition.model.total_attempts')).toMatchObject({
      owner: 'cognition',
      applyMode: 'NEXT_OPERATION',
      defaultValue: 3,
      hardMinimum: 1,
      hardMaximum: 3,
      effectiveValue: 3,
    });
    expect(byKey.get('cognition.model.structured_repair')).toMatchObject({
      owner: 'cognition',
      applyMode: 'NEXT_OPERATION',
      defaultValue: 1,
      hardMinimum: 0,
      hardMaximum: 1,
      effectiveValue: 1,
    });
    expect(byKey.get('cognition.model.concurrency')).toMatchObject({
      owner: 'cognition-model-runner',
      applyMode: 'NEXT_OPERATION',
      defaultValue: 1,
      hardMinimum: 1,
      hardMaximum: 1,
      effectiveValue: 1,
    });
  });

  it('changes a cognition.* key through the owning typed command and consumes the effective value', () => {
    const entries = catalog.change({
      changes: [{ key: 'cognition.interpretation.max_rounds', value: 1, expectedRevision: 0 }],
    });
    const changed = entries.find((entry) => entry.key === 'cognition.interpretation.max_rounds');
    expect(changed).toMatchObject({ savedValue: 1, effectiveValue: 1, revision: 1 });
    expect(catalog.history('cognition.interpretation.max_rounds')).toHaveLength(1);

    expect(() =>
      catalog.change({
        changes: [{ key: 'cognition.interpretation.max_rounds', value: 2, expectedRevision: 0 }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_REVISION_CONFLICT' }));
    expect(() =>
      catalog.change({
        changes: [{ key: 'cognition.interpretation.max_rounds', value: 4, expectedRevision: 1 }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    // The failed attempts kept the old effective value and left rejected receipts.
    expect(
      entries.find((entry) => entry.key === 'cognition.interpretation.max_rounds')?.effectiveValue,
    ).toBe(1);
    expect(catalog.history('cognition.interpretation.max_rounds')).toHaveLength(3);

    const reset = catalog.reset({ key: 'cognition.interpretation.max_rounds', expectedRevision: 1 });
    expect(
      reset.find((entry) => entry.key === 'cognition.interpretation.max_rounds'),
    ).toMatchObject({ savedValue: null, effectiveValue: 3 });
  });

  it('exposes the adapter attempt budget and MODEL concurrency as consumed effective values', () => {
    expect(catalog.effectiveModelTotalAttempts()).toBe(3);
    expect(catalog.effectiveModelStructuredRepairs()).toBe(1);
    expect(catalog.effectiveModelConcurrency()).toBe(1);
    catalog.change({
      changes: [
        { key: 'cognition.model.total_attempts', value: 1, expectedRevision: 0 },
        { key: 'cognition.model.structured_repair', value: 0, expectedRevision: 0 },
      ],
    });
    expect(catalog.effectiveModelTotalAttempts()).toBe(1);
    expect(catalog.effectiveModelStructuredRepairs()).toBe(0);
    // F1 fixes the MODEL concurrency at 1; any other value is out of range.
    expect(() =>
      catalog.change({
        changes: [{ key: 'cognition.model.concurrency', value: 2, expectedRevision: 0 }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    expect(catalog.effectiveModelConcurrency()).toBe(1);
  });

  it('serves the five F1-06 distillation.* entries as AUTO with effective numbers', () => {
    const byKey = new Map(catalog.describe().map((entry) => [entry.key, entry]));
    // Without an active model the computed AUTO target/overlap honestly show
    // no number; the fixed AUTO reserves always display theirs.
    expect(byKey.get('distillation.target_input_tokens')).toMatchObject({
      owner: 'cognition',
      applyMode: 'NEXT_OPERATION',
      defaultMode: 'AUTO',
      defaultValue: null,
      hardMinimum: 512,
      hardMaximum: 16384,
      savedValue: null,
      effectiveValue: null,
    });
    expect(byKey.get('distillation.system_reserve_tokens')).toMatchObject({
      defaultMode: 'AUTO',
      defaultValue: 1024,
      hardMinimum: 256,
      hardMaximum: 4096,
      savedValue: null,
      effectiveValue: 1024,
    });
    expect(byKey.get('distillation.output_reserve_tokens')).toMatchObject({
      defaultMode: 'AUTO',
      defaultValue: 2048,
      hardMinimum: 256,
      hardMaximum: 8192,
      savedValue: null,
      effectiveValue: 2048,
    });
    expect(byKey.get('distillation.overlap_tokens')).toMatchObject({
      defaultMode: 'AUTO',
      defaultValue: null,
      hardMinimum: 0,
      hardMaximum: 512,
      savedValue: null,
      effectiveValue: null,
    });
    expect(byKey.get('distillation.max_parallel_chunks')).toMatchObject({
      defaultMode: 'AUTO',
      defaultValue: 1,
      hardMinimum: 1,
      hardMaximum: 1,
      savedValue: null,
      effectiveValue: 1,
    });
  });

  it('resolves the AUTO target and overlap from the active model window', () => {
    activeBudgets = { inputBudgetTokens: 8192, outputBudgetTokens: 4096 };
    // AUTO target = min(16384, 8192 - 1024 - 2048) = 5120; overlap = min(256, 640).
    expect(catalog.effectiveDistillationTargetInputTokens()).toBe(5120);
    const byKey = new Map(catalog.describe().map((entry) => [entry.key, entry]));
    expect(byKey.get('distillation.target_input_tokens')?.effectiveValue).toBe(5120);
    expect(byKey.get('distillation.overlap_tokens')?.effectiveValue).toBe(256);
  });

  it('validates manual distillation overrides against range and cross-field rules', () => {
    activeBudgets = { inputBudgetTokens: 8192, outputBudgetTokens: 4096 };
    // Hard range: target below the 512 floor is rejected.
    expect(() =>
      catalog.change({
        changes: [{ key: 'distillation.target_input_tokens', value: 256, expectedRevision: 0 }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    // Capability formula: the manual target may not exceed window - reserves.
    expect(() =>
      catalog.change({
        changes: [{ key: 'distillation.target_input_tokens', value: 6000, expectedRevision: 0 }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    // The output reserve must stay below the active model output cap.
    expect(() =>
      catalog.change({
        changes: [{ key: 'distillation.output_reserve_tokens', value: 4096, expectedRevision: 0 }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    // Overlap above one quarter of the effective target is rejected: with a
    // manual 512 target the overlap cap is min(512, 128) = 128.
    catalog.change({
      changes: [{ key: 'distillation.target_input_tokens', value: 512, expectedRevision: 0 }],
    });
    expect(() =>
      catalog.change({
        changes: [{ key: 'distillation.overlap_tokens', value: 256, expectedRevision: 0 }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    // F1 fixes parallel chunks at 1.
    expect(() =>
      catalog.change({
        changes: [{ key: 'distillation.max_parallel_chunks', value: 2, expectedRevision: 0 }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    // A valid manual target within the capability formula applies with a CAS.
    const changed = catalog.change({
      changes: [{ key: 'distillation.target_input_tokens', value: 2048, expectedRevision: 1 }],
    });
    const target = changed.find((entry) => entry.key === 'distillation.target_input_tokens');
    expect(target).toMatchObject({ savedValue: 2048, effectiveValue: 2048, revision: 2 });
    // The overlap AUTO now resolves against the manual target: min(256, 256).
    expect(catalog.describe().find((entry) => entry.key === 'distillation.overlap_tokens'))
      .toMatchObject({ effectiveValue: 256 });
    const reset = catalog.reset({ key: 'distillation.target_input_tokens', expectedRevision: 2 });
    expect(reset.find((entry) => entry.key === 'distillation.target_input_tokens'))
      .toMatchObject({ savedValue: null, effectiveValue: 5120 });
  });

  it('registers and consumes all four Context keys with their fixed bounds and apply modes', () => {
    const byKey = new Map(catalog.describe().map((entry) => [entry.key, entry]));
    expect(byKey.get('context.hard_timeout_ms')).toMatchObject({
      owner: 'context', applyMode: 'NEXT_RUN', defaultValue: 1500, hardMinimum: 250, hardMaximum: 1500,
    });
    expect(byKey.get('context.output_budget_chars')).toMatchObject({
      owner: 'context', applyMode: 'NEXT_RUN', defaultValue: 2200, hardMinimum: 256, hardMaximum: 2200,
    });
    expect(byKey.get('context.max_items')).toMatchObject({
      owner: 'context', applyMode: 'NEXT_RUN', defaultValue: 20, hardMinimum: 1, hardMaximum: 20,
    });
    expect(byKey.get('context.pack_receipt_retention_days')).toMatchObject({
      owner: 'context', applyMode: 'HOT', defaultValue: 30, hardMinimum: 1, hardMaximum: 30,
    });

    catalog.change({
      changes: [
        { key: 'context.hard_timeout_ms', value: 250, expectedRevision: 0 },
        { key: 'context.output_budget_chars', value: 256, expectedRevision: 0 },
        { key: 'context.max_items', value: 1, expectedRevision: 0 },
        { key: 'context.pack_receipt_retention_days', value: 1, expectedRevision: 0 },
      ],
    });
    expect(catalog.effectiveContextHardTimeoutMs()).toBe(250);
    expect(catalog.effectiveContextOutputBudgetChars()).toBe(256);
    expect(catalog.effectiveContextMaxItems()).toBe(1);
    expect(catalog.effectiveContextPackReceiptRetentionDays()).toBe(1);
  });
});
