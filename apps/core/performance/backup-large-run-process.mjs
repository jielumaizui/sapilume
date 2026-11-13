import { rmSync, statSync } from 'node:fs';
import { restorableDatabaseLogicalIssue } from '../dist/adapters/sqlite/backup-restore-support.js';
import { pendingDatabaseChildren } from '../dist/adapters/sqlite/database-integrity.js';
import { runMigrations } from '../dist/adapters/sqlite/migrations.js';
import { BackupProgressTracker } from '../dist/composition/backup-progress.js';
import { createBackup, reconcileStagedRestore, sealStagedDatabase, stageRestoredDatabase } from '../dist/composition/backup-restore.js';
import { coreRuntimePlatformPolicyFor } from '../dist/composition/core-runtime-platform-policy.js';
import { openDatabase, productionDatabasePlatformPolicy } from '../dist/composition/database-platform-policy.js';
import { BackupFileRetirementFailed, databaseFileRollbackBlocked } from '../dist/composition/database-switch-contract.js';
import { defaultMigrationsDir } from '../dist/composition/paths.js';
import { startCore } from '../dist/composition/root.js';
import { config } from '../dist/config.js';
import { FakePlatformAdapter } from '../dist/platform/platform-adapter.js';
import { cleanupAndRethrow, runAllCleanups } from '../dist/support/resource-cleanup.js';
import { ISOLATED_AGENT_PROBES } from '../src/test-support/isolated-agent-probes.mjs';
import { observeResponsiveOperation } from './backup-responsive-observation.mjs';

const [dataDir, databasePath, archivePath, installationId, portText] = process.argv.slice(2);
const controlCenterPort = Number(portText);
if (
  dataDir === undefined ||
  databasePath === undefined ||
  archivePath === undefined ||
  installationId === undefined ||
  !Number.isSafeInteger(controlCenterPort) ||
  controlCenterPort < 1
) {
  throw new Error('backup performance process requires exact paths, installation identity and port');
}

const platform = new FakePlatformAdapter(dataDir);
const runtimePlatformPolicy = coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform);
const databaseSwitch = runtimePlatformPolicy.databaseSwitch;
const dependencies = {
  dataDir,
  dbPath: databasePath,
  credentials: platform.credentials,
  installationId,
  migrationsDir: defaultMigrationsDir,
  sqliteBusyTimeoutMs: config.sqliteBusyTimeoutMs.value,
  physicalFiles: databaseSwitch.physicalFiles,
  databasePolicy: productionDatabasePlatformPolicy,
};
const databaseBytes = statSync(databasePath).size;
const tracker = new BackupProgressTracker();
const cancellation = new AbortController();
const cancel = () => cancellation.abort();
process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);
const removeSignals = () => {
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
};
let database = openDatabase(databasePath, config.sqliteBusyTimeoutMs.value);
let stagingPath = null;
let stagingDatabase = null;
let validationDatabase = null;
let result;
let primaryFailure;
let failed = false;
try {
  const backup = await observeResponsiveOperation(tracker, 'CREATE', (observeWorker) =>
    createBackup(
      dependencies,
      database,
      archivePath,
      (progress) => tracker.update(progress),
      ({ residentBytes }) => observeWorker(residentBytes),
      cancellation.signal,
    ),
  );
  const archiveBytes = statSync(archivePath).size;
  const restore = await observeResponsiveOperation(tracker, 'RESTORE', async () => {
    const staged = await stageRestoredDatabase(dependencies, archivePath, (progress) => tracker.update(progress), cancellation.signal);
    stagingPath = staged.stagingPath;
    stagingDatabase = staged.stagingDb;
    reconcileStagedRestore({ staged, currentDb: database, installationId, controlCenterPort });
    await sealStagedDatabase(staged, cancellation.signal);
    cancellation.signal.throwIfAborted();
    database.checkpointWriteAheadLog();
    database.close();
    tracker.update({ phase: 'PUBLISH', processedBytes: 0, totalBytes: null });
    const adoption = await databaseSwitch.adopt(
      databasePath,
      staged.stagingPath,
      (adoptedPath) => {
        const adopted = openDatabase(adoptedPath, config.sqliteBusyTimeoutMs.value);
        validationDatabase = adopted;
        let closeAttempted = false;
        try {
          runMigrations(adopted, defaultMigrationsDir);
          if (restorableDatabaseLogicalIssue(adopted, installationId) !== null) {
            throw new Error('adopted database is not logically restorable');
          }
          closeAttempted = true;
          adopted.close();
        } catch (primary) {
          productionDatabasePlatformPolicy.rethrowValidationFailure({
            database: adopted,
            databasePath: adoptedPath,
            primary,
            closeAttempted,
            failureCleanups: [],
          });
        }
      },
      () => validationDatabase === null || !validationDatabase.isOpen,
    );
    stagingPath = null;
    if (adoption.cleanupPending !== null) throw new Error('RESTORE_COMMITTED_CLEANUP_PENDING', { cause: adoption.cleanupPending.error });
    tracker.update({ phase: 'PUBLISH', processedBytes: 1, totalBytes: 1 });
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      dataDir,
      platform,
      port: controlCenterPort,
      autoOpen: false,
      runtimePlatformPolicy,
    });
    try {
      if (
        (process.platform === 'darwin' || process.platform === 'win32') &&
        (core.stack.db.pragmaValue('journal_mode') !== 'wal' ||
          core.stack.db.pragmaValue('synchronous') !== 2 ||
          core.stack.db.pragmaValue('wal_autocheckpoint') !== 0)
      ) {
        throw new Error('restored Core health must run on the active host checkpoint policy');
      }
      const health = await fetch(`http://127.0.0.1:${core.port}/health/live`);
      if (health.status !== 200) throw new Error(`restored Core health returned ${health.status}`);
    } finally {
      await core.close();
    }
    database = openDatabase(databasePath, config.sqliteBusyTimeoutMs.value);
    runMigrations(database, defaultMigrationsDir);
  });
  result = { databaseBytes, archiveBytes, backup, restore };
} catch (error) {
  if (error instanceof BackupFileRetirementFailed) {
    validationDatabase = error.database;
    stagingPath = error.databasePath;
  }
  primaryFailure = error;
  failed = true;
} finally {
  const cleanups = [
    () => {
      if (database.isOpen) database.close();
    },
    () => {
      if (stagingDatabase?.isOpen) stagingDatabase.close();
    },
    () => {
      if (validationDatabase?.isOpen) validationDatabase.close();
    },
    () => {
      if (stagingPath !== null && !stagingDatabase?.isOpen && !validationDatabase?.isOpen && !databaseFileRollbackBlocked(primaryFailure)) {
        databaseSwitch.physicalFiles.cleanupDatabaseFileSet(stagingPath);
      }
    },
    () => rmSync(archivePath, { force: true }),
  ];
  try {
    if (failed) cleanupAndRethrow(primaryFailure, 'backup performance run failed and cleanup was incomplete', cleanups);
    runAllCleanups('backup performance cleanup failed', cleanups);
  } catch (error) {
    primaryFailure = error;
    failed = true;
  }
}

if (failed) {
  const readers = pendingDatabaseChildren(primaryFailure);
  if (readers.length === 0) {
    removeSignals();
    throw primaryFailure;
  }
  process.stderr.write('backup performance failed: integrity reader retirement remains pending\n');
  process.exitCode = 1;
  void Promise.all(readers.map((reader) => reader.settlement)).then(removeSignals);
} else {
  removeSignals();
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
