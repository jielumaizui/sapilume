import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const requireFromCore = createRequire(new URL('../apps/core/package.json', import.meta.url));
const Database = requireFromCore('better-sqlite3');
const DEFAULT_REGISTRY = join(SCRIPT_DIR, 'p2-restore-schema-classification.v1.json');
const DEFAULT_MIGRATIONS = resolve(SCRIPT_DIR, '../db/global-migrations');
const FOREIGN_KEY_REBUILD_DIRECTIVE = '-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF\n';
const CATEGORIES = new Set([
  'SEED_FROM_CURRENT_BUILD',
  'TARGET_EPHEMERAL_BOOTSTRAP_REPLACED_BY_ARCHIVE',
  'RESTORE',
  'BLOCK_IF_NONEMPTY',
  'REBUILD',
  'DISCARD_AS_DEVICE_LOCAL',
]);
const TYPES = new Set(['table', 'view', 'virtual-table', 'fts-shadow']);
const ENTRY_KEYS = ['action', 'category', 'objectName', 'owner', 'parentVirtualTable', 'predicate', 'type'];
const DATA_USE_KINDS = [
  'CAPABILITY_EXECUTION',
  'CONTEXT_DELIVERY',
  'CONVERSATION_HISTORY_READ',
  'DIRECTORY_SYNC',
  'EVOLUTION_ANALYSIS',
  'EXTERNAL_PUBLIC_FETCH',
  'EXTERNAL_SEARCH_QUERY',
  'MODEL_PROCESSING',
  'NEW_CONVERSATION_CAPTURE',
  'NEW_FILE_IMPORT',
  'USER_COMMAND_CAPTURE',
];

function invariant(condition, message) {
  if (!condition) throw new Error(`P2_RESTORE_SCHEMA_CLASSIFICATION_INVALID: ${message}`);
}

function argument(args, name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  invariant(index + 1 < args.length, `missing value for ${name}`);
  return resolve(args[index + 1]);
}

export function readClassificationRegistry(path) {
  const registry = JSON.parse(readFileSync(path, 'utf8'));
  invariant(registry?.schema === 'P2_RESTORE_SCHEMA_CLASSIFICATION_V1', 'registry schema');
  invariant(registry?.schemaVersion === 57, 'registry schema version');
  invariant(Array.isArray(registry.objects), 'registry objects');
  const names = new Set();
  for (const entry of registry.objects) {
    invariant(entry && typeof entry === 'object' && !Array.isArray(entry), 'registry entry shape');
    invariant(JSON.stringify(Object.keys(entry).sort()) === JSON.stringify(ENTRY_KEYS), `entry keys for ${entry.objectName ?? '<unknown>'}`);
    invariant(typeof entry.objectName === 'string' && entry.objectName.length > 0, 'object name');
    invariant(!names.has(entry.objectName), `duplicate object ${entry.objectName}`);
    invariant(TYPES.has(entry.type), `type for ${entry.objectName}`);
    invariant(CATEGORIES.has(entry.category), `category for ${entry.objectName}`);
    invariant(typeof entry.owner === 'string' && entry.owner.length > 0, `owner for ${entry.objectName}`);
    invariant(typeof entry.predicate === 'string' && entry.predicate.length > 0, `predicate for ${entry.objectName}`);
    invariant(typeof entry.action === 'string' && entry.action.length > 0, `action for ${entry.objectName}`);
    invariant(entry.parentVirtualTable === null || typeof entry.parentVirtualTable === 'string', `parent for ${entry.objectName}`);
    invariant((entry.type === 'fts-shadow') === (entry.parentVirtualTable !== null), `FTS parent binding for ${entry.objectName}`);
    names.add(entry.objectName);
  }
  const singletonOwners = registry.objects
    .filter((entry) => entry.predicate === 'CURRENT_BUILD_SINGLETON')
    .map((entry) => entry.objectName)
    .sort();
  invariant(JSON.stringify(singletonOwners) === JSON.stringify(['cg_owner_state', 'dl_owner_generation_watermarks']), 'current-build singleton owners');
  for (const entry of registry.objects.filter((candidate) => candidate.category === 'RESTORE')) {
    const singleton = singletonOwners.includes(entry.objectName);
    invariant(entry.predicate === (singleton ? 'CURRENT_BUILD_SINGLETON' : 'TARGET_EMPTY'), `restore predicate for ${entry.objectName}`);
    invariant(entry.action === (singleton ? 'RECOMPUTE_FROM_RESTORED_OWNERS' : 'RESTORE_FROM_PORTABLE_CODEC'), `restore action for ${entry.objectName}`);
  }
  return registry;
}

