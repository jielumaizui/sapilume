import { afterEach } from 'vitest';
import { openWindowsDatabase, type WindowsSqliteDatabase } from '../adapters/sqlite/windows-sqlite-database.js';
import { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { OwnerWorkRegistry } from '../support/durable-work/owner-work-registry.js';
import type { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { PortableArchiveExportCoordinator } from '../composition/portable-archive-export.js';
import { createOwnerOnlyRegularFileWriter, type OwnerOnlyRegularFileWriter } from '../composition/fs-target-discipline.js';
import { createGlobalSchemaTestHarness } from './global-schema-test-support.js';

export function usePortableArchiveExportTestSupport() {
  const harness = createGlobalSchemaTestHarness();
  const windowsDatabases: WindowsSqliteDatabase[] = [];
  const coordinators: PortableArchiveExportCoordinator[] = [];
  const writers: OwnerOnlyRegularFileWriter[] = [];

  afterEach(async () => {
    const failures: unknown[] = [];
    for (const writer of writers.splice(0).reverse()) {
      try {
        writer.discard();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const coordinator of coordinators.splice(0).reverse()) {
      try {
        await coordinator.stop();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const database of windowsDatabases.splice(0).reverse()) {
      try {
        database.close();
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      harness.cleanup();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) throw new AggregateError(failures, 'portable archive export fixture cleanup failed');
  });

  return {
    coordinator(input: ConstructorParameters<typeof PortableArchiveExportCoordinator>[0]): PortableArchiveExportCoordinator {
      const coordinator = new PortableArchiveExportCoordinator(input);
      coordinators.push(coordinator);
      return coordinator;
    },
    databaseAt: harness.databaseAt,
    temporaryDirectory: harness.temporaryDirectory,
    windowsDatabaseAt(path: string): WindowsSqliteDatabase {
      const database = openWindowsDatabase(
        path,
        1_000,
        process.platform === 'win32'
          ? {}
          : {
              // These coordinator tests exercise the Windows database port on
              // POSIX. Created files already have its owner-only mode; the
              // production target still performs the immediate identity
              // reattestation after this explicit security seam.
              backupTargetSecurity: { sealOwnerOnlyPath() {} },
            },
      );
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
    writer(input: Parameters<typeof createOwnerOnlyRegularFileWriter>[0]): OwnerOnlyRegularFileWriter {
      const writer = createOwnerOnlyRegularFileWriter(input);
      writers.push(writer);
      return writer;
    },
  };
}
