import { readFileSync, writeFileSync } from 'node:fs';
import { openDatabase as openBaselineDatabase } from '../adapters/sqlite/database.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../composition/paths.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';

type DatabaseOpen = typeof openBaselineDatabase;

// Reuse only the sealed, empty schema. Each caller owns a separate on-disk
// database and verifies its migration ledger before adding test data.
const schemaTemplates = new Map<DatabaseOpen, Buffer>();

export function openMigratedFixtureDatabase(path: string, busyTimeoutMs: number, openDatabase: DatabaseOpen = openBaselineDatabase) {
  const schemaTemplate = schemaTemplates.get(openDatabase);
  if (schemaTemplate === undefined) {
    const database = openDatabase(path, busyTimeoutMs);
    try {
      runMigrations(database, defaultMigrationsDir);
      database.disableWriteAheadLog();
    } catch (error) {
      cleanupAndRethrow(error, 'migrated fixture schema template initialization and cleanup failed', [() => database.close()]);
    }
    try {
      database.close();
    } catch (error) {
      cleanupAndRethrow(error, 'migrated fixture schema template close failed', [
        () => {
          if (database.isOpen) database.close();
        },
      ]);
    }
    schemaTemplates.set(openDatabase, readFileSync(path));
  } else {
    writeFileSync(path, schemaTemplate, { mode: 0o600 });
  }
  const database = openDatabase(path, busyTimeoutMs);
  try {
    runMigrations(database, defaultMigrationsDir);
    return database;
  } catch (error) {
    cleanupAndRethrow(error, 'migrated fixture database initialization and cleanup failed', [() => database.close()]);
  }
}
