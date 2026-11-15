import { toNamespacedPath } from 'node:path';
import Database from 'better-sqlite3';
import {
  closeDatabaseChildResourceAfterFailure,
  createDatabaseChildProcessIpcLifecycle,
  DatabaseChildParentDisconnected,
} from './database-child-process-entry-lifecycle.js';
import { assertDatabaseSourceIdentity, assertDatabaseSourceIdentityUnchanged } from './database-source-identity.js';
import { assertWindowsSqliteBackupTargetIdentityUnchanged, assertWindowsSqliteReservedBackupTarget } from './windows-sqlite-backup-target.js';
import type { WindowsSqliteReservedBackupTarget } from './windows-sqlite-database-contract.js';

const argumentsReceived = process.argv.slice(2);
const [
  sourcePath,
  expectedDev,
  expectedIno,
  destinationPath,
  targetDev,
  targetIno,
  targetSize,
  targetMtimeNs,
  targetChangeNs,
  busyTimeoutText,
  pagesPerStepText,
] = argumentsReceived;
const busyTimeoutMs = Number(busyTimeoutText);
const pagesPerStep = Number(pagesPerStepText);
const unsignedInteger = /^(?:0|[1-9][0-9]*)$/u;
if (
  process.platform !== 'win32' ||
  argumentsReceived.length !== 11 ||
  sourcePath === undefined ||
  expectedDev === undefined ||
  expectedIno === undefined ||
  destinationPath === undefined ||
  targetDev === undefined ||
  targetIno === undefined ||
  targetSize !== '0' ||
  targetMtimeNs === undefined ||
  targetChangeNs === undefined ||
  !unsignedInteger.test(targetDev) ||
  targetDev === '0' ||
  !unsignedInteger.test(targetIno) ||
  targetIno === '0' ||
  !unsignedInteger.test(targetMtimeNs) ||
  !unsignedInteger.test(targetChangeNs) ||
  !Number.isSafeInteger(busyTimeoutMs) ||
  busyTimeoutMs < 0 ||
  !Number.isSafeInteger(pagesPerStep) ||
  pagesPerStep < 1 ||
  process.send === undefined
) {
  process.exit(64);
}

const target: WindowsSqliteReservedBackupTarget = Object.freeze({
  path: destinationPath,
  dev: BigInt(targetDev),
  ino: BigInt(targetIno),
  size: 0,
  mtimeNs: BigInt(targetMtimeNs),
  changeNs: BigInt(targetChangeNs),
});
const ipc = createDatabaseChildProcessIpcLifecycle('BACKUP');
try {
  await ipc.waitForStart();
  const source = assertDatabaseSourceIdentity({ sourcePath, expectedDev, expectedIno });
  assertWindowsSqliteReservedBackupTarget(target);
  const database = new Database(toNamespacedPath(source.path), { readonly: true, fileMustExist: true, timeout: busyTimeoutMs });
  let peakResidentBytes = process.memoryUsage().rss;
  try {
    assertDatabaseSourceIdentityUnchanged(source);
    assertWindowsSqliteBackupTargetIdentityUnchanged(target);
    await database.backup(toNamespacedPath(destinationPath), {
      progress: ({ totalPages, remainingPages }) => {
        peakResidentBytes = Math.max(peakResidentBytes, process.memoryUsage().rss);
        ipc.sendProgress({ type: 'progress', totalPages, remainingPages });
        return pagesPerStep;
      },
    });
    assertDatabaseSourceIdentityUnchanged(source);
    assertWindowsSqliteBackupTargetIdentityUnchanged(target);
  } catch (error) {
    closeDatabaseChildResourceAfterFailure(database, error);
  }
  database.close();
  peakResidentBytes = Math.max(peakResidentBytes, process.memoryUsage().rss);
  await ipc.complete({ type: 'complete', peakResidentBytes });
} catch (error) {
  if (error instanceof DatabaseChildParentDisconnected) process.exitCode = 70;
  else throw error;
} finally {
  ipc.close();
}