function buildCurrentSchema(migrationsDir) {
  const database = new Database(':memory:');
  if (process.platform !== 'win32') database.pragma('foreign_keys = ON');
  try {
    if (process.platform === 'win32') database.pragma('foreign_keys = ON');
    const migrations = readdirSync(migrationsDir)
      .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/u.test(name))
      .sort();
    invariant(migrations.length === 57, `expected 57 migrations, found ${migrations.length}`);
    migrations.forEach((name, index) => {
      invariant(Number(name.slice(0, 4)) === index + 1, `migration sequence at ${name}`);
      const sql = readFileSync(join(migrationsDir, name), 'utf8');
      const foreignKeyRebuild = sql.startsWith(FOREIGN_KEY_REBUILD_DIRECTIVE);
      if (foreignKeyRebuild) database.pragma('foreign_keys = OFF');
      try {
        database.exec('BEGIN IMMEDIATE');
        database.exec(sql);
        database.exec('COMMIT');
      } catch (error) {
        if (database.inTransaction) database.exec('ROLLBACK');
        throw error;
      } finally {
        if (foreignKeyRebuild) database.pragma('foreign_keys = ON');
      }
    });
    invariant(database.pragma('foreign_keys', { simple: true }) === 1, 'foreign keys disabled');
    return database;
  } catch (error) {
    if (process.platform === 'win32') {
      try {
        database.close();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Schema construction and database cleanup failed');
      }
      throw error;
    }
    database.close();
    throw error;
  }
}

function actualType(row, registryEntry) {
  if (row.type === 'view') return 'view';
  if (/^CREATE VIRTUAL TABLE\b/u.test(row.sql ?? '')) return 'virtual-table';
  if (registryEntry?.parentVirtualTable !== null) return 'fts-shadow';
  return 'table';
}

export function checkClassification({ registryPath = DEFAULT_REGISTRY, migrationsDir = DEFAULT_MIGRATIONS } = {}) {
  const registry = readClassificationRegistry(registryPath);
  const database = buildCurrentSchema(migrationsDir);
  try {
    const entries = new Map(registry.objects.map((entry) => [entry.objectName, entry]));
    const objects = database
      .prepare(`
      SELECT type, name, sql
      FROM sqlite_schema
      WHERE type IN ('table', 'view')
      ORDER BY name
    `)
      .all();
    invariant(objects.length === entries.size, `registry has ${entries.size} objects but schema has ${objects.length}`);
    for (const object of objects) {
      const entry = entries.get(object.name);
      invariant(entry, `unclassified schema object ${object.name}`);
      invariant(entry.type === actualType(object, entry), `type mismatch for ${object.name}`);
      if (entry.type === 'fts-shadow') {
        const parent = entries.get(entry.parentVirtualTable);
        invariant(parent?.type === 'virtual-table', `invalid virtual parent for ${object.name}`);
        invariant(object.name.startsWith(`${entry.parentVirtualTable}_`), `shadow name mismatch for ${object.name}`);
      }
    }
    for (const name of entries.keys()) {
      invariant(
        objects.some((object) => object.name === name),
        `registry object missing from schema ${name}`,
      );
    }

    const ownedSchemaObjects = database
      .prepare(`
      SELECT type, name, tbl_name AS parentName
      FROM sqlite_schema
      WHERE type IN ('index', 'trigger') AND name NOT LIKE 'sqlite_autoindex_%'
      ORDER BY type, name
    `)
      .all();
    for (const object of ownedSchemaObjects) {
      invariant(entries.has(object.parentName), `${object.type} ${object.name} has unclassified parent ${object.parentName}`);
    }

    const metadata = database
      .prepare(`
      SELECT schema_family AS schemaFamily, payload_kind AS payloadKind,
             schema_version AS schemaVersion, restore_epoch AS restoreEpoch
      FROM sl_schema_metadata WHERE metadata_id = 1
    `)
      .get();
    invariant(
      JSON.stringify(metadata) ===
        JSON.stringify({
          schemaFamily: 'sapilume-global-v1',
          payloadKind: 'RUNTIME',
          schemaVersion: 57,
          restoreEpoch: 0,
        }),
      'current schema metadata seed',
    );
    const dataUseSeeds = database
      .prepare(`
      SELECT use_kind AS useKind, current_generation AS currentGeneration, updated_at_ms AS updatedAtMs
      FROM dl_data_use_generations ORDER BY use_kind
    `)
      .all();
    invariant(
      JSON.stringify(dataUseSeeds) ===
        JSON.stringify(
          DATA_USE_KINDS.map((useKind) => ({
            useKind,
            currentGeneration: 0,
            updatedAtMs: 0,
          })),
        ),
      'data-use authority seed',
    );
    invariant(database.prepare('PRAGMA foreign_key_check').all().length === 0, 'foreign key check');
    return { objectCount: objects.length, ownedSchemaObjectCount: ownedSchemaObjects.length };
  } finally {
    database.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = checkClassification({
      registryPath: argument(process.argv.slice(2), '--registry', DEFAULT_REGISTRY),
      migrationsDir: argument(process.argv.slice(2), '--migrations', DEFAULT_MIGRATIONS),
    });
    console.log(`P2 restore schema classification: ${result.objectCount} objects, ${result.ownedSchemaObjectCount} indexes/triggers PASS`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
