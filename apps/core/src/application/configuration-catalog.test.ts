import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteConfigurationRepository } from '../adapters/sqlite/configuration-repository.js';
import { SqliteDataLifecycleRepository } from '../adapters/sqlite/data-lifecycle-repository.js';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqliteSourceEvidenceRepository } from '../adapters/sqlite/source-evidence-repository.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { CognitionConfiguration } from '../modules/cognition/cognition.js';
import { type ActiveModelBudgets, DistillationConfiguration } from '../modules/cognition/distillation-configuration.js';
import { ContextConfiguration } from '../modules/context/context-configuration.js';
import { AgentRuntimeConfiguration } from '../modules/agent-runtime/agent-runtime-configuration.js';
import { EvolutionConfiguration } from '../modules/evolution/evolution-configuration.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { StorageWarningConfiguration } from '../modules/data-lifecycle/storage-warning-configuration.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { ReadModelStore } from '../support/read-models/read-model-store.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { ConfigurationChangesCommandSchema } from '../adapters/loopback-http/contracts/user-control.js';
import { ConfigurationCatalog } from './configuration-catalog.js';

describe('ConfigurationCatalog typed facade (F1-02)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let dbOwned: SqliteDatabase | null;
  let sourceEvidence: SourceEvidence;
  let catalog: ConfigurationCatalog;
  let activeBudgets: ActiveModelBudgets | null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-configuration-'));
    dbOwned = null;
    try {
      db = openDatabase(join(dir, 'test.db'), 5000);
      dbOwned = db;
      runMigrations(db, defaultMigrationsDir);
      const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
      const configurationStore = new SqliteConfigurationRepository(db);
      sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)), dataLifecycle, configurationStore);
      activeBudgets = null;
      catalog = new ConfigurationCatalog(
        sourceEvidence,
        new CognitionConfiguration(configurationStore),
        new DistillationConfiguration({
          configurationStore,
          activeModelBudgets: () => activeBudgets,
        }),
        new ContextConfiguration(configurationStore),
        new AgentRuntimeConfiguration(configurationStore),
        new EvolutionConfiguration(configurationStore),
        new StorageWarningConfiguration(configurationStore),
      );
    } catch (error) {
      productionResourceCleanupPolicy.rethrow(error, 'configuration catalog fixture setup and cleanup failed', [
        () => {
          if (dbOwned?.isOpen === true) dbOwned.close();
        },
        () => rmSync(dir, { recursive: true, force: true }),
      ]);
    }
  });

  afterEach(() => {
    productionResourceCleanupPolicy.run('configuration catalog fixture cleanup failed', [
      () => {
        if (dbOwned?.isOpen === true) dbOwned.close();
      },
      () => rmSync(dir, { recursive: true, force: true }),
    ]);
  });

  it('serves the registered file.max_size_mib entry with its default effective value', () => {
    const entries = catalog.describe();
    expect(entries).toHaveLength(17);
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

  it('keeps the storage warning disabled by default and applies bounded changes with CAS', () => {
    const key = 'storage.warning_budget_gib';
    expect(catalog.describe().find((entry) => entry.key === key)).toMatchObject({
      owner: 'data-lifecycle',
      unit: 'GiB',
      applyMode: 'HOT',
      defaultValue: 0,
      hardMinimum: 0,
      hardMaximum: 1024,
      savedValue: null,
      effectiveValue: 0,
      revision: 0,
    });
    expect(catalog.storageWarningBudgetGiB()).toBe(0);
    catalog.change({ changes: [{ key, value: 1, expectedRevision: 0 }] });
    expect(catalog.storageWarningBudgetGiB()).toBe(1);
    expect(() => catalog.change({ changes: [{ key, value: 2, expectedRevision: 0 }] })).toThrowError(
      expect.objectContaining({ code: 'CONFIGURATION_REVISION_CONFLICT' }),
    );
    expect(() => catalog.change({ changes: [{ key, value: 1025, expectedRevision: 1 }] })).toThrowError(
      expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }),
    );
    catalog.reset({ key, expectedRevision: 1 });
    expect(catalog.storageWarningBudgetGiB()).toBe(0);
    expect(catalog.history(key).revisions).toHaveLength(4);
  });

  it('serves the F1-07 cognition.semantic_rebase.max entry with its fixed default and bounds', () => {
    const entry = catalog.describe().find((candidate) => candidate.key === 'cognition.semantic_rebase.max');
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
    expect(changed.find((candidate) => candidate.key === 'cognition.semantic_rebase.max')).toMatchObject({
      savedValue: 0,
      effectiveValue: 0,
      revision: 1,
    });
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
    expect(history.revisions).toHaveLength(1);
    expect(history.revisions[0]).toMatchObject({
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

    expect(() => catalog.change({ changes: [{ key: 'file.max_size_mib', value: 8, expectedRevision: 0 }] })).toThrowError(
      expect.objectContaining({ code: 'CONFIGURATION_REVISION_CONFLICT' }),
    );
    expect(catalog.describe()[0]).toMatchObject({
      savedValue: 5,
      effectiveValue: 5,
      revision: 1,
    });
    const history = catalog.history('file.max_size_mib');
    expect(history.revisions).toHaveLength(2);
    expect(history.revisions[0]).toMatchObject({
      value: null,
      expectedRevision: 0,
      appliedRevision: 1,
      result: 'rejected',
    });
  });

  it('pages 10,001 revisions through one stable snapshot while concurrent appends occur', () => {
    const key = 'file.max_size_mib';
    const insertRevisions = (rows: readonly { readonly id: string; readonly createdAtMs: number }[]) => {
      db.transaction(() =>
        db.runMany(
          `INSERT INTO app_configuration_revisions
             (revision_id, key, value_json, expected_revision, applied_revision,
              apply_mode, result, created_at_ms, previous_value_json, reason_code)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          rows.map((row, index) => [row.id, key, String((index % 63) + 1), index, index + 1, 'HOT', 'applied', row.createdAtMs, null, 'APPLIED']),
        ),
      );
    };
    const baselineRows = Array.from({ length: 10_001 }, (_, index) => ({
      id: `baseline-${String(index + 1).padStart(5, '0')}`,
      createdAtMs: 1_000 + Math.floor(index / 4),
    }));
    insertRevisions(baselineRows);

    const observed: string[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let pageNumber = 0;
    do {
      const page = catalog.history(key, { cursor, limit: 100 });
      pageNumber += 1;
      expect(page.revisions.length).toBeLessThanOrEqual(100);
      observed.push(...page.revisions.map((revision) => revision.revisionId));
      if (pageNumber === 1) insertRevisions([{ id: 'concurrent-first', createdAtMs: 99_999 }]);
      if (pageNumber === 50) insertRevisions([{ id: 'concurrent-middle', createdAtMs: 1_500 }]);
      if (page.nextCursor === null) insertRevisions([{ id: 'concurrent-tail', createdAtMs: 0 }]);
      cursor = page.nextCursor;
      if (cursor !== null) {
        expect(seenCursors.has(cursor)).toBe(false);
        seenCursors.add(cursor);
      }
    } while (cursor !== null);

    expect(pageNumber).toBe(101);
    expect(observed).toEqual(baselineRows.map((row) => row.id).reverse());
    expect(new Set(observed).size).toBe(10_001);

    const freshObserved: string[] = [];
    cursor = null;
    do {
      const page = catalog.history(key, { cursor, limit: 100 });
      freshObserved.push(...page.revisions.map((revision) => revision.revisionId));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(new Set(freshObserved).size).toBe(10_004);
    expect(freshObserved).toEqual(expect.arrayContaining(['concurrent-first', 'concurrent-middle', 'concurrent-tail']));
  });

  it('rejects out-of-range values with the hard boundary', () => {
    for (const value of [0, 65, -1]) {
      expect(() => catalog.change({ changes: [{ key: 'file.max_size_mib', value, expectedRevision: 0 }] })).toThrowError(
        expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }),
      );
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
      expect(() => catalog.change({ changes: [{ key, value: 5, expectedRevision: 0 }] })).toThrowError(
        expect.objectContaining({ code: 'CONFIGURATION_KEY_UNKNOWN' }),
      );
    }
    expect(catalog.describe()[0]).toMatchObject({ savedValue: null, effectiveValue: 10 });
  });

  it('resets to the default with an expected revision and records history', () => {
    catalog.change({ changes: [{ key: 'file.max_size_mib', value: 4, expectedRevision: 0 }] });

    const entries = catalog.reset({ key: 'file.max_size_mib', expectedRevision: 1 });
    expect(entries[0]).toMatchObject({ savedValue: null, effectiveValue: 10, revision: 2 });
    expect(sourceEvidence.currentFileMaxSizeMiB()).toBe(10);
    expect(catalog.history('file.max_size_mib').revisions).toHaveLength(2);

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
    expect(catalog.history('file.max_size_mib').revisions).toHaveLength(0);
  });

  it('persists saved values across reloads', () => {
    catalog.change({ changes: [{ key: 'file.max_size_mib', value: 3, expectedRevision: 0 }] });
    const reloadedLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
    const reloadedStore = new SqliteConfigurationRepository(db);
    const reloadedEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)), reloadedLifecycle, reloadedStore);
    const reloaded = new ConfigurationCatalog(
      reloadedEvidence,
      new CognitionConfiguration(reloadedStore),
      new DistillationConfiguration({
        configurationStore: reloadedStore,
        activeModelBudgets: () => activeBudgets,
      }),
      new ContextConfiguration(reloadedStore),
      new AgentRuntimeConfiguration(reloadedStore),
      new EvolutionConfiguration(reloadedStore),
      new StorageWarningConfiguration(reloadedStore),
    );
    expect(reloaded.describe()[0]).toMatchObject({
      savedValue: 3,
      effectiveValue: 3,
      revision: 1,
    });
  });

  it('keeps both keys atomic in one batch: an invalid second key saves nothing', () => {
    expect(() =>
      catalog.change({
        changes: [
          { key: 'file.max_size_mib', value: 6, expectedRevision: 0 },
          { key: 'cognition.interpretation.max_rounds', value: 0, expectedRevision: 0 },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    expect(catalog.describe().find((entry) => entry.key === 'file.max_size_mib')).toMatchObject({
      savedValue: null,
      revision: 0,
    });
    expect(catalog.history('file.max_size_mib').revisions).toHaveLength(0);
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
    expect(catalog.history('cognition.interpretation.max_rounds').revisions).toHaveLength(1);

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
    expect(catalog.describe().find((entry) => entry.key === 'cognition.interpretation.max_rounds')).toMatchObject({
      savedValue: 1,
      effectiveValue: 1,
      revision: 1,
    });
    expect(catalog.history('cognition.interpretation.max_rounds').revisions).toHaveLength(3);

    const reset = catalog.reset({ key: 'cognition.interpretation.max_rounds', expectedRevision: 1 });
    expect(reset.find((entry) => entry.key === 'cognition.interpretation.max_rounds')).toMatchObject({
      savedValue: null,
      effectiveValue: 3,
    });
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
    expect(catalog.describe().find((entry) => entry.key === 'distillation.overlap_tokens')).toMatchObject({
      effectiveValue: 256,
    });
    const reset = catalog.reset({ key: 'distillation.target_input_tokens', expectedRevision: 2 });
    expect(reset.find((entry) => entry.key === 'distillation.target_input_tokens')).toMatchObject({
      savedValue: null,
      effectiveValue: 5120,
    });
  });

  it('rejects a target change that would invalidate an already-saved overlap', () => {
    activeBudgets = { inputBudgetTokens: 8192, outputBudgetTokens: 8192 };
    catalog.change({
      changes: [{ key: 'distillation.overlap_tokens', value: 256, expectedRevision: 0 }],
    });

    expect(() =>
      catalog.change({
        changes: [{ key: 'distillation.target_input_tokens', value: 512, expectedRevision: 0 }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID', key: 'distillation.target_input_tokens' }));
    expect(catalog.describe().find((entry) => entry.key === 'distillation.target_input_tokens')).toMatchObject({
      savedValue: null,
      revision: 0,
    });
    expect(catalog.describe().find((entry) => entry.key === 'distillation.overlap_tokens')).toMatchObject({
      savedValue: 256,
      revision: 1,
    });
  });

  it('rejects a reserve change that would invalidate an already-saved target', () => {
    activeBudgets = { inputBudgetTokens: 8192, outputBudgetTokens: 8192 };
    catalog.change({
      changes: [{ key: 'distillation.target_input_tokens', value: 5120, expectedRevision: 0 }],
    });

    expect(() =>
      catalog.change({
        changes: [{ key: 'distillation.system_reserve_tokens', value: 4096, expectedRevision: 0 }],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID', key: 'distillation.system_reserve_tokens' }));
    expect(catalog.describe().find((entry) => entry.key === 'distillation.target_input_tokens')).toMatchObject({
      savedValue: 5120,
      revision: 1,
    });
    expect(catalog.describe().find((entry) => entry.key === 'distillation.system_reserve_tokens')).toMatchObject({
      savedValue: null,
      revision: 0,
    });
  });

  if (process.platform === 'win32') {
    it('rolls back distillation values and history when another configuration owner rejects the batch', () => {
      activeBudgets = { inputBudgetTokens: 8192, outputBudgetTokens: 4096 };
      const target = 'distillation.target_input_tokens';
      const overlap = 'distillation.overlap_tokens';
      catalog.change({
        changes: [
          { key: target, value: 2048, expectedRevision: 0 },
          { key: overlap, value: 512, expectedRevision: 0 },
        ],
      });
      expect(() =>
        catalog.change(
          ConfigurationChangesCommandSchema.parse({
            changes: [
              { key: 'file.max_size_mib', value: 20, expectedRevision: 99 },
              { key: target, value: 512, expectedRevision: 1 },
              { key: overlap, value: 128, expectedRevision: 1 },
            ],
          }),
        ),
      ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_REVISION_CONFLICT', key: 'file.max_size_mib' }));
      expect(catalog.describe().find((entry) => entry.key === target)).toMatchObject({ savedValue: 2048, revision: 1 });
      expect(catalog.describe().find((entry) => entry.key === overlap)).toMatchObject({ savedValue: 512, revision: 1 });
      expect(catalog.history(target).revisions).toHaveLength(1);
      expect(catalog.history(overlap).revisions).toHaveLength(1);
      expect(catalog.history('file.max_size_mib').revisions).toEqual([
        expect.objectContaining({
          result: 'rejected',
          reasonCode: 'REVISION_CONFLICT',
          expectedRevision: 99,
        }),
      ]);
    });

    it('keeps the distillation owner atomic when called directly with a stale or duplicate batch', () => {
      const store = new SqliteConfigurationRepository(db);
      const owner = new DistillationConfiguration({
        configurationStore: store,
        activeModelBudgets: () => ({ inputBudgetTokens: 8192, outputBudgetTokens: 4096 }),
      });
      const key = 'distillation.target_input_tokens';
      expect(() =>
        owner.configureBatch([
          { key, value: 2048, expectedRevision: 0 },
          { key: 'distillation.overlap_tokens', value: 512, expectedRevision: 1 },
        ]),
      ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_REVISION_CONFLICT' }));
      expect(store.readValue(key)).toBeNull();
      expect(store.listRevisions(key, { cursor: null, limit: 100 }).revisions).toEqual([]);
      expect(() =>
        owner.configureBatch([
          { key, value: 2048, expectedRevision: 0 },
          { key, value: 512, expectedRevision: 1 },
        ]),
      ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
      expect(store.readValue(key)).toBeNull();
    });

    for (const reverse of [false, true]) {
      it.each(['valid', 'invalid', 'stale'] as const)(`validates the complete distillation batch with reverse=${reverse}: %s`, (result) => {
        activeBudgets = { inputBudgetTokens: 8192, outputBudgetTokens: 4096 };
        const target = 'distillation.target_input_tokens';
        const overlap = 'distillation.overlap_tokens';
        catalog.change({
          changes: [
            { key: target, value: 2048, expectedRevision: 0 },
            { key: overlap, value: 512, expectedRevision: 0 },
          ],
        });
        const changes = [
          { key: target, value: 512, expectedRevision: 1 },
          { key: overlap, value: result === 'invalid' ? 256 : 128, expectedRevision: 1 },
        ];
        if (reverse) changes.reverse();
        if (result === 'stale') changes[1]!.expectedRevision = 0;
        if (result === 'valid') {
          catalog.change(ConfigurationChangesCommandSchema.parse({ changes }));
          for (const [key, value, previous] of [
            [target, 512, 2048],
            [overlap, 128, 512],
          ] as const) {
            expect(catalog.describe().find((entry) => entry.key === key)).toMatchObject({ savedValue: value, revision: 2 });
            expect(catalog.history(key).revisions[0]).toMatchObject({
              value,
              previousValue: previous,
              expectedRevision: 1,
              appliedRevision: 2,
              result: 'applied',
            });
          }
        } else {
          expect(() => catalog.change({ changes })).toThrowError(
            expect.objectContaining({
              code: result === 'invalid' ? 'CONFIGURATION_VALUE_INVALID' : 'CONFIGURATION_REVISION_CONFLICT',
            }),
          );
          expect(catalog.describe().find((entry) => entry.key === target)).toMatchObject({ savedValue: 2048, revision: 1 });
          expect(catalog.describe().find((entry) => entry.key === overlap)).toMatchObject({ savedValue: 512, revision: 1 });
          const history = [target, overlap].flatMap((key) => catalog.history(key).revisions);
          expect(history.filter((entry) => entry.result === 'applied')).toHaveLength(2);
          expect(history.filter((entry) => entry.result === 'rejected')).toEqual([
            expect.objectContaining({
              reasonCode: result === 'invalid' ? 'VALUE_INVALID' : 'REVISION_CONFLICT',
              key: result === 'stale' ? changes[1]!.key : changes[0]!.key,
            }),
          ]);
        }
      });
    }
  }

  it('accepts reverse-order and boundary-valid distillation changes', () => {
    activeBudgets = { inputBudgetTokens: 8192, outputBudgetTokens: 8192 };
    catalog.change({
      changes: [{ key: 'distillation.target_input_tokens', value: 512, expectedRevision: 0 }],
    });
    catalog.change({
      changes: [{ key: 'distillation.overlap_tokens', value: 128, expectedRevision: 0 }],
    });

    expect(catalog.describe().find((entry) => entry.key === 'distillation.target_input_tokens')).toMatchObject({ savedValue: 512 });
    expect(catalog.describe().find((entry) => entry.key === 'distillation.overlap_tokens')).toMatchObject({ savedValue: 128 });
  });

  it('accepts reserve-first changes at the resulting target capability boundary', () => {
    activeBudgets = { inputBudgetTokens: 8192, outputBudgetTokens: 8192 };
    catalog.change({
      changes: [{ key: 'distillation.system_reserve_tokens', value: 4096, expectedRevision: 0 }],
    });
    catalog.change({
      changes: [{ key: 'distillation.target_input_tokens', value: 2048, expectedRevision: 0 }],
    });

    expect(catalog.describe().find((entry) => entry.key === 'distillation.system_reserve_tokens')).toMatchObject({ savedValue: 4096 });
    expect(catalog.describe().find((entry) => entry.key === 'distillation.target_input_tokens')).toMatchObject({ savedValue: 2048 });
  });

  it('rejects a reset whose AUTO value would invalidate another saved field', () => {
    activeBudgets = { inputBudgetTokens: 8192, outputBudgetTokens: 8192 };
    catalog.change({
      changes: [{ key: 'distillation.system_reserve_tokens', value: 256, expectedRevision: 0 }],
    });
    catalog.change({
      changes: [{ key: 'distillation.target_input_tokens', value: 5888, expectedRevision: 0 }],
    });

    expect(() => catalog.reset({ key: 'distillation.system_reserve_tokens', expectedRevision: 1 })).toThrowError(
      expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID', key: 'distillation.system_reserve_tokens' }),
    );
    expect(catalog.describe().find((entry) => entry.key === 'distillation.system_reserve_tokens')).toMatchObject({
      savedValue: 256,
      revision: 1,
    });
  });

  it('registers and consumes all four Context keys with their fixed bounds and apply modes', () => {
    const byKey = new Map(catalog.describe().map((entry) => [entry.key, entry]));
    expect(byKey.get('context.hard_timeout_ms')).toMatchObject({
      owner: 'context',
      applyMode: 'NEXT_RUN',
      defaultValue: 1500,
      hardMinimum: 250,
      hardMaximum: 1500,
    });
    expect(byKey.get('context.output_budget_chars')).toMatchObject({
      owner: 'context',
      applyMode: 'NEXT_RUN',
      defaultValue: 2200,
      hardMinimum: 256,
      hardMaximum: 2200,
    });
    expect(byKey.get('context.max_items')).toMatchObject({
      owner: 'context',
      applyMode: 'NEXT_RUN',
      defaultValue: 20,
      hardMinimum: 1,
      hardMaximum: 20,
    });
    expect(byKey.get('context.pack_receipt_retention_days')).toMatchObject({
      owner: 'context',
      applyMode: 'HOT',
      defaultValue: 30,
      hardMinimum: 1,
      hardMaximum: 30,
    });
    expect(byKey.get('agentRuntime.contextRefreshLimit')).toMatchObject({
      owner: 'agent-runtime',
      applyMode: 'NEXT_RUN',
      defaultValue: 2,
      hardMinimum: 0,
      hardMaximum: 2,
    });

    catalog.change({
      changes: [
        { key: 'context.hard_timeout_ms', value: 250, expectedRevision: 0 },
        { key: 'context.output_budget_chars', value: 256, expectedRevision: 0 },
        { key: 'context.max_items', value: 1, expectedRevision: 0 },
        { key: 'context.pack_receipt_retention_days', value: 1, expectedRevision: 0 },
        { key: 'agentRuntime.contextRefreshLimit', value: 0, expectedRevision: 0 },
      ],
    });
    expect(catalog.effectiveContextHardTimeoutMs()).toBe(250);
    expect(catalog.effectiveContextOutputBudgetChars()).toBe(256);
    expect(catalog.effectiveContextMaxItems()).toBe(1);
    expect(catalog.effectiveContextPackReceiptRetentionDays()).toBe(1);
    expect(catalog.effectiveContextRunBudget()).toMatchObject({ refreshLimit: 0 });
    expect(() => catalog.change({ changes: [{ key: 'agentRuntime.contextRefreshLimit', value: 3, expectedRevision: 1 }] })).toThrowError(
      expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID', key: 'agentRuntime.contextRefreshLimit' }),
    );
  });

  it('persists reset epochs for every Context key across database reopen', () => {
    const cases = [
      { key: 'context.hard_timeout_ms', override: 250, defaultValue: 1500 },
      { key: 'context.output_budget_chars', override: 256, defaultValue: 2200 },
      { key: 'context.max_items', override: 1, defaultValue: 20 },
      { key: 'context.pack_receipt_retention_days', override: 1, defaultValue: 30 },
    ] as const;

    for (const item of cases) {
      const resetNeverSet = catalog.reset({ key: item.key, expectedRevision: 0 });
      expect(resetNeverSet.find((entry) => entry.key === item.key)).toMatchObject({
        savedValue: null,
        effectiveValue: item.defaultValue,
        revision: 1,
      });
      catalog.change({ changes: [{ key: item.key, value: item.override, expectedRevision: 1 }] });
      const resetOverride = catalog.reset({ key: item.key, expectedRevision: 2 });
      expect(resetOverride.find((entry) => entry.key === item.key)).toMatchObject({
        savedValue: null,
        effectiveValue: item.defaultValue,
        revision: 3,
      });
    }

    db.close();
    db = openDatabase(join(dir, 'test.db'), 5000);
    dbOwned = db;
    const configurationStore = new SqliteConfigurationRepository(db);
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db, new ReadModelStore(db)));
    sourceEvidence = new SourceEvidence(new SqliteSourceEvidenceRepository(db, new ReadModelStore(db)), dataLifecycle, configurationStore);
    catalog = new ConfigurationCatalog(
      sourceEvidence,
      new CognitionConfiguration(configurationStore),
      new DistillationConfiguration({ configurationStore, activeModelBudgets: () => activeBudgets }),
      new ContextConfiguration(configurationStore),
      new AgentRuntimeConfiguration(configurationStore),
      new EvolutionConfiguration(configurationStore),
      new StorageWarningConfiguration(configurationStore),
    );

    for (const item of cases) {
      expect(catalog.describe().find((entry) => entry.key === item.key)).toMatchObject({
        savedValue: null,
        effectiveValue: item.defaultValue,
        revision: 3,
      });
      expect(catalog.history(item.key).revisions.slice(0, 3)).toMatchObject([
        { value: null, expectedRevision: 2, appliedRevision: 3, result: 'applied' },
        { value: item.override, expectedRevision: 1, appliedRevision: 2, result: 'applied' },
        { value: null, expectedRevision: 0, appliedRevision: 1, result: 'applied' },
      ]);
      expect(() => catalog.reset({ key: item.key, expectedRevision: 2 })).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_REVISION_CONFLICT' }));
      expect(catalog.describe().find((entry) => entry.key === item.key)).toMatchObject({ revision: 3 });
    }
  });
});
