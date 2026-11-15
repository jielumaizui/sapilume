import {
  openDatabase as openBaselineDatabase,
  openTransientScratchDatabase as openBaselineTransientScratchDatabase,
  type SqliteDatabase,
  type SqliteSnapshotBackupPort,
} from '../adapters/sqlite/database.js';
import { DatabaseChildUnreapedError } from '../adapters/sqlite/database-child-process-supervisor.js';
import { pendingDatabaseChildren } from '../adapters/sqlite/database-integrity.js';
import { BackupFileRetirementFailed } from './database-switch-contract.js';
import { openMacOSDatabase } from '../adapters/sqlite/macos-sqlite-database.js';
import { openWindowsDatabase, openWindowsTransientScratchDatabase } from '../adapters/sqlite/windows-sqlite-database.js';
import { readonlyDatabaseOpenerFor, type openReadonlyDatabase } from './readonly-database-platform-policy.js';
import {
  baselineResourceCleanupPolicy,
  cleanupAndRethrow,
  runAllCleanups,
  type ResourceCleanupPolicy,
  windowsResourceCleanupPolicy,
} from '../support/resource-cleanup.js';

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
  readonly database: SqliteDatabase;
  readonly databasePath: string;
  readonly primary: unknown;
  readonly closeAttempted: boolean;
  readonly failureCleanups: readonly (() => void)[];
}

type DatabaseValidationFailure = (input: DatabaseValidationFailureInput) => never;

type DatabaseOperationSettlement = (input: DatabaseOperationSettlementInput) => void;

function settleDatabaseOperation(input: DatabaseOperationSettlementInput): void {
  if (input.failed) cleanupAndRethrow(input.primary, 'database operation failed and cleanup was incomplete', input.cleanups);
  runAllCleanups('database operation cleanup failed', input.cleanups);
}

function rethrowDatabaseValidationFailure(input: DatabaseValidationFailureInput): never {
  const failures = [input.primary];
  if (!input.closeAttempted && input.database.isOpen) {
    try {
      input.database.close();
    } catch (closeFailure) {
      failures.push(closeFailure);
    }
  }
  if (input.database.isOpen) throw new BackupFileRetirementFailed(input.databasePath, input.database, failures);
  if (pendingDatabaseChildren(input.primary).length === 0) {
    for (const cleanup of input.failureCleanups) {
      try {
        cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length === 1) throw input.primary;
  throw new AggregateError(failures, 'database validation failed and cleanup was incomplete');
}

export interface DatabasePlatformPolicy {
  readonly openDatabase: typeof openBaselineDatabase;
  readonly openReadonlyDatabase: typeof openReadonlyDatabase;
  readonly openTransientScratchDatabase: typeof openBaselineTransientScratchDatabase;
  readonly cleanup: ResourceCleanupPolicy;
  readonly rethrowValidationFailure: DatabaseValidationFailure;
  readonly settleOperation: DatabaseOperationSettlement;
  readonly backupSnapshot: (input: DatabaseSnapshotBackupInput) => Promise<void>;
  readonly backupCleanupRetained: (failure: unknown) => boolean;
}

export const baselineDatabasePlatformPolicy: DatabasePlatformPolicy = Object.freeze({
  openDatabase: openBaselineDatabase,
  openReadonlyDatabase: readonlyDatabaseOpenerFor('baseline'),
  openTransientScratchDatabase: openBaselineTransientScratchDatabase,
  cleanup: baselineResourceCleanupPolicy,
  rethrowValidationFailure: rethrowDatabaseValidationFailure,
  settleOperation: settleDatabaseOperation,
  backupSnapshot: (input: DatabaseSnapshotBackupInput) =>
    input.onProgress === undefined ? input.database.backup(input.destinationPath) : input.database.backup(input.destinationPath, input.onProgress),
  backupCleanupRetained: (failure: unknown) => failure instanceof BackupFileRetirementFailed,
});

export const macOSDatabasePlatformPolicy: DatabasePlatformPolicy = Object.freeze({
  ...baselineDatabasePlatformPolicy,
  openDatabase: openMacOSDatabase,
});

export const windowsDatabasePlatformPolicy: DatabasePlatformPolicy = Object.freeze({
  openDatabase: openWindowsDatabase,
  openReadonlyDatabase: readonlyDatabaseOpenerFor('windows'),
  openTransientScratchDatabase: openWindowsTransientScratchDatabase,
  cleanup: windowsResourceCleanupPolicy,
  rethrowValidationFailure: rethrowDatabaseValidationFailure,
  settleOperation: settleDatabaseOperation,
  backupSnapshot: (input: DatabaseSnapshotBackupInput) => input.database.backup(input.destinationPath, input.onProgress, input.onResourceUsage),
  backupCleanupRetained: (failure: unknown) => failure instanceof DatabaseChildUnreapedError || failure instanceof BackupFileRetirementFailed,
});

/** Host selector for the full SQLite policy, including the shared read-only opener. */
export function databasePlatformPolicyFor(platformKind: string): DatabasePlatformPolicy {
  if (platformKind === 'windows' || platformKind === 'win32') return windowsDatabasePlatformPolicy;
  if (platformKind === 'macos' || platformKind === 'darwin') return macOSDatabasePlatformPolicy;
  return baselineDatabasePlatformPolicy;
}

export const productionDatabasePlatformPolicy = databasePlatformPolicyFor(process.platform);

export const openDatabase = productionDatabasePlatformPolicy.openDatabase;
export const openTransientScratchDatabase = productionDatabasePlatformPolicy.openTransientScratchDatabase;
