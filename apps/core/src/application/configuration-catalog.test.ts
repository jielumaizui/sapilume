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
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { ConfigurationCatalog } from './configuration-catalog.js';

describe('ConfigurationCatalog typed facade (F1-02)', () => {
  let dir: string;
  let db: SqliteDatabase;
  let sourceEvidence: SourceEvidence;
  let catalog: ConfigurationCatalog;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-configuration-'));
    db = openDatabase(join(dir, 'test.db'), 5000);
    runMigrations(db, defaultMigrationsDir);
    const dataLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    const configurationStore = new SqliteConfigurationRepository(db);
    sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      dataLifecycle,
      configurationStore,
    );
    catalog = new ConfigurationCatalog(
      sourceEvidence,
      new CognitionModelConfiguration(configurationStore),
    );
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves the registered file.max_size_mib entry with its default effective value', () => {
    const entries = catalog.describe();
    expect(entries).toHaveLength(2);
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
      hardMaximum: 10,
      savedValue: null,
      effectiveValue: 10,
      revision: 0,
      updatedAtMs: null,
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
    for (const value of [0, 11, -1]) {
      expect(() =>
        catalog.change({ changes: [{ key: 'file.max_size_mib', value, expectedRevision: 0 }] }),
      ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_VALUE_INVALID' }));
    }
    expect(catalog.describe()[0]).toMatchObject({ savedValue: null, effectiveValue: 10, revision: 0 });
  });

  it('rejects unknown keys: no generic key/value, JSON or SQL setter exists', () => {
    for (const key of [
      'distillation.overlap_tokens',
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
          { key: 'distillation.overlap_tokens', value: 256, expectedRevision: 0 },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_KEY_UNKNOWN' }));
    expect(catalog.describe()[0]).toMatchObject({ savedValue: null, effectiveValue: 10, revision: 0 });
    expect(catalog.history('file.max_size_mib')).toHaveLength(0);
  });

  it('persists saved values across reloads', () => {
    catalog.change({ changes: [{ key: 'file.max_size_mib', value: 3, expectedRevision: 0 }] });
    const reloadedLifecycle = new DataLifecycle(new SqliteDataLifecycleRepository(db));
    const reloadedStore = new SqliteConfigurationRepository(db);
    const reloadedEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      reloadedLifecycle,
      reloadedStore,
    );
    const reloaded = new ConfigurationCatalog(
      reloadedEvidence,
      new CognitionModelConfiguration(reloadedStore),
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
});
