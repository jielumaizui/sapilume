import type { BeforeDatabaseChildOpen } from './database-child-process-contract.js';
import type { SqliteCheckpointPort } from './database-checkpoint-contract.js';
export interface WindowsSqliteReservedBackupTarget {
  readonly path: string;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly size: number;
  readonly mtimeNs: bigint;
  readonly changeNs: bigint;
}

export interface WindowsSqliteCheckpointPort extends SqliteCheckpointPort {
  closeRetiredWriteAheadLog(): WindowsClosedWriteAheadLogReceipt;
}

export interface WindowsSqliteBackupPort {
  backupOwnedTarget(
    target: WindowsSqliteReservedBackupTarget,
    onProgress?: (progress: { totalPages: number; remainingPages: number }) => void,
    onResourceUsage?: (residentBytes: number) => void,
    beforeDatabaseOpen?: BeforeDatabaseChildOpen,
  ): Promise<void>;
}

export interface WindowsClosedWriteAheadLogReceipt {
  readonly kind: 'WINDOWS_SQLITE_CLOSED_WAL';
  readonly checkpointOutcome: 'DRAINED' | 'QUIESCED';
  readonly databasePath: string;
  readonly writeGeneration: bigint;
  readonly checkpointedWriteGeneration: bigint;
  readonly physicalFiles: readonly {
    readonly path: string;
    readonly device: bigint;
    readonly inode: bigint;
    readonly bytes: bigint;
  }[];
}
