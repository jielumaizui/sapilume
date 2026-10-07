import type { WindowsSqliteReservedBackupTarget } from './windows-sqlite-backup-target.js';

export interface WindowsSqliteCheckpointPort {
  readonly isOpen: boolean;
  enableAutomaticWriteAheadLogCheckpoints(): void;
  waitForWriteAheadLogCheckpoint(signal?: AbortSignal): Promise<void>;
  waitForActiveWriteAheadLogCheckpoint(signal: AbortSignal): Promise<void>;
  drainWriteAheadLogCheckpoint(): Promise<void>;
  close(): void;
  closeRetiredWriteAheadLog(): WindowsClosedWriteAheadLogReceipt;
}

export interface WindowsSqliteBackupPort {
  backupOwnedTarget(
    target: WindowsSqliteReservedBackupTarget,
    onProgress?: (progress: { totalPages: number; remainingPages: number }) => void,
    onResourceUsage?: (residentBytes: number) => void,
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
