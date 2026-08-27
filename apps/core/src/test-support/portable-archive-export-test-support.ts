import { afterEach } from 'vitest';
import { openWindowsDatabase, type WindowsSqliteDatabase } from '../adapters/sqlite/windows-sqlite-database.js';
import { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { OwnerWorkRegistry } from '../support/durable-work/owner-work-registry.js';
import type { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { createGlobalSchemaTestHarness } from './global-schema-test-support.js';

export function usePortableArchiveExportTestSupport() {
  const harness = createGlobalSchemaTestHarness();
  const windowsDatabases: WindowsSqliteDatabase[] = [];

  afterEach(() => {
    while (windowsDatabases.length > 0) windowsDatabases.pop()?.close();
    harness.cleanup();
  });

  return {
    databaseAt: harness.databaseAt,
    temporaryDirectory: harness.temporaryDirectory,
    windowsDatabaseAt(path: string): WindowsSqliteDatabase {
      const database = openWindowsDatabase(path, 1_000);
      windowsDatabases.push(database);
      return database;
    },
    runner(admissionGate: ApplicationAdmissionGate): DurableWorkRunner {
      return new DurableWorkRunner({
        registry: new OwnerWorkRegistry(),
        admissionGate,
        lanes: {
          CAPTURE: { claimLimit: 1, concurrency: 1 },
          MODEL: { claimLimit: 1, concurrency: 1 },
          MAINTENANCE: { claimLimit: 1, concurrency: 1 },
        },
        onUnexpectedFailure: () => undefined,
      });
    },
  };
}
