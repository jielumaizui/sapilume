import {
  openDatabase as openBaselineDatabase,
  openReadonlyDatabase as openBaselineReadonlyDatabase,
  openTransientScratchDatabase as openBaselineTransientScratchDatabase,
  type SqliteDatabase,
  type SqliteSnapshotBackupPort,
} from '../adapters/sqlite/database.js';
import { WindowsDatabaseChildUnreapedError } from '../adapters/sqlite/database-child-process-supervisor.js';
import { openWindowsDatabase, openWindowsReadonlyDatabase, openWindowsTransientScratchDatabase } from '../adapters/sqlite/windows-sqlite-database.js';
import { baselineResourceCleanupPolicy, type ResourceCleanupPolicy, windowsResourceCleanupPolicy } from '../support/resource-cleanup.js';

interface DatabaseOperationSettlementInput {
  readonly failed: boolean;
  readonly primary: unknown;
  readonly cleanups: readonly (() => void)[];
}

interface DatabaseSnapshotBackupInput {
  readonly database: SqliteSnapshotBackupPort;
  readonly destinationPath: string;
  readonly onProgress: ((progress: { totalPages: number; remainingPages: number }) => void) | undefined;
  readonly onResourceUsage: ((residentBytes: number) => void) | undefined;
}

interface DatabaseValidationFailureInput {
  readonly database: Pick<SqliteDatabase, 'close'>;
  readonly primary: unknown;
  readonly closeAttempted: boolean;
  readonly failureCleanups: readonly (() => void)[];
}

type DatabaseValidationFailure = (input: DatabaseValidationFailureInput) => never;

type DatabaseOperationSettlement = (input: DatabaseOperationSettlementInput) => void;

function settleDatabaseOperation(cleanup: ResourceCleanupPolicy, input: DatabaseOperationSettlementInput): void {
  if (input.failed) cleanup.rethrow(input.primary, 'database operation failed and cleanup was incomplete', input.cleanups);
  cleanup.run('database operation cleanup failed', input.cleanups);
}

function rethrowBaselineDatabaseValidationFailure(input: DatabaseValidationFailureInput): never {
  let failure = input.primary;
  if (!input.closeAttempted) {
    try {
      input.database.close();
    } catch (closeFailure) {
      failure = closeFailure;
    }
  }
  baselineResourceCleanupPolicy.run('unused', input.failureCleanups);
  throw failure;
}

function rethrowWindowsDatabaseValidationFailure(input: DatabaseValidationFailureInput): never {
  windowsResourceCleanupPolicy.rethrow(input.primary, 'database validation failed and cleanup was incomplete', [
    ...(input.closeAttempted ? [] : [() => input.database.close()]),
    ...input.failureCleanups,
  ]);
}

export interface DatabasePlatformPolicy {
  readonly openDatabase: typeof openBaselineDatabase;
  readonly openReadonlyDatabase: typeof openBaselineReadonlyDatabase;
  readonly openTransientScratchDatabase: typeof openBaselineTransientScratchDatabase;
  readonly cleanup: ResourceCleanupPolicy;
  readonly rethrowValidationFailure: DatabaseValidationFailure;
  readonly settleOperation: DatabaseOperationSettlement;
  readonly backupSnapshot: (input: DatabaseSnapshotBackupInput) => Promise<void>;
  readonly backupCleanupRetained: (failure: unknown) => boolean;
}

export const baselineDatabasePlatformPolicy: DatabasePlatformPolicy = Object.freeze({
  openDatabase: openBaselineDatabase,
  openReadonlyDatabase: openBaselineReadonlyDatabase,
  openTransientScratchDatabase: openBaselineTransientScratchDatabase,
  cleanup: baselineResourceCleanupPolicy,
  rethrowValidationFailure: rethrowBaselineDatabaseValidationFailure,
  settleOperation: (input: DatabaseOperationSettlementInput) => settleDatabaseOperation(baselineResourceCleanupPolicy, input),
  backupSnapshot: (input: DatabaseSnapshotBackupInput) =>
    input.onProgress === undefined ? input.database.backup(input.destinationPath) : input.database.backup(input.destinationPath, input.onProgress),
  backupCleanupRetained: () => false,
});

export const windowsDatabasePlatformPolicy: DatabasePlatformPolicy = Object.freeze({
  openDatabase: openWindowsDatabase,
  openReadonlyDatabase: openWindowsReadonlyDatabase,
  openTransientScratchDatabase: openWindowsTransientScratchDatabase,
  cleanup: windowsResourceCleanupPolicy,
  rethrowValidationFailure: rethrowWindowsDatabaseValidationFailure,
  settleOperation: (input: DatabaseOperationSettlementInput) => settleDatabaseOperation(windowsResourceCleanupPolicy, input),
  backupSnapshot: (input: DatabaseSnapshotBackupInput) => input.database.backup(input.destinationPath, input.onProgress, input.onResourceUsage),
  backupCleanupRetained: (failure: unknown) => failure instanceof WindowsDatabaseChildUnreapedError,
});

/** The sole host selector for SQLite connection ownership. */
export function databasePlatformPolicyFor(platformKind: string): DatabasePlatformPolicy {
  return platformKind === 'windows' || platformKind === 'win32' ? windowsDatabasePlatformPolicy : baselineDatabasePlatformPolicy;
}

export const productionDatabasePlatformPolicy = databasePlatformPolicyFor(process.platform);

export const openDatabase = productionDatabasePlatformPolicy.openDatabase;
export const openReadonlyDatabase = productionDatabasePlatformPolicy.openReadonlyDatabase;
export const openTransientScratchDatabase = productionDatabasePlatformPolicy.openTransientScratchDatabase;
