import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { SqliteCognitionRepository } from '../adapters/sqlite/cognition-repository.js';
import { openDatabase, type SqliteDatabase } from '../adapters/sqlite/database.js';
import { GLOBAL_SCHEMA_FAMILY, GLOBAL_SCHEMA_PAYLOAD_KIND, runMigrations, SchemaFamilyError } from '../adapters/sqlite/migrations.js';
import { DUE_CONNECTOR_INBOX_SQL } from '../adapters/sqlite/source-evidence-sql.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { canonicalModelDestinationJson, freezeModelDestination } from '../modules/user-control/user-control-contract.js';
import { HIVE_VIEWPORT_EDGES_SQL } from '../support/read-models/cognition-hive-read-model.js';
import { GARDEN_SUMMARY_SQL } from '../support/read-models/garden-summary-read-model.js';
import { READ_MODEL_CLAIM_DUE_SQL, READ_MODEL_FIRST_UNFINISHED_SQL, ReadModelStore } from '../support/read-models/read-model-store.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { nativeRunKey } from '../modules/agent-runtime/agent-runtime-identity.js';

export function createGlobalSchemaTestHarness() {
  const directories: string[] = [];
  const databases: SqliteDatabase[] = [];
  const temporaryDirectory = (): string => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-global-schema-'));
    directories.push(directory);
    return directory;
  };
  const databaseAt = (path: string, open: typeof openDatabase = openDatabase): SqliteDatabase => {
    const database = open(path, 1_000);
    databases.push(database);
    return database;
  };
  const databaseAtVersion = (version: 2 | 3 | 4): SqliteDatabase => {
    const migrationDirectory = temporaryDirectory();
    for (const name of [
      '0001_global_baseline.sql',
      '0002_source_contract.sql',
      ...(version >= 3 ? ['0003_cognition_context_contract.sql'] : []),
      ...(version >= 4 ? ['0004_projection_hive_cache_contract.sql'] : []),
    ])
      copyFileSync(join(defaultMigrationsDir, name), join(migrationDirectory, name));
    const database = databaseAt(join(temporaryDirectory(), 'sapilume.db'));
    if (runMigrations(database, migrationDirectory).length !== version) {
      throw new Error(`failed to build schema test database at migration ${version}`);
    }
    return database;
  };
  const seedRun = (database: SqliteDatabase, runId: string, turnId: string): void => {
    database.run(`INSERT OR IGNORE INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(`INSERT OR IGNORE INTO uc_agent_registrations VALUES ('agent-1', 'codex', 'primary', 1, 1)`);
    const schemaVersion = database.get<{ schema_version: number }>('SELECT schema_version FROM sl_schema_metadata WHERE metadata_id = 1')?.schema_version;
    if (schemaVersion === undefined || schemaVersion < 35) {
      database.run(
        `INSERT INTO ar_run_coordination_records (
           run_id, turn_id, agent_registration_id, connector_installation_id,
           agent_session_generation, native_session_id, native_turn_id,
           context_permission_generation, deletion_generation_observed,
           observability, state, created_at_ms
         ) VALUES (?, ?, 'agent-1', 'installation-1', 1, 'session-1', ?, 0, 0,
                   'OBSERVABLE', 'OPEN', 1)`,
        runId,
        turnId,
        turnId,
      );
      return;
    }
    database.run(
      `INSERT INTO ar_run_coordination_records (
      run_id, run_key, turn_id, restore_epoch, revision, fidelity,
      agent_registration_id, connector_installation_id,
      agent_session_generation, native_session_id, native_turn_id,
      initial_context_eligible,
      context_permission_generation, deletion_generation_observed,
      observability, state, created_at_ms, last_observed_at_ms
    ) VALUES (?, ?, ?, 0, 1, 'TURN_BOUNDED', 'agent-1', 'installation-1',
              1, 'session-1', ?, 1, 1, 0, 'OBSERVABLE', 'OPEN', 1, 1)`,
      runId,
      nativeRunKey({
        restoreEpoch: 0,
        agentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        nativeTurnId: turnId,
      }),
      turnId,
      turnId,
    );
  };
  const cleanup = (): void => {
    runAllCleanups('global schema fixture cleanup failed', [
      ...databases
        .splice(0)
        .reverse()
        .map((database) => () => database.close()),
      ...directories
        .splice(0)
        .reverse()
        .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
    ]);
  };
  return {
    cleanup,
    databaseAt,
    databaseAtVersion2: () => databaseAtVersion(2),
    databaseAtVersion3: () => databaseAtVersion(3),
    databaseAtVersion4: () => databaseAtVersion(4),
    seedRun,
    temporaryDirectory,
  };
}

export type { SqliteDatabase } from '../adapters/sqlite/database.js';
export {
  basename,
  canonicalModelDestinationJson,
  copyFileSync,
  createHash,
  DUE_CONNECTOR_INBOX_SQL,
  defaultMigrationsDir,
  freezeModelDestination,
  GARDEN_SUMMARY_SQL,
  GLOBAL_SCHEMA_FAMILY,
  GLOBAL_SCHEMA_PAYLOAD_KIND,
  HIVE_VIEWPORT_EDGES_SQL,
  join,
  READ_MODEL_CLAIM_DUE_SQL,
  READ_MODEL_FIRST_UNFINISHED_SQL,
  ReadModelStore,
  readFileSync,
  runMigrations,
  SchemaFamilyError,
  SqliteCognitionRepository,
  writeFileSync,
};
