import { dirname } from 'node:path';
import { DatabaseChildUnreapedError } from './database-child-process-supervisor.js';
import { type BoundedChildProcessInput, type BoundedChildProcessResult, runBoundedChildProcess } from '../../composition/bounded-child-process.js';
import { databaseIntegrityEntrypoint } from '../../composition/paths.js';

export const DATABASE_INTEGRITY_CHECK_DEADLINE_MS = 30_000;
const WINDOWS_DATABASE_INTEGRITY_BYTES_PER_DEADLINE_WINDOW = 2 * 1024 ** 3;

export function databaseIntegrityCheckDeadlineMs(databaseBytes: number): number {
  if (process.platform !== 'win32') return DATABASE_INTEGRITY_CHECK_DEADLINE_MS;
  return DATABASE_INTEGRITY_CHECK_DEADLINE_MS * Math.max(1, Math.ceil(databaseBytes / WINDOWS_DATABASE_INTEGRITY_BYTES_PER_DEADLINE_WINDOW));
}

export interface DatabaseFileIntegrityOptions {
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
  readonly runChildProcess?: ((input: BoundedChildProcessInput) => Promise<BoundedChildProcessResult>) | undefined;
}

/** Exact child close proof; the failed check never authorizes deleting its file. */
export class DatabaseIntegrityChildUnreapedError extends Error {
  readonly databaseFileRollbackSafe = false;
  private closed = false;
  readonly settlement: Promise<void>;

  constructor(
    readonly databasePath: string,
    readonly pid: number,
    settlement: Promise<void>,
    cause?: unknown,
  ) {
    super('SQLITE_INTEGRITY_CHECK_TERMINATION_UNCONFIRMED', { cause });
    this.name = 'DatabaseIntegrityChildUnreapedError';
    this.settlement = settlement.then(() => {
      this.closed = true;
    });
  }

  get terminationConfirmed(): boolean {
    return this.closed;
  }
}

export type DatabaseChildRetirement = DatabaseIntegrityChildUnreapedError | DatabaseChildUnreapedError;

/** Follow each reachable causal error at most once, including cyclic errors. */
export function pendingDatabaseChildren(error: unknown): DatabaseChildRetirement[] {
  const pending = [error];
  const visited = new Set<object>();
  const readers: DatabaseChildRetirement[] = [];
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === null || typeof next !== 'object' || visited.has(next)) continue;
    visited.add(next);
    if ((next instanceof DatabaseIntegrityChildUnreapedError || next instanceof DatabaseChildUnreapedError) && !next.terminationConfirmed) readers.push(next);
    if (next instanceof AggregateError) pending.push(...next.errors);
    if (next instanceof Error) pending.push(next.cause);
  }
  return readers;
}

/**
 * Runs the full-file SQLite check away from Core's event loop. The child has
 * no network, credential or write port and emits no database content.
 */
export async function databaseFileIntegrityOk(filePath: string, options: DatabaseFileIntegrityOptions): Promise<boolean> {
  const result = await (options.runChildProcess ?? runBoundedChildProcess)({
    command: process.execPath,
    arguments: [databaseIntegrityEntrypoint, filePath],
    cwd: dirname(databaseIntegrityEntrypoint),
    environment: {},
    stdin: null,
    deadlineMs: options.deadlineMs,
    stdoutLimitBytes: 1024,
    stderrLimitBytes: 1024,
    terminationConfirmationMs: 5_000,
    retainOnUnconfirmedTermination: true,
    signal: options.signal,
  });
  if (result.status === 'COMPLETED') {
    if (result.signal !== null) throw new Error(`SQLITE_INTEGRITY_CHECK_TERMINATED: ${result.signal}`);
    if (result.exitCode === 0) return true;
    if (result.exitCode === 2) return false;
    throw new Error(`SQLITE_INTEGRITY_CHECK_FAILED: ${result.exitCode ?? 'unknown'}`);
  }
  if (result.status === 'ABORTED') throw new Error('SQLITE_INTEGRITY_CHECK_ABORTED');
  if (result.status === 'SPAWN_FAILED') throw new Error('SQLITE_INTEGRITY_CHECK_SPAWN_FAILED');
  if (result.status === 'TIMEOUT_TERMINATED') throw new Error('SQLITE_INTEGRITY_CHECK_TIMEOUT');
  if (result.status === 'OUTPUT_LIMIT_TERMINATED') throw new Error(`SQLITE_INTEGRITY_CHECK_OUTPUT_LIMIT: ${result.stream}`);
  if (result.status === 'STREAM_FAILED') throw new Error(`SQLITE_INTEGRITY_CHECK_STREAM_FAILED: ${result.stream}`);
  if (result.status === 'TERMINATION_UNCONFIRMED')
    throw new DatabaseIntegrityChildUnreapedError(filePath, result.pid, result.settlement, result.terminationRequestFailure);
  throw new Error(`SQLITE_INTEGRITY_CHECK_${result.status}`);
}
