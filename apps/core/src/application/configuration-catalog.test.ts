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
    sourceEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      dataLifecycle,
      new SqliteConfigurationRepository(db),
    );
    catalog = new ConfigurationCatalog(sourceEvidence);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves the registered file.max_size_mib entry with its default effective value', () => {
    const entries = catalog.describe();
    expect(entries).toHaveLength(1);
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
    const reloadedEvidence = new SourceEvidence(
      new SqliteSourceEvidenceRepository(db),
      reloadedLifecycle,
      new SqliteConfigurationRepository(db),
    );
    const reloaded = new ConfigurationCatalog(reloadedEvidence);
    expect(reloaded.describe()[0]).toMatchObject({
      savedValue: 3,
      effectiveValue: 3,
      revision: 1,
    });
  });
});
