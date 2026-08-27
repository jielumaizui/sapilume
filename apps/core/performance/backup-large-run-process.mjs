import { rmSync, statSync } from 'node:fs';
import { openDatabase, productionDatabasePlatformPolicy } from '../dist/composition/database-platform-policy.js';
import { restorableDatabaseLogicalIssue } from '../dist/adapters/sqlite/backup-restore-support.js';
import { runMigrations } from '../dist/adapters/sqlite/migrations.js';
import { config } from '../dist/config.js';
import { FakePlatformAdapter } from '../dist/platform/platform-adapter.js';
import { BackupProgressTracker } from '../dist/composition/backup-progress.js';
import { createBackup, reconcileStagedRestore, sealStagedDatabase, stageRestoredDatabase } from '../dist/composition/backup-restore.js';
import { coreRuntimePlatformPolicyFor } from '../dist/composition/core-runtime-platform-policy.js';
import { defaultMigrationsDir } from '../dist/composition/paths.js';
import { startCore } from '../dist/composition/root.js';
import { cleanupAndRethrow, runAllCleanups } from '../dist/support/resource-cleanup.js';
import { ISOLATED_AGENT_PROBES } from '../src/test-support/isolated-agent-probes.mjs';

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

async function observe(tracker, operation, run) {
  const peakRssStart = process.resourceUsage().maxRSS * 1024;
  let workerRssPeak = 0;
  const started = performance.now();
  const maxProgressIntervalByPhase = {};
  const lagSamples = [];
  const progressTimes = [];
  let expectedTick = started + 10;
  tracker.begin(operation);
  progressTimes.push(performance.now());
  const timer = setInterval(() => {
    const now = performance.now();
    lagSamples.push(Math.max(0, now - expectedTick));
    expectedTick = now + 10;
    const state = tracker.status();
    const phase = state.state === 'RUNNING' ? state.phase : state.state;
    const interval = now - progressTimes.at(-1);
    maxProgressIntervalByPhase[phase] = Math.max(maxProgressIntervalByPhase[phase] ?? 0, interval);
    progressTimes.push(now);
    void tracker.status();
  }, 10);
  try {
    await run((residentBytes) => {
      workerRssPeak = Math.max(workerRssPeak, residentBytes);
    });
  } finally {
    clearInterval(timer);
    tracker.end();
  }
  const ended = performance.now();
  return {
    elapsedMs: ended - started,
    rssDeltaBytes: Math.max(0, process.resourceUsage().maxRSS * 1024 - peakRssStart) + workerRssPeak,
    maxProgressIntervalByPhase,
    lagSamples,
    progressFirstMs: progressTimes[0] - started,
    progressIntervalsMs: progressTimes.slice(1).map((time, index) => time - progressTimes[index]),
  };
}

const notDetectedProbe = {
  probeCodex: () =>
    Promise.resolve({
      cli: { version: null, error: null },
      desktop: { version: null, error: null },
      ideExtensionDetected: false,
      ideExtensionError: null,
      codexInstallationId: null,
      codexInstallationIdError: null,
    }),
};
const noPluginProbe = {
  probeCodexPlugin: () =>
    Promise.resolve({
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      definitionDigest: null,
      error: null,
    }),
};

const platform = new FakePlatformAdapter(dataDir);
const runtimePlatformPolicy = coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : platform.kind);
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
let database = openDatabase(databasePath, config.sqliteBusyTimeoutMs.value);
let stagingPath = null;
let result;
let primaryFailure;
let failed = false;
try {
  const backup = await observe(tracker, 'CREATE', (observeWorker) =>
    createBackup(
      dependencies,
      database,
      archivePath,
      (progress) => tracker.update(progress),
      ({ residentBytes }) => observeWorker(residentBytes),
    ),
  );
  const archiveBytes = statSync(archivePath).size;
  const restore = await observe(tracker, 'RESTORE', async () => {
    const staged = await stageRestoredDatabase(dependencies, archivePath, (progress) => tracker.update(progress));
    stagingPath = staged.stagingPath;
    reconcileStagedRestore({ staged, currentDb: database, installationId, controlCenterPort });
    await sealStagedDatabase(staged);
    database.checkpointWriteAheadLog();
    database.close();
    tracker.update({ phase: 'PUBLISH', processedBytes: 0, totalBytes: null });
    await databaseSwitch.adopt(databasePath, staged.stagingPath, (adoptedPath) => {
      const adopted = openDatabase(adoptedPath, config.sqliteBusyTimeoutMs.value);
      try {
        runMigrations(adopted, defaultMigrationsDir);
        if (restorableDatabaseLogicalIssue(adopted, installationId) !== null) {
          throw new Error('adopted database is not logically restorable');
        }
      } finally {
        adopted.close();
      }
    });
    stagingPath = null;
    tracker.update({ phase: 'PUBLISH', processedBytes: 1, totalBytes: 1 });
    const core = await startCore({
      ...ISOLATED_AGENT_PROBES,
      dataDir,
      platform,
      port: controlCenterPort,
      autoOpen: false,
      codexProbe: notDetectedProbe,
      codexPluginProbe: noPluginProbe,
      runtimePlatformPolicy,
    });
    try {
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
  primaryFailure = error;
  failed = true;
  throw error;
} finally {
  const cleanups = [
    () => {
      if (database.isOpen) database.close();
    },
    () => {
      if (stagingPath !== null) databaseSwitch.physicalFiles.cleanupDatabaseFileSet(stagingPath);
    },
    () => rmSync(archivePath, { force: true }),
  ];
  if (failed) cleanupAndRethrow(primaryFailure, 'backup performance run failed and cleanup was incomplete', cleanups);
  runAllCleanups('backup performance cleanup failed', cleanups);
}

process.stdout.write(`${JSON.stringify(result)}\n`);
