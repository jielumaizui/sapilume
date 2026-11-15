import type { SqliteDatabase } from '../adapters/sqlite/database.js';

/** Transfers a failed backup/restore handle to the existing retirement owner. */
export class BackupFileRetirementFailed extends AggregateError {
  readonly databaseFileRollbackSafe = false;

  constructor(
    readonly databasePath: string,
    readonly database: SqliteDatabase,
    failures: readonly unknown[],
  ) {
    super(failures, 'backup file validation failed and its database is still live');
    this.name = 'BackupFileRetirementFailed';
  }
}

/** Successful file publication is independent of retired-file cleanup. */
export interface AdoptedDatabaseCommit {
  readonly committed: true;
  readonly cleanupPending: { readonly path: string; readonly error: unknown } | null;
}

/** An unsafe move or live candidate must block every outer file cleanup. */
export function databaseFileRollbackBlocked(error: unknown): boolean {
  const pending = [error];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const candidate = pending.pop();
    if (candidate === null || typeof candidate !== 'object' || visited.has(candidate)) continue;
    visited.add(candidate);
    if ((candidate as { readonly databaseFileRollbackSafe?: unknown }).databaseFileRollbackSafe === false) return true;
    const nested = (candidate as { readonly errors?: unknown }).errors;
    if (Array.isArray(nested)) pending.push(...nested);
    pending.push((candidate as { readonly cause?: unknown }).cause);
  }
  return false;
}

/** The database committed; a later lifecycle failure must never imply rollback. */
export class RestoreCommittedCompletionFailed extends Error {
  readonly code = 'RESTORE_COMMITTED_COMPLETION_FAILED';
  readonly committed = true;

  constructor(cause: unknown) {
    super('The database restore committed, but cleanup or service startup failed. Restart Sapilume and check its status before another restore.', { cause });
    this.name = 'RestoreCommittedCompletionFailed';
  }
}
