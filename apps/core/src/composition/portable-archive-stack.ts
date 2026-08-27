import { SqlitePortableArchiveOperationRepository } from '../adapters/sqlite/portable-archive-operation-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import type { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { createPortableArchiveCryptoPolicy } from './portable-archive-crypto-policy.js';
import { PortableArchiveExportCoordinator } from './portable-archive-export.js';
import type { PortableArchivePlatformPolicy } from './portable-archive-platform-policy.js';

/** Creates the C archive consumer around its existing Core/SQLite owners. */
export function createPortableArchive(input: {
  readonly database: SqliteDatabase;
  readonly dataLifecycle: DataLifecycle;
  readonly admissionGate: ApplicationAdmissionGate;
  readonly durableWorkRunner: DurableWorkRunner;
  readonly platformPolicy: PortableArchivePlatformPolicy;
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
    cryptoPolicy: createPortableArchiveCryptoPolicy(),
    platformPolicy: input.platformPolicy,
  });
}
