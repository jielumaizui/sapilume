import { toNamespacedPath } from 'node:path';
import Database from 'better-sqlite3';
import {
  closeDatabaseChildResourceAfterFailure,
  createDatabaseChildProcessIpcLifecycle,
  DatabaseChildParentDisconnected,
} from './database-child-process-entry-lifecycle.js';
import { assertWindowsDatabaseSourceIdentity, assertWindowsDatabaseSourceIdentityUnchanged } from './database-child-process-supervisor.js';

const argumentsReceived = process.argv.slice(2);
const [sourcePath, expectedDev, expectedIno, busyTimeoutText, mode] = argumentsReceived;
const busyTimeoutMs = Number(busyTimeoutText);
if (
  process.platform !== 'win32' ||
  argumentsReceived.length !== 5 ||
  sourcePath === undefined ||
  expectedDev === undefined ||
  expectedIno === undefined ||
  !Number.isSafeInteger(busyTimeoutMs) ||
  busyTimeoutMs < 0 ||
  (mode !== 'PASSIVE' && mode !== 'TRUNCATE') ||
  process.send === undefined
)
  process.exit(64);

const ipc = createDatabaseChildProcessIpcLifecycle();
try {
  const source = assertWindowsDatabaseSourceIdentity({ sourcePath, expectedDev, expectedIno });
  const database = new Database(toNamespacedPath(source.path), { fileMustExist: true, timeout: busyTimeoutMs });
  let terminal: unknown;
  try {
    assertWindowsDatabaseSourceIdentityUnchanged(source);
    const journalMode = database.pragma('journal_mode', { simple: true });
    database.pragma('synchronous = FULL');
    const synchronous = database.pragma('synchronous', { simple: true });
    if (journalMode !== 'wal' || synchronous !== 2) throw new Error('SQLITE_CHECKPOINT_CHILD_WAL_POLICY_REJECTED');
    const result = database.pragma(`wal_checkpoint(${mode})`) as Array<{ busy: number; log: number; checkpointed: number }>;
    assertWindowsDatabaseSourceIdentityUnchanged(source);
    terminal = result[0] === undefined ? null : { type: 'complete', ...result[0], journalMode, synchronous };
  } catch (error) {
    closeDatabaseChildResourceAfterFailure(database, error);
  }
  database.close();
  await ipc.complete(terminal);
} catch (error) {
  if (error instanceof DatabaseChildParentDisconnected) process.exitCode = 70;
  else throw error;
} finally {
  ipc.close();
}
