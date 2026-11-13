import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { WindowsClosedWriteAheadLogReceipt } from './windows-sqlite-database-contract.js';

export function closedPhysicalFileIdentity(path: string): WindowsClosedWriteAheadLogReceipt['physicalFiles'][number] {
  const identity = lstatSync(path, { bigint: true });
  if (!identity.isFile() || identity.isSymbolicLink()) throw new Error('SQLITE_CLOSED_WAL_RECEIPT_INVALID');
  return Object.freeze({ path, device: identity.dev, inode: identity.ino, bytes: identity.size });
}

export const WINDOWS_SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;
export const WINDOWS_SQLITE_FILE_SUFFIXES = ['', ...WINDOWS_SQLITE_SIDECAR_SUFFIXES] as const;

const WINDOWS_SQLITE_SCRATCH_LEAF =
  /^(\.sapilume-(?:snapshot|restore)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.db)(?:-(?:wal|shm|journal))?$/u;

export function windowsSqliteFileSetPaths(basePath: string): readonly string[] {
  return WINDOWS_SQLITE_FILE_SUFFIXES.map((suffix) => `${basePath}${suffix}`);
}

function windowsSqliteScratchBase(name: string): string | null {
  return WINDOWS_SQLITE_SCRATCH_LEAF.exec(name)?.[1] ?? null;
}

function throwCleanupFailures(failures: readonly unknown[], message: string): void {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, message);
}

/** Removes every Windows SQLite physical member even when one sibling fails. */
export function removeWindowsSqliteFileSet(basePath: string): void {
  const failures: unknown[] = [];
  for (const path of windowsSqliteFileSetPaths(basePath)) {
    try {
      rmSync(path, { force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  throwCleanupFailures(failures, 'WINDOWS_SQLITE_FILE_SET_CLEANUP_FAILED');
}

/** Async counterpart used by the Windows restore switch owner. */
export async function removeWindowsSqliteFileSetAsync(basePath: string): Promise<void> {
  const failures: unknown[] = [];
  for (const path of windowsSqliteFileSetPaths(basePath)) {
    try {
      await rm(path, { force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  throwCleanupFailures(failures, 'WINDOWS_SQLITE_FILE_SET_CLEANUP_FAILED');
}

/** Sweeps main-file and sidecar-only crash residue for backup/restore scratch. */
export function sweepWindowsSqliteBackupScratchFiles(dataDir: string): void {
  if (!existsSync(dataDir)) return;
  const scratchBases = new Set<string>();
  for (const name of readdirSync(dataDir)) {
    const base = windowsSqliteScratchBase(name);
    if (base !== null) scratchBases.add(join(dataDir, base));
  }
  const failures: unknown[] = [];
  for (const basePath of scratchBases) {
    try {
      removeWindowsSqliteFileSet(basePath);
    } catch (error) {
      failures.push(error);
    }
  }
  throwCleanupFailures(failures, 'WINDOWS_SQLITE_SCRATCH_SWEEP_FAILED');
}
