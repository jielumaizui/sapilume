import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { checkClassification } from './check-p2-restore-schema-classification.mjs';

// fileURLToPath: URL.pathname keeps a leading slash on Windows drive letters.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REGISTRY = join(ROOT, 'scripts/p2-restore-schema-classification.v1.json');
const MIGRATIONS = join(ROOT, 'db/global-migrations');
const EXPECTED_SCHEMA_COUNTS = { objectCount: 190, ownedSchemaObjectCount: 233 };
const directories = [];

function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-restore-schema-'));
  directories.push(directory);
  return directory;
}

function mutatedRegistry(mutate) {
  const registry = JSON.parse(readFileSync(REGISTRY, 'utf8'));
  mutate(registry.objects);
  const path = join(temporaryDirectory(), 'registry.json');
  writeFileSync(path, `${JSON.stringify(registry, null, 2)}\n`);
  return path;
}

test.afterEach(() => {
  if (process.platform === 'win32') {
    const failures = [];
    for (const root of directories.splice(0).reverse()) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'script fixture cleanup failed');
    return;
  }
  while (directories.length > 0) rmSync(directories.pop(), { recursive: true, force: true });
});

test('classifies every schema object and binds every index and trigger to a classified owner', () => {
  assert.deepEqual(checkClassification(), EXPECTED_SCHEMA_COUNTS);
});

test('rejects missing, duplicate and incorrectly bound FTS entries', async (context) => {
  await context.test('missing object', () => {
    const path = mutatedRegistry((objects) =>
      objects.splice(
        objects.findIndex((entry) => entry.objectName === 'cg_operations'),
        1,
      ),
    );
    assert.throws(
      () => checkClassification({ registryPath: path }),
      new RegExp(`registry has ${EXPECTED_SCHEMA_COUNTS.objectCount - 1} objects but schema has ${EXPECTED_SCHEMA_COUNTS.objectCount}`),
    );
  });
  await context.test('duplicate object', () => {
    const path = mutatedRegistry((objects) => objects.push({ ...objects[0] }));
    assert.throws(() => checkClassification({ registryPath: path }), /duplicate object/u);
  });
  await context.test('wrong FTS parent', () => {
    const path = mutatedRegistry((objects) => {
      objects.find((entry) => entry.objectName === 'se_exact_quote_index_data').parentVirtualTable = 'app_cognition_fts';
    });
    assert.throws(() => checkClassification({ registryPath: path }), /shadow name mismatch/u);
  });
});

test('rejects an unclassified migration object and current-build authority seed drift', async (context) => {
  await context.test('new object', () => {
    const migrations = join(temporaryDirectory(), 'migrations');
    cpSync(MIGRATIONS, migrations, { recursive: true });
    const path = join(migrations, '0031_portable_restore.sql');
    writeFileSync(path, `${readFileSync(path, 'utf8')}\nCREATE TABLE invented_second_owner (id TEXT);\n`);
    assert.throws(
      () => checkClassification({ migrationsDir: migrations }),
      new RegExp(`registry has ${EXPECTED_SCHEMA_COUNTS.objectCount} objects but schema has ${EXPECTED_SCHEMA_COUNTS.objectCount + 1}`),
    );
  });
  await context.test('authority seed drift', () => {
    const migrations = join(temporaryDirectory(), 'migrations');
    cpSync(MIGRATIONS, migrations, { recursive: true });
    const path = join(migrations, '0001_global_baseline.sql');
    const source = readFileSync(path, 'utf8');
    const mutated = source.replace("('NEW_FILE_IMPORT', 0, 0)", "('NEW_FILE_IMPORT', 1, 0)");
    assert.notEqual(mutated, source, 'authority seed mutation must change the migration');
    writeFileSync(path, mutated);
    assert.throws(() => checkClassification({ migrationsDir: migrations }), /data-use authority seed/u);
  });
});
