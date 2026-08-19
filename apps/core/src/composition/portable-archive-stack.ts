import { SqlitePortableArchiveOperationRepository } from '../adapters/sqlite/portable-archive-operation-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import type { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { PortableArchiveExportCoordinator } from './portable-archive-export.js';

/** Creates the C archive consumer around its existing Core/SQLite owners. */
export function createPortableArchive(input: {
  readonly database: SqliteDatabase;
  readonly dataLifecycle: DataLifecycle;
  readonly admissionGate: ApplicationAdmissionGate;
  readonly durableWorkRunner: DurableWorkRunner;
  readonly dataDir: string;
  readonly sqliteBusyTimeoutMs: number;
}): PortableArchiveExportCoordinator {
  const operationStore = new SqlitePortableArchiveOperationRepository(input.database);
  input.dataLifecycle.attachPortableArchiveOperationStore(operationStore);
  return new PortableArchiveExportCoordinator({
    liveDatabase: input.database,
    operationStore,
    admissionGate: input.admissionGate,
    durableWorkRunner: input.durableWorkRunner,
    dataDir: input.dataDir,
    sqliteBusyTimeoutMs: input.sqliteBusyTimeoutMs,
    nowMs: Date.now,
  });
}
