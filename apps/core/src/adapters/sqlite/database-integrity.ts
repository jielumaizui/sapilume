import { dirname } from 'node:path';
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
  if (result.status === 'TERMINATION_UNCONFIRMED') throw new Error(`SQLITE_INTEGRITY_CHECK_TERMINATION_UNCONFIRMED: ${result.reason}`);
  throw new Error(`SQLITE_INTEGRITY_CHECK_${result.status}`);
}
